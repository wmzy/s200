import type { Ctx } from '../src/types';
import type { HttpError } from '../src/errors';

import { describe, it } from 'vitest';

import { readForm, readJson, readText } from '../src/body';
import { neverSignal } from '../src/signal';

// vitest's should chain has no chai-as-promised plugins (no `rejectedWith`),
// so capture rejections manually and assert on the tagged value.
async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  return undefined; // resolved — property assertions below will fail
}

function makeCtx(body: BodyInit | null, headers?: Record<string, string>): Ctx {
  return {
    req: new Request('http://localhost/', { method: 'POST', body, headers }),
    url: new URL('http://localhost/'),
    params: {},
    query: new URLSearchParams(),
    state: {},
    signal: neverSignal(),
    route: undefined,
    res: undefined,
  };
}

const DEFAULT_BODY_LIMIT = 16 * 1024 * 1024;

/** Streamed POST context with the shared never-aborted signal. */
function makeStreamCtx(
  source: ReadableStream<Uint8Array>,
  contentType = 'application/json'
): Ctx {
  return {
    req: new Request('http://localhost/', {
      method: 'POST',
      body: source,
      headers: { 'content-type': contentType },
      // Node requires duplex for streaming bodies.
      duplex: 'half',
    } as RequestInit & { duplex?: 'half' }),
    url: new URL('http://localhost/'),
    params: {},
    query: new URLSearchParams(),
    state: {},
    signal: neverSignal(),
    route: undefined,
    res: undefined,
  };
}

/** Emits repeating ASCII chunks up to `total` bytes, then closes. */
function repeatingSource(
  total: number,
  chunkSize: number,
  onCancel?: () => void
): ReadableStream<Uint8Array> {
  const chunk = new Uint8Array(chunkSize).fill(0x61);
  let sent = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent >= total) {
        controller.close();
        return;
      }
      const size = Math.min(chunkSize, total - sent);
      sent += size;
      controller.enqueue(size === chunkSize ? chunk : chunk.subarray(0, size));
    },
    cancel() {
      onCancel?.();
    },
  });
}

describe('readJson', () => {
  it('parses a JSON body', async () => {
    const ctx = makeCtx('{"a":1,"b":"x"}', { 'content-type': 'application/json' });
    (await readJson<{ a: number; b: string }>(ctx)).should.deep.equal({ a: 1, b: 'x' });
  });

  it('rejects invalid JSON with a 400 HttpError', async () => {
    const ctx = makeCtx('{oops');
    const err = (await rejectionOf(readJson(ctx))) as HttpError;
    err._tag.should.equal('HttpError');
    err.status.should.equal(400);
    err.message.should.equal('Invalid JSON body');
  });

  it('rejects an empty body as invalid JSON', async () => {
    const ctx = makeCtx('');
    const err = (await rejectionOf(readJson(ctx))) as HttpError;
    err.status.should.equal(400);
  });
});

describe('readText', () => {
  it('returns the raw body as text', async () => {
    const ctx = makeCtx('plain body', { 'content-type': 'text/plain' });
    (await readText(ctx)).should.equal('plain body');
  });
});

describe('readForm', () => {
  it('parses an urlencoded body', async () => {
    const ctx = makeCtx('a=1&b=x%20y', { 'content-type': 'application/x-www-form-urlencoded' });
    const form = await readForm(ctx);
    form.get('a')!.should.equal('1');
    form.get('b')!.should.equal('x y');
  });

  it('parses a multipart body with binary parts byte-exactly', async () => {
    const payload = new FormData();
    payload.append('file', new Blob([new Uint8Array([0, 1, 255, 254])]), 'bin.dat');
    payload.append('name', 'value');
    const ctx = makeCtx(payload);

    const form = await readForm(ctx);
    const file = form.get('file') as File;
    file.name.should.equal('bin.dat');
    new Uint8Array(await file.arrayBuffer()).should.deep.equal(new Uint8Array([0, 1, 255, 254]));
    form.get('name')!.should.equal('value');
  });
});

