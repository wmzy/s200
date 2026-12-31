import { describe, it } from 'vitest';

import { createApp, get, use, handle  } from '../src/app';
import { cache, cacheControl } from '../src/cache';
import { json, send } from '../src/respond';

describe('cache', () => {
  it('anchors the stored deadline at store time — a slow handler does not eat the ttl', async () => {
    let ms = 0;
    let runs = 0;
    const app = createApp();
    use(app, cache({ ttl: 60, now: () => ms }));
    get(app, '/data', () => {
      // The handler "takes" 50s of wall clock after the store read.
      ms += 50_000;
      runs += 1;
      return new Response('ok');
    });

    await handle(app, new Request('http://localhost/data'));
    // 50 more seconds pass before the next request: 100s after the
    // pre-handler read, but only 50s after the store anchored the
    // deadline (50s mark + 60s ttl) — the entry must still be fresh.
    ms += 50_000;
    await handle(app, new Request('http://localhost/data'));
    runs.should.equal(1);
  });

  it('serves the second request from the store without running the handler', async () => {
    let runs = 0;
    const app = createApp();
    use(app, cache());
    get(app, '/data', (ctx) => {
      runs += 1;
      return json(ctx, { n: runs });
    });

    const first = await handle(app, new Request('http://localhost/data'));
    first.status.should.equal(200);
    (await first.json()).should.deep.equal({ n: 1 });

    const second = await handle(app, new Request('http://localhost/data'));
    (await second.json()).should.deep.equal({ n: 1 });
    runs.should.equal(1);
  });

  it('expires entries after the ttl', async () => {
    let runs = 0;
    const app = createApp();
    use(app, cache({ ttl: 0 })); // expires immediately
    get(app, '/data', () => {
      runs += 1;
      return new Response('ok');
    });

    await handle(app, new Request('http://localhost/data'));
    await handle(app, new Request('http://localhost/data'));
    runs.should.equal(2);
  });

  it('expires entries by the injected clock', async () => {
    let ms = 0;
    let runs = 0;
    const app = createApp();
    use(app, cache({ ttl: 60, now: () => ms }));
    get(app, '/data', () => {
      runs += 1;
      return new Response('ok');
    });

    await handle(app, new Request('http://localhost/data'));
    // Mid-TTL on the injected clock: the cached copy still serves.
    ms = 30_000;
    await handle(app, new Request('http://localhost/data'));
    runs.should.equal(1);
    // exp (0 + 60_000) <= now: the entry is swept and the handler reruns,
    // deterministically, without fake timers.
    ms = 60_000;
    await handle(app, new Request('http://localhost/data'));
    runs.should.equal(2);
  });

  it('keys by method + path + query', async () => {
    let runs = 0;
    const app = createApp();
    use(app, cache());
    get(app, '/data', () => {
      runs += 1;
      return new Response(String(runs));
    });

    await handle(app, new Request('http://localhost/data?x=1'));
    await handle(app, new Request('http://localhost/data?x=2'));
    await handle(app, new Request('http://localhost/data?x=1'));
    runs.should.equal(2);
  });

  it('never caches responses with set-cookie', async () => {
    let runs = 0;
    const app = createApp();
    use(app, cache());
    get(app, '/login', (ctx) => {
      runs += 1;
      return send(ctx, 'ok', { headers: { 'set-cookie': 'sid=abc' } });
    });

    await handle(app, new Request('http://localhost/login'));
    await handle(app, new Request('http://localhost/login'));
    runs.should.equal(2);
  });

  it('never caches responses that vary by request headers', async () => {
    let runs = 0;
    const app = createApp();
    use(app, cache());
    get(app, '/page', () => {
      runs += 1;
      return new Response(`variant-${runs}`, {
        headers: { vary: 'accept-language' },
      });
    });

    // The Vary-bearing response is served but not stored: a path-only key
    // cannot reproduce the right variant for the next client (RFC 9111).
    const first = await handle(
      app,
      new Request('http://localhost/page', { headers: { 'accept-language': 'de' } }),
    );
    (await first.text()).should.equal('variant-1');
    const second = await handle(
      app,
      new Request('http://localhost/page', { headers: { 'accept-language': 'en' } }),
    );
    (await second.text()).should.equal('variant-2');
    runs.should.equal(2);
  });

  it('skips the store for authorized requests and no-cache requests', async () => {
    let runs = 0;
    const app = createApp();
    use(app, cache());
    get(app, '/private', () => {
      runs += 1;
      return new Response(String(runs));
    });

    await handle(app, new Request('http://localhost/private', { headers: { authorization: 'Bearer t' } }));
    await handle(app, new Request('http://localhost/private', { headers: { authorization: 'Bearer t' } }));
    runs.should.equal(2);

    await handle(app, new Request('http://localhost/private'));
    await handle(app, new Request('http://localhost/private', { headers: { 'cache-control': 'no-cache' } }));
    runs.should.equal(4);
  });

  it('treats cookie-bearing requests as private unless cacheCookies opts in', async () => {
    let runs = 0;
    const app = createApp();
    use(app, cache());
    get(app, '/profile', () => {
      runs += 1;
      return new Response(String(runs));
    });
    const cookie = { headers: { cookie: 'sid=alice' } };

    await handle(app, new Request('http://localhost/profile', cookie));
    await handle(app, new Request('http://localhost/profile', cookie));
    runs.should.equal(2);

    let optedRuns = 0;
    const opted = createApp();
    use(opted, cache({ cacheCookies: true }));
    get(opted, '/public', () => {
      optedRuns += 1;
      return new Response(String(optedRuns));
    });
    await handle(opted, new Request('http://localhost/public', cookie));
    await handle(opted, new Request('http://localhost/public', cookie));
    optedRuns.should.equal(1);
    // Authorization stays private regardless of cacheCookies.
    await handle(
      opted,
      new Request('http://localhost/public', {
        headers: { cookie: 'sid=alice', authorization: 'Bearer t' },
      })
    );
    optedRuns.should.equal(2);
  });

  it('evicts the oldest entry beyond max and clones before storing', async () => {
    let runs = 0;
    const app = createApp();
    use(app, cache({ max: 1 }));
    get(app, '/a', () => {
      runs += 1;
      return new Response(`a${runs}`);
    });
    get(app, '/b', () => {
      runs += 1;
      return new Response(`b${runs}`);
    });

    // Store /a (runs=1), then /b evicts /a (runs=2).
    (await (await handle(app, new Request('http://localhost/a'))).text()).should.equal('a1');
    (await (await handle(app, new Request('http://localhost/b'))).text()).should.equal('b2');
    // /a was evicted: handler runs again.
    (await (await handle(app, new Request('http://localhost/a'))).text()).should.equal('a3');
  });

  it('refreshes recency on hit — a hit saves an entry from eviction', async () => {
    let runs = 0;
    const app = createApp();
    use(app, cache({ max: 2 }));
    get(app, '/a', () => {
      runs += 1;
      return new Response(`a${runs}`);
    });
    get(app, '/b', () => new Response('b'));
    get(app, '/c', () => new Response('c'));

    await handle(app, new Request('http://localhost/a')); // cache: [a]
    await handle(app, new Request('http://localhost/b')); // cache: [a, b]
    // Hit /a: refresh bumps it past /b — cache order is now [b, a].
    (await (await handle(app, new Request('http://localhost/a'))).text()).should.equal('a1');
    // /c stores by evicting the OLDEST — /b, not the refreshed /a.
    await handle(app, new Request('http://localhost/c'));
    // /a survived: served from the store without a re-run.
    (await (await handle(app, new Request('http://localhost/a'))).text()).should.equal('a1');
  });

  it('skips storage when the body exceeds the size limit', async () => {
    let runs = 0;
    const app = createApp();
    use(app, cache({ sizeLimit: 4 }));
    get(app, '/big', () => {
      runs += 1;
      return new Response('large-body');
    });

    await handle(app, new Request('http://localhost/big'));
    await handle(app, new Request('http://localhost/big'));
    runs.should.equal(2);
  });

  it('bounds streaming body buffering while probing the size limit', async () => {
    let runs = 0;
    let pulls = 0;
    const totalChunks = 100;
    const app = createApp();
    use(app, cache({ sizeLimit: 10 }));
    get(app, '/stream', () => {
      runs += 1;
      pulls = 0;
      const chunk = new Uint8Array(4).fill(0x61);
      return new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            pulls += 1;
            if (pulls > totalChunks) {
              controller.close();
              return;
            }
            controller.enqueue(chunk);
          },
        })
      );
    });

    const first = await handle(app, new Request('http://localhost/stream'));
    first.status.should.equal(200);
    // Stopped near the limit instead of pulling the whole 400-byte stream
    // into the cache before rejecting it.
    pulls.should.be.below(10);
    // The delivered response is still intact after the clone branch was
    // cancelled.
    (await first.text()).should.equal('a'.repeat(totalChunks * 4));

    const second = await handle(app, new Request('http://localhost/stream'));
    pulls.should.be.below(10);
    (await second.text()).should.equal('a'.repeat(totalChunks * 4));
    runs.should.equal(2);
  });
});

