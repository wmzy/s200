import type { JwtKeyStore, JwksEntry, JwksStore } from '../src/jwt';

import { describe, it, vi } from 'vitest';

import { createApp, get, use, handle  } from '../src/app';
import { createJwksResolver, isJwtError, jwtAuth, signJwt, verifyJwt } from '../src/jwt';
import { b64urlEncode } from '../src/crypto-util';
import { json } from '../src/respond';

// vitest's should chain has no chai-as-promised plugins (no `rejectedWith`),
// so capture rejections manually and assert on the tagged value.
async function rejectionOf(value: unknown): Promise<unknown> {
  try {
    await value;
  } catch (error) {
    return error;
  }
  return undefined; // resolved — property assertions below will fail
}

/** Signs raw header/payload JSON text with HS256 for shape probes. */
async function signRaw(
  headerJson: string,
  payloadJson: string,
  secret: string
): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const data = `${b64url(headerJson)}.${b64url(payloadJson)}`;
  const sig = new Uint8Array(
    await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(data))
  );
  return `${data}.${b64urlEncode(sig)}`;
}

describe('jwt', () => {
  const SECRET = 'super-secret';

  it('signs and verifies a round trip with registered claims', async () => {
    const token = await signJwt({ sub: 'u1', role: 'admin' }, SECRET, {
      expiresIn: 60,
      issuer: 's200-test',
    });
    token.split('.').length.should.equal(3);
    const payload = await verifyJwt<{ role: string }>(token, SECRET, { issuer: 's200-test' });
    payload.role.should.equal('admin');
    payload.sub?.should.equal('u1');
    payload.iat?.should.be.a('number');
    payload.exp?.should.be.a('number');
  });

  it('treats exp === now as already expired (RFC 7519: time MUST be before exp)', async () => {
    const fixed = 1_700_000_000; // seconds
    // Signed two seconds before exp lands exactly on the verify clock.
    const token = await signJwt({ a: 1 }, SECRET, { now: () => (fixed - 2) * 1000, expiresIn: 2 });
    // exp === now — rejected.
    const err = (await rejectionOf(verifyJwt(token, SECRET, { now: () => fixed * 1000 }))) as Error;
    err.message.should.match(/expired/);
    // One second earlier the token is still valid (and past its iat).
    (await verifyJwt<{ a: number }>(token, SECRET, { now: () => (fixed - 1) * 1000 })).a.should
      .equal(1);
  });

  it('rejects tampering, wrong secret, expiry and unknown algorithms', async () => {
    const expired = await signJwt({ a: 1 }, SECRET, { expiresIn: -1 });
    const expiredErr = (await rejectionOf(verifyJwt(expired, SECRET))) as Error;
    expiredErr.message.should.match(/expired/);
    isJwtError(expiredErr).should.be.true;
    const [header, payload, sig] = expired.split('.');
    const tampered = `${header}.${payload}.${'0'.repeat(sig?.length ?? 0)}`;
    ((await rejectionOf(verifyJwt(tampered, SECRET))) as Error).message.should.match(
      /signature/
    );

    // A signature segment that is not base64url at all is still a JwtError
    // ('invalid signature' — the segment decodes lazily inside each verify
    // path), never a plain decoding Error escaping past the contract.
    const undecodable = `${header}.${payload}.!!!`;
    const undecodableErr = (await rejectionOf(verifyJwt(undecodable, SECRET))) as Error;
    undecodableErr.message.should.match(/signature/);
    isJwtError(undecodableErr).should.be.true;

    const signed = await signJwt({ a: 1 }, SECRET);
    ((await rejectionOf(verifyJwt(signed, 'other-secret'))) as Error).message.should.match(
      /signature/
    );

    // An alg:none token is structurally rejected (non-empty dummy sig).
    const none = `${b64url('{"alg":"none"}')}.${b64url('{"a":1}')}.AAAA`;
    ((await rejectionOf(verifyJwt(none, SECRET))) as Error).message.should.match(/algorithm/);
  });

  it('enforces audience, issuer and not-before', async () => {
    const token = await signJwt({}, SECRET, { audience: 'api', notBefore: 5 });
    ((await rejectionOf(verifyJwt(token, SECRET))) as Error).message.should.match(/not yet valid/);

    // Time claims gate before audience; use a token that is otherwise
    // valid to reach the audience check.
    const audToken = await signJwt({}, SECRET, { audience: 'api' });
    ((await rejectionOf(verifyJwt(audToken, SECRET, { audience: 'other' }))) as Error).message.should.match(
      /audience/
    );
    await verifyJwt(token, SECRET, { audience: 'api', clockTolerance: 10 });
  });

  it('signs and verifies against an injected clock', async () => {
    let ms = 1_700_000_000_000;
    const now = () => ms;
    const token = await signJwt({ sub: 'clock' }, SECRET, {
      now,
      expiresIn: 10,
    });
    // iat/exp pin to the injected instant (ms → seconds).
    const atMint = await verifyJwt(token, SECRET, { now });
    atMint.iat?.should.equal(1_700_000_000);
    atMint.exp?.should.equal(1_700_000_010);
    // Fast-forward past exp: the same clock rejects deterministically,
    // no fake timers involved.
    ms += 11_000;
    const expired = (await rejectionOf(verifyJwt(token, SECRET, { now }))) as Error;
    expired.message.should.match(/expired/);
    isJwtError(expired).should.be.true;
    // The default clock is untouched: the 2023 token fails on Date.now.
    isJwtError((await rejectionOf(verifyJwt(token, SECRET))) as Error).should.be
      .true;
  });

  it('honors an injected key store when signing', async () => {
    const seen: string[] = [];
    const backing = new Map<string, Promise<CryptoKey>>();
    const store: JwtKeyStore = {
      get: (key) => backing.get(key),
      set: (key, value) => {
        seen.push(key);
        backing.set(key, value);
      },
    };
    const token = await signJwt({ k: 1 }, SECRET, { keyStore: store });
    await signJwt({ k: 2 }, SECRET, { keyStore: store });
    // One import per secret through the injected store — the second sign
    // is a get hit, and the store sees digest keys, never the secret.
    seen.length.should.equal(1);
    // HMAC secrets key the store by hash + digest, never the alg alias
    // or a usage split.
    seen[0]!.should.match(/^SHA-256:[0-9a-f]{64}$/);
    seen[0]!.should.not.match(/super-secret/);
    (await verifyJwt<{ k: number }>(token, SECRET)).k.should.equal(1);
  });

  it('signs HS256 with a Uint8Array secret over its exact raw bytes', async () => {
    // Bytes that are not the UTF-8 of any tidy string — before the
    // raw-bytes fix a byte secret was first base64url-encoded into a
    // string, so the signing key was HMAC(UTF8(b64url(S))) and a manual
    // HMAC over the raw bytes did NOT match the token's signature.
    const secret = new Uint8Array([0, 137, 34, 255, 42, 1, 199, 3]);
    const token = await signJwt({ sub: 'bytes' }, secret);
    const [headerText, payloadText, sigText] = token.split('.');
    // Manual HMAC-SHA256 over the signing input, keyed by the exact raw
    // bytes — verified straight through crypto.subtle, not via s200.
    const key = await crypto.subtle.importKey(
      'raw',
      secret,
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign']
    );
    const expected = b64urlEncode(
      new Uint8Array(
        await crypto.subtle.sign(
          'HMAC',
          key,
          new TextEncoder().encode(`${headerText}.${payloadText}`)
        )
      )
    );
    expected.should.equal(sigText);
    // Round trip with the same bytes; a different byte secret rejects.
    (await verifyJwt(token, secret)).sub?.should.equal('bytes');
    ((await rejectionOf(
      verifyJwt(token, new Uint8Array([0, 137, 34, 255, 42, 1, 199, 4]))
    )) as Error).message.should.match(/signature/);
    // And the byte secret is not the base64url TEXT of those bytes: the
    // two spellings must not collide on one signing key (they did
    // before the fix).
    const asText = await signJwt({ sub: 'bytes' }, b64urlEncode(secret));
    asText.should.not.equal(token);
  });

  it('answers every 401 with a WWW-Authenticate challenge (RFC 9110 §11.6.1, RFC 6750 §3.1)', async () => {
    const app = createApp();
    use(app, jwtAuth({ secret: SECRET, realm: 'api' }));
    get(app, '/me', (ctx) => json(ctx, { sub: (ctx.state.jwt as { sub: string }).sub }));

    const missing = await handle(app, new Request('http://localhost/me'));
    missing.status.should.equal(401);
    missing.headers.get('www-authenticate')!.should.equal('Bearer realm="api"');

    // A wrong-secret signature is a JwtError — the challenge names the
    // error so clients can tell "bad token" from "no token".
    const forged = await signJwt({ sub: 'u1' }, 'other-secret');
    const invalid = await handle(
      app,
      new Request('http://localhost/me', {
        headers: { authorization: `Bearer ${forged}` },
      })
    );
    invalid.status.should.equal(401);
    invalid.headers.get('www-authenticate')!.should.equal('Bearer realm="api", error="invalid_token"');
  });

  it('rejects non-object header and payload values as JwtErrors', async () => {
    for (const badHeader of ['null', '[]', '5', '"x"']) {
      const token = `${b64url(badHeader)}.${b64url('{"sub":"u1"}')}.AAAA`;
      const error = (await rejectionOf(verifyJwt(token, SECRET))) as Error;
      isJwtError(error).should.be.true;
      error.message.should.match(/malformed token header/);
    }
    for (const badPayload of ['null', '[]', '5', '"x"']) {
      const token = await signRaw('{"alg":"HS256"}', badPayload, SECRET);
      const error = (await rejectionOf(verifyJwt(token, SECRET))) as Error;
      isJwtError(error).should.be.true;
      error.message.should.match(/malformed token payload/);
    }
    // Prototype-chain names are not in the algorithm table.
    for (const inherited of ['constructor', 'toString', 'hasOwnProperty', '__proto__']) {
      const token = `${b64url(JSON.stringify({ alg: inherited }))}.${b64url('{"sub":"u1"}')}.AAAA`;
      const error = (await rejectionOf(verifyJwt(token, SECRET))) as Error;
      isJwtError(error).should.be.true;
      error.message.should.match(/unsupported algorithm/);
    }
  });

  it('maps malformed header and payload shapes to 401 through jwtAuth', async () => {
    const app = createApp();
    use(app, jwtAuth({ secret: SECRET }));
    get(app, '/me', () => new Response('ok'));
    const tokens = [
      `${b64url('null')}.${b64url('{"sub":"u1"}')}.AAAA`,
      `${b64url('{"alg":"constructor"}')}.${b64url('{"sub":"u1"}')}.AAAA`,
      await signRaw('{"alg":"HS256"}', 'null', SECRET),
      await signRaw('{"alg":"HS256"}', '5', SECRET),
      await signRaw('{"alg":"HS256"}', '[1]', SECRET),
    ];
    for (const token of tokens) {
      const res = await handle(
        app,
        new Request('http://localhost/me', {
          headers: { authorization: `Bearer ${token}` },
        })
      );
      res.status.should.equal(401);
      res.headers.get('www-authenticate')!.should.contain('error="invalid_token"');
    }
  });

  it('gates routes via the middleware and stores the payload on ctx.state', async () => {
    const app = createApp();
    use(app, jwtAuth({ secret: SECRET }));
    get(app, '/me', (ctx) => json(ctx, { sub: (ctx.state.jwt as { sub: string }).sub }));

    const missing = await handle(app, new Request('http://localhost/me'));
    missing.status.should.equal(401);

    // A structurally broken signature is the client's fault (401), not a
    // server error — jwtAuth rethrows only non-JwtError failures.
    const broken = await handle(
      app,
      new Request('http://localhost/me', {
        headers: {
          authorization: `Bearer ${b64url('{"alg":"HS256"}')}.${b64url('{}')}.!!!`,
        },
      })
    );
    broken.status.should.equal(401);

    const token = await signJwt({ sub: 'u1' }, SECRET);
    const ok = await handle(
      app,
      new Request('http://localhost/me', {
        headers: { authorization: `Bearer ${token}` },
      })
    );
    ok.status.should.equal(200);
    (await ok.json()).should.deep.equal({ sub: 'u1' });
  });

  it('extracts the bearer token leniently: lowercase scheme, wide separators, custom prefix', async () => {
    const token = await signJwt({ sub: 'u1' }, SECRET);
    const build = (options?: { prefix?: string }) => {
      const app = createApp();
      use(app, jwtAuth({ secret: SECRET, ...options }));
      get(app, '/me', () => new Response('ok'));
      return app;
    };

    // Lowercase scheme — the same case-insensitive extraction
    // bearerAuth has always applied.
    const lower = await handle(
      build(),
      new Request('http://localhost/me', { headers: { authorization: `bearer ${token}` } })
    );
    lower.status.should.equal(200);
    // Any run of whitespace separates scheme from token.
    const wide = await handle(
      build(),
      new Request('http://localhost/me', { headers: { authorization: `BEARER\t ${token}` } })
    );
    wide.status.should.equal(200);
    // A custom prefix names the scheme; casing and separator stay lenient.
    const custom = await handle(
      build({ prefix: 'Token ' }),
      new Request('http://localhost/me', { headers: { authorization: `token ${token}` } })
    );
    custom.status.should.equal(200);
    // A header not matching the configured scheme still falls through to
    // the cookie (or 401) rather than being treated as a token.
    const mismatch = await handle(
      build({ prefix: 'Token ' }),
      new Request('http://localhost/me', { headers: { authorization: `Bearer ${token}` } })
    );
    mismatch.status.should.equal(401);
  });

  it('reads tokens from a cookie and answers 401 for invalid ones', async () => {
    const app = createApp();
    use(app, jwtAuth({ secret: SECRET, cookie: 'session' }));
    get(app, '/me', () => new Response('ok'));

    const token = await signJwt({ sub: 'u1' }, SECRET);
    const ok = await handle(
      app,
      new Request('http://localhost/me', {
        headers: { cookie: `session=${encodeURIComponent(token)}` },
      })
    );
    ok.status.should.equal(200);

    const bad = await handle(
      app,
      new Request('http://localhost/me', { headers: { cookie: 'session=garbage' } })
    );
    bad.status.should.equal(401);
  });

  it('signs and verifies RS256/PS256 round trips', async () => {
    const { privateKey, publicKey } = await crypto.subtle.generateKey(
      { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
      true,
      ['sign', 'verify']
    );
    const rs = await signJwt({ sub: 'rs' }, privateKey, { alg: 'RS256' });
    (await verifyJwt(rs, publicKey)).sub?.should.equal('rs');

    const pss = await crypto.subtle.generateKey(
      { name: 'RSA-PSS', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
      true,
      ['sign', 'verify']
    );
    const ps = await signJwt({ sub: 'ps' }, pss.privateKey, { alg: 'PS256' });
    (await verifyJwt(ps, pss.publicKey)).sub?.should.equal('ps');

    // Tampering still rejects.
    const [h, p, s] = ps.split('.');
    const forged = `${h}.${p}.${'0'.repeat(s?.length ?? 0)}`;
    ((await rejectionOf(verifyJwt(forged, pss.publicKey))) as Error).message.should.match(/signature/);
  });

  it('signs and verifies ES256 round trips', async () => {
    const pair = await crypto.subtle.generateKey(
      { name: 'ECDSA', namedCurve: 'P-256' },
      true,
      ['sign', 'verify']
    );
    const token = await signJwt({ sub: 'es' }, pair.privateKey, { alg: 'ES256' });
    (await verifyJwt(token, pair.publicKey)).sub?.should.equal('es');
  });

  it('signs and verifies with JWK material', async () => {
    const pair = await crypto.subtle.generateKey(
      { name: 'ECDSA', namedCurve: 'P-256' },
      true,
      ['sign', 'verify']
    );
    const publicJwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
    const privateJwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
    const token = await signJwt({ sub: 'jwk' }, privateJwk, { alg: 'ES256' });
    (await verifyJwt(token, publicJwk)).sub?.should.equal('jwk');
  });

  it('signs and verifies EdDSA (Ed25519) round trips and rejects tampering', async () => {
    const pair = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']);
    const token = await signJwt({ sub: 'ed' }, pair.privateKey, { alg: 'EdDSA' });
    token.split('.').length.should.equal(3);
    (await verifyJwt(token, pair.publicKey)).sub?.should.equal('ed');

    const [h, p, s] = token.split('.');
    const forged = `${h}.${p}.${'0'.repeat(s?.length ?? 0)}`;
    ((await rejectionOf(verifyJwt(forged, pair.publicKey))) as Error).message.should.match(
      /signature/
    );
  });

  it('signs and verifies EdDSA with OKP JWK material', async () => {
    const pair = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']);
    const publicJwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
    const privateJwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
    publicJwk.kty?.should.equal('OKP');
    publicJwk.crv?.should.equal('Ed25519');
    const token = await signJwt({ sub: 'okp' }, privateJwk, { alg: 'EdDSA' });
    (await verifyJwt(token, publicJwk)).sub?.should.equal('okp');
  });

  it('rejects EdDSA key-family and curve mismatches (algorithm confusion)', async () => {
    const pair = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']);
    const token = await signJwt({ a: 1 }, pair.privateKey, { alg: 'EdDSA' });

    // A secret string is not OKP material.
    ((await rejectionOf(verifyJwt(token, SECRET))) as Error).message.should.match(
      /kty 'undefined' does not match algorithm EdDSA/
    );
    // An X25519 key shares the OKP family but cannot sign.
    const x25519 = await crypto.subtle.generateKey('X25519', true, ['deriveKey']);
    ((await rejectionOf(verifyJwt(token, x25519.publicKey))) as Error).message.should.match(
      /key does not match algorithm EdDSA/
    );
    // An OKP JWK with the wrong curve rejects before import.
    const jwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
    ((await rejectionOf(verifyJwt(token, { ...jwk, crv: 'Ed448' }))) as Error).message.should.match(
      /crv 'Ed448' does not match algorithm EdDSA/
    );
    // An EC key cannot verify an EdDSA token, nor the reverse.
    const ec = await crypto.subtle.generateKey(
      { name: 'ECDSA', namedCurve: 'P-256' },
      true,
      ['sign', 'verify']
    );
    ((await rejectionOf(verifyJwt(token, ec.publicKey))) as Error).message.should.match(
      /key does not match algorithm EdDSA/
    );
    const ecToken = await signJwt({ a: 1 }, ec.privateKey, { alg: 'ES256' });
    ((await rejectionOf(verifyJwt(ecToken, pair.publicKey))) as Error).message.should.match(
      /key does not match algorithm ES256/
    );
  });

  it('rejects family-mismatched keys (algorithm confusion)', async () => {
    const token = await signJwt({ a: 1 }, SECRET, { alg: 'HS256' });
    // An RSA public key can never verify an HS token: the key family must
    // match the header alg.
    const pair = await crypto.subtle.generateKey(
      { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
      true,
      ['sign', 'verify']
    );
    const err = (await rejectionOf(verifyJwt(token, pair.publicKey))) as Error;
    err.message.should.match(/HMAC algorithm HS256 requires a secret/);
  });

  it('resolves keys from a JWKS by kid', async () => {
    const pair = await crypto.subtle.generateKey(
      { name: 'ECDSA', namedCurve: 'P-256' },
      true,
      ['sign', 'verify']
    );
    const publicJwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
    const kid = 'key-1';
    const jwks = JSON.stringify({ keys: [{ ...publicJwk, kid }] });
    const resolver = createJwksResolver('https://idp.test/jwks', {
      fetchFn: async () => new Response(jwks, { status: 200 }),
    });
    const token = await signJwt({ sub: 'kid' }, pair.privateKey, { alg: 'ES256', jwtId: kid });
    // Without a kid in the token, the first key serves; with one, it must match.
    (await verifyJwt(token, await resolver({ alg: 'ES256' }))).sub?.should.equal('kid');
    // An unknown kid rejects inside the resolver itself.
    const missing = (await rejectionOf(
      Promise.resolve().then(() => resolver({ alg: 'ES256', kid: 'key-2' }))
    )) as Error;
    missing.message.should.match(/no jwks key/);
  });

  it('refetches the jwks document once when a fresh cache misses the kid', async () => {
    const pairA = await crypto.subtle.generateKey(
      { name: 'ECDSA', namedCurve: 'P-256' },
      true,
      ['sign', 'verify']
    );
    const pairB = await crypto.subtle.generateKey(
      { name: 'ECDSA', namedCurve: 'P-256' },
      true,
      ['sign', 'verify']
    );
    const jwkA = await crypto.subtle.exportKey('jwk', pairA.publicKey);
    const jwkB = await crypto.subtle.exportKey('jwk', pairB.publicKey);
    let served = JSON.stringify({ keys: [{ ...jwkA, kid: 'A' }] });
    let fetches = 0;
    const fetchFn = async () => {
      fetches += 1;
      return new Response(served, { status: 200 });
    };
    const resolver = createJwksResolver('https://idp-rotate.test/jwks', {
      ttlMs: 600_000,
      fetchFn,
    });
    const tokenA = await signJwt({ sub: 'a' }, pairA.privateKey, { alg: 'ES256' });
    (await verifyJwt(tokenA, await resolver({ alg: 'ES256', kid: 'A' }))).sub?.should.equal('a');
    fetches.should.equal(1);
    // Rotation: the stub now serves kid B only.
    served = JSON.stringify({ keys: [{ ...jwkB, kid: 'B' }] });
    const tokenB = await signJwt({ sub: 'b' }, pairB.privateKey, { alg: 'ES256' });
    // kid B misses the fresh (mid-TTL) cache → exactly one forced refetch.
    (await verifyJwt(tokenB, await resolver({ alg: 'ES256', kid: 'B' }))).sub?.should.equal('b');
    fetches.should.equal(2);
    // A kid unknown to both documents fails without another outbound
    // fetch: the forced-refetch cooldown from the kid B rotation is still
    // open.
    const unknown = (await rejectionOf(
      Promise.resolve().then(() => resolver({ alg: 'ES256', kid: 'C' }))
    )) as Error;
    unknown.message.should.match(/no jwks key for kid 'C'/);
    fetches.should.equal(2);
  });

  it('expires jwks documents by the injected clock', async () => {
    const pairA = await crypto.subtle.generateKey(
      { name: 'ECDSA', namedCurve: 'P-256' },
      true,
      ['sign', 'verify']
    );
    const pairB = await crypto.subtle.generateKey(
      { name: 'ECDSA', namedCurve: 'P-256' },
      true,
      ['sign', 'verify']
    );
    const jwkA = await crypto.subtle.exportKey('jwk', pairA.publicKey);
    const jwkB = await crypto.subtle.exportKey('jwk', pairB.publicKey);
    let served = JSON.stringify({ keys: [{ ...jwkA, kid: 'A' }] });
    let fetches = 0;
    const fetchFn = async () => {
      fetches += 1;
      return new Response(served, { status: 200 });
    };
    let ms = 0;
    const resolver = createJwksResolver('https://idp-clock.test/jwks', {
      ttlMs: 1000,
      fetchFn,
      now: () => ms,
    });
    const tokenA = await signJwt({ sub: 'a' }, pairA.privateKey, { alg: 'ES256' });
    (await verifyJwt(tokenA, await resolver({ alg: 'ES256', kid: 'A' }))).sub
      ?.should.equal('a');
    fetches.should.equal(1);
    // Mid-TTL on the same clock: the cached document still serves.
    ms = 999;
    await resolver({ alg: 'ES256', kid: 'A' });
    fetches.should.equal(1);
    // Past the TTL the injected clock expires the document — one refetch
    // picks up the rotation, deterministically, without fake timers.
    served = JSON.stringify({ keys: [{ ...jwkB, kid: 'B' }] });
    ms = 1000;
    const tokenB = await signJwt({ sub: 'b' }, pairB.privateKey, { alg: 'ES256' });
    (await verifyJwt(tokenB, await resolver({ alg: 'ES256', kid: 'B' }))).sub
      ?.should.equal('b');
    fetches.should.equal(2);
  });

  it('does not refetch on a kid miss when this call just fetched the document', async () => {
    const pair = await crypto.subtle.generateKey(
      { name: 'ECDSA', namedCurve: 'P-256' },
      true,
      ['sign', 'verify']
    );
    const publicJwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
    let fetches = 0;
    const fetchFn = async () => {
      fetches += 1;
      return new Response(
        JSON.stringify({ keys: [{ ...publicJwk, kid: 'A' }] }),
        { status: 200 }
      );
    };
    // Cold cache: the miss happens against a document this call fetched,
    // so the forced refetch must not fire a second time.
    const resolver = createJwksResolver('https://idp-cold.test/jwks', {
      ttlMs: 600_000,
      fetchFn,
    });
    const missing = (await rejectionOf(
      Promise.resolve().then(() => resolver({ alg: 'ES256', kid: 'B' }))
    )) as Error;
    missing.message.should.match(/no jwks key for kid 'B'/);
    fetches.should.equal(1);
  });

  it('bounds forced jwks refetches for unknown kids and keeps the cached TTL', async () => {
    const pair = await crypto.subtle.generateKey(
      { name: 'ECDSA', namedCurve: 'P-256' },
      true,
      ['sign', 'verify']
    );
    const publicJwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
    let served = JSON.stringify({ keys: [{ ...publicJwk, kid: 'A' }] });
    let fetches = 0;
    const fetchFn = async () => {
      fetches += 1;
      return new Response(served, { status: 200 });
    };
    const url = 'https://idp-bounded.test/jwks';
    const backing = new Map<string, JwksEntry>();
    const store: JwksStore = {
      get: (key) => backing.get(key),
      set: (key, entry) => backing.set(key, entry),
    };
    // Fake only the clock: fetch and WebCrypto stay real.
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(0);
      const resolver = createJwksResolver(url, { ttlMs: 600_000, fetchFn, store });
      await resolver({ alg: 'ES256', kid: 'A' });
      fetches.should.equal(1);
      const document = backing.get(url);
      (document === undefined).should.equal(false);
      // A burst of unknown kids: one forced refetch total, then the
      // cooldown answers without touching the network.
      for (let i = 0; i < 5; i += 1) {
        const missing = (await rejectionOf(
          Promise.resolve().then(() => resolver({ alg: 'ES256', kid: 'ghost' }))
        )) as Error;
        missing.message.should.match(/no jwks key for kid 'ghost'/);
      }
      fetches.should.equal(2);
      // The fruitless forced refetch did not replace the document or
      // push its refresh deadline forward.
      backing.get(url)!.should.equal(document);
      // Past the 30 s cooldown, still mid-TTL: another forced refetch runs.
      vi.setSystemTime(30_001);
      await rejectionOf(
        Promise.resolve().then(() => resolver({ alg: 'ES256', kid: 'ghost' }))
      );
      fetches.should.equal(3);
      // The normal TTL path still picks up a rotation.
      served = JSON.stringify({ keys: [{ ...publicJwk, kid: 'B' }] });
      vi.setSystemTime(600_001);
      const rotated = (await resolver({ alg: 'ES256', kid: 'B' })) as JsonWebKey & {
        kid?: string;
      };
      rotated.kid?.should.equal('B');
      fetches.should.equal(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keys the import cache by a secret digest, never the raw secret', async () => {
    const secret = 'raw-secret-that-must-not-leak';
    const token = await signJwt({ sub: 'digest' }, secret);
    const keys: string[] = [];
    const backing = new Map<string, Promise<CryptoKey>>();
    const store: JwtKeyStore = {
      get: (key) => {
        keys.push(key);
        return backing.get(key);
      },
      set: (key, value) => {
        keys.push(key);
        backing.set(key, value);
      },
    };
    (await verifyJwt(token, secret, { keyStore: store })).sub?.should.equal('digest');
    keys.length.should.equal(2); // one get, one set
    keys.every((key) => !key.includes(secret)).should.equal(true);
    keys[0]!.should.match(/^SHA-256:[0-9a-f]{64}$/);
    keys[0]!.should.equal(keys[1]);
    // The digest is stable, so the same secret is a cache hit — sign
    // and verify share one entry.
    await verifyJwt(token, secret, { keyStore: store });
    backing.size.should.equal(1);
  });

  it('gates routes through jwtAuth with a jwks endpoint', async () => {
    const pair = await crypto.subtle.generateKey(
      { name: 'ECDSA', namedCurve: 'P-256' },
      true,
      ['sign', 'verify']
    );
    const publicJwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
    const jwks = JSON.stringify({ keys: [{ ...publicJwk, kid: 'k1' }] });
    // The resolver captures the fetch implementation at construction —
    // stub the global before building the app.
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response(jwks, { status: 200 });
    try {
      const app = createApp();
      // Distinct URL: the resolver cache is module-wide (5-minute TTL),
      // so tests must not share an endpoint.
      use(app, jwtAuth({ jwks: { url: 'https://idp-auth.test/jwks', ttlMs: 60_000 } }));
      get(app, '/me', () => new Response('ok'));

      const token = await signJwt({ sub: 'g' }, pair.privateKey, { alg: 'ES256' });
      const ok = await handle(
        app,
        new Request('http://localhost/me', { headers: { authorization: `Bearer ${token}` } })
      );
      ok.status.should.equal(200);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('forwards audience and issuer checks through the gate', async () => {
    const app = createApp();
    use(app, jwtAuth({ secret: SECRET, audience: 'api', issuer: 's200-test' }));
    get(app, '/me', () => new Response('ok'));

    const good = await signJwt({ sub: 'u1' }, SECRET, { audience: 'api', issuer: 's200-test' });
    const ok = await handle(
      app,
      new Request('http://localhost/me', { headers: { authorization: `Bearer ${good}` } })
    );
    ok.status.should.equal(200);

    const wrongAudience = await signJwt({ sub: 'u1' }, SECRET, {
      audience: 'other',
      issuer: 's200-test',
    });
    const aud401 = await handle(
      app,
      new Request('http://localhost/me', { headers: { authorization: `Bearer ${wrongAudience}` } })
    );
    aud401.status.should.equal(401);

    const wrongIssuer = await signJwt({ sub: 'u1' }, SECRET, {
      audience: 'api',
      issuer: 'who-else',
    });
    const iss401 = await handle(
      app,
      new Request('http://localhost/me', { headers: { authorization: `Bearer ${wrongIssuer}` } })
    );
    iss401.status.should.equal(401);
  });

  it('honors clockTolerance and requireExpiry through the gate', async () => {
    // 5 s past exp — inside a 10 s skew tolerance, outside the default 0.
    const barelyExpired = await signJwt({ sub: 'u1' }, SECRET, { expiresIn: -5 });

    const tolerant = createApp();
    use(tolerant, jwtAuth({ secret: SECRET, clockTolerance: 10 }));
    get(tolerant, '/me', () => new Response('ok'));
    const ok = await handle(
      tolerant,
      new Request('http://localhost/me', { headers: { authorization: `Bearer ${barelyExpired}` } })
    );
    ok.status.should.equal(200);

    const strict = createApp();
    use(strict, jwtAuth({ secret: SECRET }));
    get(strict, '/me', () => new Response('ok'));
    const gone = await handle(
      strict,
      new Request('http://localhost/me', { headers: { authorization: `Bearer ${barelyExpired}` } })
    );
    gone.status.should.equal(401);

    // signJwt adds iat but never exp without expiresIn.
    const noExp = await signJwt({ sub: 'u1' }, SECRET);
    const missingErr = (await rejectionOf(
      verifyJwt(noExp, SECRET, { requireExpiry: true })
    )) as Error;
    missingErr.message.should.match(/missing exp/);

    const demanding = createApp();
    use(demanding, jwtAuth({ secret: SECRET, requireExpiry: true }));
    get(demanding, '/me', () => new Response('ok'));
    const rejected = await handle(
      demanding,
      new Request('http://localhost/me', { headers: { authorization: `Bearer ${noExp}` } })
    );
    rejected.status.should.equal(401);
    // Unset (the default) keeps accepting exp-less tokens.
    const lax = createApp();
    use(lax, jwtAuth({ secret: SECRET }));
    get(lax, '/me', () => new Response('ok'));
    const laxOk = await handle(
      lax,
      new Request('http://localhost/me', { headers: { authorization: `Bearer ${noExp}` } })
    );
    laxOk.status.should.equal(200);
  });

  it('bounds the default key cache: LRU evicts the oldest import', async () => {
    const token = await signJwt({ a: 1 }, 'key-lru-anchor');
    // WebCrypto spec-mandates a DataError for zero-length HMAC keys, and
    // the rejection is cached like any import: replaying the same cached
    // rejected promise re-throws the identical Error object — the one
    // observable difference between a cache hit and a re-import.
    const first = (await rejectionOf(verifyJwt(token, ''))) as Error;
    const again = (await rejectionOf(verifyJwt(token, ''))) as Error;
    again.should.equal(first);
    // 100 distinct secrets (the default bound) push the entry out.
    for (let i = 0; i < 100; i += 1) {
      await rejectionOf(verifyJwt(token, `key-lru-${i}`));
    }
    const reimported = (await rejectionOf(verifyJwt(token, ''))) as Error;
    reimported.should.not.equal(first);
  });

  it('bounds the default jwks cache: LRU evicts the least recently used URL', async () => {
    const pair = await crypto.subtle.generateKey(
      { name: 'ECDSA', namedCurve: 'P-256' },
      true,
      ['sign', 'verify']
    );
    const publicJwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
    const jwks = JSON.stringify({ keys: [{ ...publicJwk, kid: 'k' }] });
    let fetches = 0;
    const fetchFn = async () => {
      fetches += 1;
      return new Response(jwks, { status: 200 });
    };
    const resolverAt = (i: number) =>
      createJwksResolver(`https://idp-lru.test/jwks-${i}`, { ttlMs: 600_000, fetchFn });
    // Fill the cache to its bound (50 URLs).
    for (let i = 0; i < 50; i += 1) {
      await resolverAt(i)({ alg: 'ES256' });
    }
    fetches.should.equal(50);
    // Touching URL 0 bumps its recency without a refetch.
    await resolverAt(0)({ alg: 'ES256' });
    fetches.should.equal(50);
    // One more URL evicts the oldest — URL 1, not the touched URL 0.
    await resolverAt(50)({ alg: 'ES256' });
    fetches.should.equal(51);
    await resolverAt(0)({ alg: 'ES256' });
    fetches.should.equal(51);
    await resolverAt(1)({ alg: 'ES256' });
    fetches.should.equal(52);
  });

  it('verifies through an injected key store, bypassing the default cache', async () => {
    const token = await signJwt({ sub: 'store' }, 'inject-key-secret');
    const backing = new Map<string, Promise<CryptoKey>>();
    const gets: string[] = [];
    const store: JwtKeyStore = {
      get: (key) => {
        gets.push(key);
        return backing.get(key);
      },
      set: (key, value) => {
        backing.set(key, value);
      },
    };
    (await verifyJwt(token, 'inject-key-secret', { keyStore: store })).sub?.should.equal('store');
    gets.length.should.equal(1);
    backing.size.should.equal(1);
    // The second verify is a store hit — no fresh import, no growth.
    await verifyJwt(token, 'inject-key-secret', { keyStore: store });
    gets.length.should.equal(2);
    backing.size.should.equal(1);
    // A pre-imported key served verbatim from the store verifies too.
    const preseeded = await crypto.subtle.importKey(
      'raw',
      new TextEncoder().encode('preseeded-secret'),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign', 'verify']
    );
    const preToken = await signJwt({ sub: 'pre' }, 'preseeded-secret');
    (await verifyJwt(preToken, 'preseeded-secret', {
      keyStore: { get: () => Promise.resolve(preseeded), set: () => undefined },
    })).sub?.should.equal('pre');
  });

  it('serves jwks resolution from an injected store with TTL refresh intact', async () => {
    const pair = await crypto.subtle.generateKey(
      { name: 'ECDSA', namedCurve: 'P-256' },
      true,
      ['sign', 'verify']
    );
    const publicJwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
    const jwks = JSON.stringify({ keys: [{ ...publicJwk, kid: 'k' }] });
    let fetches = 0;
    const fetchFn = async () => {
      fetches += 1;
      return new Response(jwks, { status: 200 });
    };
    const backing = new Map<string, JwksEntry>();
    const store: JwksStore = {
      get: (url) => backing.get(url),
      set: (url, entry) => backing.set(url, entry),
    };
    const resolver = createJwksResolver('https://idp-injected.test/jwks', {
      ttlMs: 600_000,
      fetchFn,
      store,
    });
    await resolver({ alg: 'ES256' });
    await resolver({ alg: 'ES256', kid: 'k' });
    fetches.should.equal(1);
    backing.size.should.equal(1);
    // An expired entry refreshes even in an injected store.
    const stale = new Map<string, JwksEntry>([
      ['https://idp-stale.test/jwks', { exp: Date.now() - 1, keys: [{ kid: 'old' }] }],
    ]);
    const staleResolver = createJwksResolver('https://idp-stale.test/jwks', {
      ttlMs: 600_000,
      fetchFn,
      store: { get: (url) => stale.get(url), set: (url, entry) => stale.set(url, entry) },
    });
    ((await staleResolver({ alg: 'ES256', kid: 'k' })) as JsonWebKey & { kid?: string }).kid?.should.equal('k');
    fetches.should.equal(2);
    // An unexpired pre-seeded entry skips the fetch entirely.
    const fresh = new Map<string, JwksEntry>([
      ['https://idp-fresh.test/jwks', { exp: Date.now() + 600_000, keys: [{ ...publicJwk, kid: 'seeded' }] }],
    ]);
    const freshResolver = createJwksResolver('https://idp-fresh.test/jwks', {
      fetchFn,
      store: { get: (url) => fresh.get(url), set: () => undefined },
    });
    ((await freshResolver({ alg: 'ES256', kid: 'seeded' })) as JsonWebKey & { kid?: string }).kid?.should.equal('seeded');
    fetches.should.equal(2);
  });

  it('threads an injected key store through jwtAuth', async () => {
    const sets: string[] = [];
    const store: JwtKeyStore = {
      get: () => undefined,
      set: (key) => {
        sets.push(key);
      },
    };
    const app = createApp();
    use(app, jwtAuth({ secret: 'auth-store-secret', keyStore: store }));
    get(app, '/me', () => new Response('ok'));
    const token = await signJwt({ sub: 'a' }, 'auth-store-secret');
    const ok = await handle(
      app,
      new Request('http://localhost/me', { headers: { authorization: `Bearer ${token}` } })
    );
    ok.status.should.equal(200);
    sets.length.should.equal(1);
  });

  it('accepts a jwks store through the jwtAuth shorthand', async () => {
    const pair = await crypto.subtle.generateKey(
      { name: 'ECDSA', namedCurve: 'P-256' },
      true,
      ['sign', 'verify']
    );
    const publicJwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
    let fetches = 0;
    const backing = new Map<string, JwksEntry>();
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => {
      fetches += 1;
      return new Response(JSON.stringify({ keys: [{ ...publicJwk, kid: 'k1' }] }));
    };
    try {
      const app = createApp();
      use(app, jwtAuth({
        jwks: {
          url: 'https://idp-shorthand.test/jwks',
          store: { get: (url) => backing.get(url), set: (url, entry) => backing.set(url, entry) },
        },
      }));
      get(app, '/me', () => new Response('ok'));
      const token = await signJwt({ sub: 'g' }, pair.privateKey, { alg: 'ES256' });
      const ok = await handle(
        app,
        new Request('http://localhost/me', { headers: { authorization: `Bearer ${token}` } })
      );
      ok.status.should.equal(200);
      fetches.should.equal(1);
      backing.size.should.equal(1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('fails JWKS fetches as JwtErrors on timeout, abort and network errors', async () => {
    let receivedSignal: AbortSignal | undefined;
    const timed = createJwksResolver('https://idp-timeout.test/jwks', {
      timeoutMs: 25,
      fetchFn: (_url, init) => {
        receivedSignal = init?.signal ?? undefined;
        return new Promise<Response>(() => undefined);
      },
    });
    const timeoutError = (await rejectionOf(timed({ alg: 'ES256' }))) as Error;
    isJwtError(timeoutError).should.be.true;
    timeoutError.message.should.match(/jwks fetch timed out after 25 ms/);
    receivedSignal?.should.be.an.instanceOf(AbortSignal);

    let bodyCancelled = false;
    const stallingBodyResolver = createJwksResolver('https://idp-body-timeout.test/jwks', {
      timeoutMs: 25,
      fetchFn: async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            cancel() {
              bodyCancelled = true;
            },
          }),
          { status: 200 }
        ),
    });
    const bodyTimeout = (await rejectionOf(
      stallingBodyResolver({ alg: 'ES256' })
    )) as Error;
    isJwtError(bodyTimeout).should.be.true;
    bodyTimeout.message.should.match(/jwks fetch timed out/);
    bodyCancelled.should.equal(true);

    let abortedFetches = 0;
    const abortController = new AbortController();
    const aborting = createJwksResolver('https://idp-abort.test/jwks', {
      signal: abortController.signal,
      timeoutMs: Number.POSITIVE_INFINITY,
      fetchFn: () => {
        abortedFetches += 1;
        return new Promise<Response>(() => undefined);
      },
    });
    const pending = aborting({ alg: 'ES256' });
    abortController.abort();
    const abortError = (await rejectionOf(pending)) as Error;
    isJwtError(abortError).should.be.true;
    abortError.message.should.equal('jwks fetch aborted');
    abortedFetches.should.equal(1);

    const preAborted = new AbortController();
    preAborted.abort();
    let preAbortedFetches = 0;
    const skipped = createJwksResolver('https://idp-pre-abort.test/jwks', {
      signal: preAborted.signal,
      timeoutMs: Number.POSITIVE_INFINITY,
      fetchFn: async () => {
        preAbortedFetches += 1;
        return new Response('{}');
      },
    });
    const skippedError = (await rejectionOf(skipped({ alg: 'ES256' }))) as Error;
    isJwtError(skippedError).should.be.true;
    skippedError.message.should.match(/jwks fetch aborted/);
    preAbortedFetches.should.equal(0);

    const network = createJwksResolver('https://idp-network.test/jwks', {
      timeoutMs: 100,
      fetchFn: async () => {
        throw new TypeError('socket closed');
      },
    });
    const networkError = (await rejectionOf(network({ alg: 'ES256' }))) as Error;
    isJwtError(networkError).should.be.true;
    networkError.message.should.equal('jwks fetch failed: socket closed');

    // Bad bounds are creation-time programmer errors; Infinity is the
    // supported disable value for both.
    (() => createJwksResolver('https://idp-bad.test/jwks', { timeoutMs: -1 })).should.throw(
      /Invalid jwt timeoutMs/
    );
    (() => createJwksResolver('https://idp-bad.test/jwks', { maxBytes: 1.5 })).should.throw(
      /Invalid jwt maxBytes/
    );
  });

  it('bounds JWKS responses by content-length and streamed bytes', async () => {
    const pair = await crypto.subtle.generateKey(
      { name: 'ECDSA', namedCurve: 'P-256' },
      true,
      ['sign', 'verify']
    );
    const publicJwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
    const validJwks = JSON.stringify({ keys: [{ ...publicJwk, kid: 'bounded' }] });

    // A declared length over budget rejects before the body reader is
    // opened and cancels the source response. (Constructing the Response
    // may prefill the first stream chunk, so at most one eager pull is
    // possible; the early rejection never drives further reads.)
    let pulled = 0;
    let contentLengthCancelled = false;
    const contentLengthBody = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        controller.enqueue(new TextEncoder().encode(validJwks));
        controller.close();
      },
      cancel() {
        contentLengthCancelled = true;
      },
    });
    const contentLengthResolver = createJwksResolver(
      'https://idp-content-length.test/jwks',
      {
        maxBytes: 64,
        fetchFn: async () =>
          new Response(contentLengthBody, {
            status: 200,
            headers: { 'content-length': '9999' },
          }),
      }
    );
    const declaredError = (await rejectionOf(
      contentLengthResolver({ alg: 'ES256' })
    )) as Error;
    isJwtError(declaredError).should.be.true;
    declaredError.message.should.match(/too large/);
    declaredError.message.should.match(/maxBytes \(64\)/);
    pulled.should.be.at.most(1);
    contentLengthCancelled.should.equal(true);

    // Without a content-length, streaming chunks are counted and cancelled
    // at the crossing chunk without buffering the rest.
    let streamPulled = 0;
    let streamCancelled = false;
    const chunkedBody = new ReadableStream<Uint8Array>({
      pull(controller) {
        streamPulled += 1;
        if (streamPulled > 50) {
          controller.close();
          return;
        }
        controller.enqueue(new Uint8Array(40).fill(0x20));
      },
      cancel() {
        streamCancelled = true;
      },
    });
    const streamedResolver = createJwksResolver('https://idp-stream-limit.test/jwks', {
      maxBytes: 64,
      fetchFn: async () => new Response(chunkedBody, { status: 200 }),
    });
    const streamedError = (await rejectionOf(
      streamedResolver({ alg: 'ES256' })
    )) as Error;
    isJwtError(streamedError).should.be.true;
    streamedError.message.should.match(/too large/);
    streamCancelled.should.equal(true);
    streamPulled.should.be.below(10);

    // Infinity lifts both the body bound and the timeout; a valid document
    // verifies normally through the resolver.
    const unlimitedResolver = createJwksResolver('https://idp-unlimited.test/jwks', {
      timeoutMs: Number.POSITIVE_INFINITY,
      maxBytes: Number.POSITIVE_INFINITY,
      fetchFn: async () => new Response(validJwks, { status: 200 }),
    });
    const resolved = (await unlimitedResolver({ alg: 'ES256', kid: 'bounded' })) as
      | (JsonWebKey & { kid?: string })
      | undefined;
    resolved?.kid?.should.equal('bounded');

    // JSON scalars are malformed JWKS documents, not unclassified TypeErrors.
    const scalarResolver = createJwksResolver('https://idp-scalar.test/jwks', {
      fetchFn: async () => new Response('null', { status: 200 }),
    });
    const scalarError = (await rejectionOf(scalarResolver({ alg: 'ES256' }))) as Error;
    isJwtError(scalarError).should.be.true;
    scalarError.message.should.equal('malformed jwks: missing keys');
  });

  it('forwards jwks hardening options and maps failures to 401 through jwtAuth', async () => {
    const pair = await crypto.subtle.generateKey(
      { name: 'ECDSA', namedCurve: 'P-256' },
      true,
      ['sign', 'verify']
    );
    const publicJwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
    const jwks = JSON.stringify({ keys: [{ ...publicJwk, kid: 'auth' }] });
    const token = await signJwt({ sub: 'h' }, pair.privateKey, { alg: 'ES256' });
    const authRequest = () =>
      new Request('http://localhost/me', {
        headers: { authorization: `Bearer ${token}` },
      });
    const buildApp = (jwksOptions: {
      readonly url: string;
      readonly fetchFn?: typeof fetch;
      readonly timeoutMs?: number;
      readonly signal?: AbortSignal;
      readonly maxBytes?: number;
    }) => {
      const app = createApp();
      use(app, jwtAuth({ jwks: jwksOptions }));
      get(app, '/me', () => new Response('ok'));
      return app;
    };

    // fetchFn is forwarded through the shorthand (no global stub needed).
    let forwardedFetches = 0;
    const okApp = buildApp({
      url: 'https://idp-auth-forward.test/jwks',
      fetchFn: async () => {
        forwardedFetches += 1;
        return new Response(jwks, { status: 200 });
      },
    });
    (await handle(okApp, authRequest())).status.should.equal(200);
    forwardedFetches.should.equal(1);

    // timeoutMs applies to the JWKS fetch and becomes a 401 invalid_token.
    const timeoutApp = buildApp({
      url: 'https://idp-auth-timeout.test/jwks',
      timeoutMs: 25,
      fetchFn: () => new Promise<Response>(() => undefined),
    });
    const timed = await handle(timeoutApp, authRequest());
    timed.status.should.equal(401);
    timed.headers.get('www-authenticate')!.should.match(/error="invalid_token"/);

    // maxBytes rejects an oversized document as 401.
    const sizeApp = buildApp({
      url: 'https://idp-auth-size.test/jwks',
      maxBytes: 8,
      fetchFn: async () => new Response(jwks, { status: 200 }),
    });
    const sized = await handle(sizeApp, authRequest());
    sized.status.should.equal(401);
    sized.headers.get('www-authenticate')!.should.match(/error="invalid_token"/);

    // A pre-aborted caller signal skips the fetch and yields 401.
    const aborted = new AbortController();
    aborted.abort();
    let skippedFetches = 0;
    const abortApp = buildApp({
      url: 'https://idp-auth-abort.test/jwks',
      signal: aborted.signal,
      fetchFn: async () => {
        skippedFetches += 1;
        return new Response(jwks, { status: 200 });
      },
    });
    const abortedRes = await handle(abortApp, authRequest());
    abortedRes.status.should.equal(401);
    abortedRes.headers.get('www-authenticate')!.should.match(/error="invalid_token"/);
    skippedFetches.should.equal(0);

    // Network failures map to JwtError (401), not an unclassified 500.
    const networkApp = buildApp({
      url: 'https://idp-auth-network.test/jwks',
      fetchFn: async () => {
        throw new TypeError('dns failed');
      },
    });
    const networkRes = await handle(networkApp, authRequest());
    networkRes.status.should.equal(401);
    networkRes.headers.get('www-authenticate')!.should.match(/error="invalid_token"/);
  });
});

/** base64url for the alg:none probe. */
function b64url(text: string): string {
  return Buffer.from(text).toString('base64url');
}