describe('per-ctx body cache', () => {
  it('serves repeated and mixed reads from one cache entry', async () => {
    const ctx = makeCtx('{"n":1}');
    (await readJson<{ n: number }>(ctx)).should.deep.equal({ n: 1 });
    (await readJson<{ n: number }>(ctx)).should.deep.equal({ n: 1 });
    (await readText(ctx)).should.equal('{"n":1}');
  });

  it('supports concurrent reads before the body settles', async () => {
    const ctx = makeCtx('{"n":2}');
    const [first, second] = await Promise.all([
      readJson<{ n: number }>(ctx),
      readJson<{ n: number }>(ctx),
    ]);
    first.should.deep.equal({ n: 2 });
    second.should.deep.equal({ n: 2 });
  });

  it('caches per ctx, not per module', async () => {
    const ctxA = makeCtx('"a"');
    const ctxB = makeCtx('"b"');
    (await readJson<string>(ctxA)).should.equal('a');
    (await readJson<string>(ctxB)).should.equal('b');
  });

  it('re-throws the same parse failure on a second read', async () => {
    const ctx = makeCtx('not json');
    const first = (await rejectionOf(readJson(ctx))) as HttpError;
    first.status.should.equal(400);
    const second = (await rejectionOf(readJson(ctx))) as HttpError;
    second.status.should.equal(400);
    second.message.should.equal('Invalid JSON body');
  });
});

describe('body size limit', () => {
  it('rejects an oversized body with a 413 before buffering it whole', async () => {
    const ctx = makeCtx('{"big":true}', { 'content-type': 'application/json' });
    const error = await rejectionOf(readJson(ctx, { limit: 4 }));
    (error as HttpError)._tag.should.equal('HttpError');
    (error as HttpError).status.should.equal(413);
    (error as HttpError).message.should.equal('Request body too large');
  });

  it('passes bodies at or under the limit', async () => {
    const ctx = makeCtx('{"a":1}', { 'content-type': 'application/json' });
    const parsed = await readJson<{ a: number }>(ctx, { limit: 64 });
    parsed.should.deep.equal({ a: 1 });
  });

  it('enforces a tighter limit added after an earlier read buffered the body', async () => {
    const ctx = makeCtx('{"a":1}');
    await readText(ctx);
    const error = await rejectionOf(readJson(ctx, { limit: 2 }));
    (error as HttpError).status.should.equal(413);
  });

  it('applies the limit to text and form reads too', async () => {
    const textCtx = makeCtx('hello world');
    const error = await rejectionOf(readText(textCtx, { limit: 5 }));
    (error as HttpError).status.should.equal(413);

    const formCtx = makeCtx('a=1&b=2', { 'content-type': 'application/x-www-form-urlencoded' });
    const formError = await rejectionOf(readForm(formCtx, { limit: 3 }));
    (formError as HttpError).status.should.equal(413);
  });

  it('defaults buffered reads to 16 MiB and cancels an oversized source', async () => {
    let cancelled = false;
    const ctx = makeStreamCtx(
      repeatingSource(DEFAULT_BODY_LIMIT + 2 * 64 * 1024, 64 * 1024, () => {
        cancelled = true;
      })
    );
    const error = (await rejectionOf(readText(ctx))) as HttpError;
    error.status.should.equal(413);
    error.message.should.equal('Request body too large');
    cancelled.should.equal(true);
  });

  it('applies the 16 MiB default to readForm as well', async () => {
    let cancelled = false;
    const ctx = makeStreamCtx(
      repeatingSource(DEFAULT_BODY_LIMIT + 2 * 64 * 1024, 64 * 1024, () => {
        cancelled = true;
      }),
      'application/x-www-form-urlencoded'
    );
    const error = (await rejectionOf(readForm(ctx))) as HttpError;
    error.status.should.equal(413);
    cancelled.should.equal(true);
  });

  it('lifts the default with Infinity on buffered reads', async () => {
    const total = DEFAULT_BODY_LIMIT + 1;
    const ctx = makeStreamCtx(repeatingSource(total, 64 * 1024));
    const text = await readText(ctx, { limit: Number.POSITIVE_INFINITY });
    text.length.should.equal(total);
  });
});