describe('cache store injection', () => {
  it('uses an injected store for reads and writes', async () => {
    let runs = 0;
    const entries = new Map<string, import('../src/cache').CacheEntry>();
    const store: import('../src/cache').CacheStore = {
      get: (key: string) => entries.get(key),
      set: (key, entry) => {
        entries.set(key, entry);
      },
      delete: (key) => {
        entries.delete(key);
      },
    };
    const app = createApp();
    use(app, cache({ store }));
    get(app, '/data', (ctx) => {
      runs += 1;
      return json(ctx, { n: runs });
    });

    const first = await handle(app, new Request('http://localhost/data'));
    (await first.json()).should.deep.equal({ n: 1 });

    // A brand-new app sharing the store serves the cached entry without
    // running its own handler.
    const app2 = createApp();
    use(app2, cache({ store }));
    get(app2, '/data', (ctx) => {
      runs += 1;
      return json(ctx, { n: runs });
    });
    const second = await handle(app2, new Request('http://localhost/data'));
    (await second.json()).should.deep.equal({ n: 1 });
    runs.should.equal(1);
  });

  it('honours expiry through an injected store', async () => {
    let runs = 0;
    const entries = new Map<string, import('../src/cache').CacheEntry>();
    const store: import('../src/cache').CacheStore = {
      get: (key: string) => entries.get(key),
      set: (key, entry) => {
        entries.set(key, entry);
      },
      delete: (key) => {
        entries.delete(key);
      },
    };
    const app = createApp();
    use(app, cache({ store, ttl: 0 }));
    get(app, '/data', () => {
      runs += 1;
      return new Response('ok');
    });
    await handle(app, new Request('http://localhost/data'));
    await handle(app, new Request('http://localhost/data'));
    runs.should.equal(2);
    entries.size.should.equal(1);
  });
});

describe('cacheControl', () => {
  it('builds the directive string in one call, fixed order', () => {
    cacheControl({ maxAge: 3600 }).should.equal('max-age=3600');
    cacheControl({ maxAge: 3600, staleWhileRevalidate: 86400 }).should.equal(
      'max-age=3600, stale-while-revalidate=86400'
    );
    cacheControl({ maxAge: 600, sMaxAge: 60 }).should.equal('max-age=600, s-maxage=60');
    cacheControl({ noCache: true, private: true, maxAge: 0, mustRevalidate: true }).should.equal(
      'no-cache, private, max-age=0, must-revalidate'
    );
    cacheControl({ private: true, maxAge: 31_536_000, immutable: true }).should.equal(
      'private, max-age=31536000, immutable'
    );
  });

  it('short-circuits noStore — nothing else means anything then', () => {
    cacheControl({ noStore: true }).should.equal('no-store');
    cacheControl({ noStore: true, maxAge: 60, private: true, immutable: true }).should.equal(
      'no-store'
    );
  });

  it('throws on an empty directive set and on bad seconds', () => {
    (() => cacheControl({})).should.throw(/at least one directive/);
    (() => cacheControl({ maxAge: -1 })).should.throw(/max-age .*non-negative integer/);
    (() => cacheControl({ staleWhileRevalidate: 1.5 })).should.throw(
      /stale-while-revalidate .*non-negative integer/
    );
  });

  it('stamps a live response header through the respond helpers', async () => {
    const app = createApp();
    get(app, '/asset.js', (ctx) =>
      json(ctx, { ok: true }, { headers: { 'cache-control': cacheControl({ maxAge: 60, immutable: true }) } })
    );
    const res = await handle(app, new Request('http://localhost/asset.js'));
    res.headers.get('cache-control')!.should.equal('max-age=60, immutable');
  });
});
