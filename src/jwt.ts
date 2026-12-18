/**
 * JWT over WebCrypto — HS (HMAC), RS (RSASSA-PKCS1-v1_5), PS (RSA-PSS),
 * ES (ECDSA), and EdDSA (Ed25519) families, plus a JWKS resolver for key
 * rotation. No crypto dependency: key import, signing, and verification
 * run through `crypto.subtle`.
 *
 * Algorithm/key pairing is enforced by family — the `alg` header picks
 * the family, and the supplied key must match it (HMAC requires a secret
 * — a string or raw bytes; RS/PS require an RSA key; ES requires an EC
 * key; EdDSA requires an Ed25519 OKP key — JWK `kty:'OKP'` with
 * `crv:'Ed25519'`).
 * This closes the HS/RSA algorithm-confusion attack without a
 * caller-maintained allowlist (an allowlist can still narrow the
 * default "everything").
 *
 * EdDSA runs wherever WebCrypto implements Ed25519 (stable in Node ≥ 20
 * and current browsers); a runtime without it gets a clear `JwtError`
 * from a one-time capability probe instead of the platform's opaque
 * `NotSupportedError`.
 *
 * @module
 */

import type { Ctx, Middleware, State } from './types';

import { extractBearer, unauthorized } from './auth';
import { lruStore } from './bounded-collections';
import { concatBytes } from './bytes';
import { getCookie } from './cookies';
import {
  b64urlDecode as decodeB64url,
  b64urlEncode,
  cachedImport,
  getHmacKey,
  hmacVerify,
  materialDigest,
  type HmacKeyCache,
  utf8Bytes,
} from './crypto-util';
import { composeSignals } from './signal';

/** Decoding that keeps this module's throw-site contract: any invalid
 * input (padding, out-of-alphabet char, impossible length) surfaces as
 * the same plain `Error` verifyJwt's callers and the header/payload
 * catch blocks below pin. */
function b64urlDecode(text: string): Uint8Array {
  const bytes = decodeB64url(text);
  if (bytes === null) {
    throw new Error('invalid base64url input');
  }
  return bytes;
}

// Module-level singleton — every token parse reuses one decoder (the
// body/multipart convention).
const decoder = new TextDecoder();

type AlgInfo =
  | { readonly kind: 'hmac'; readonly hash: 'SHA-256' | 'SHA-384' | 'SHA-512' }
  | {
      readonly kind: 'rsa';
      readonly hash: 'SHA-256' | 'SHA-384' | 'SHA-512';
      readonly algName: 'RSASSA-PKCS1-v1_5' | 'RSA-PSS';
    }
  | {
      readonly kind: 'ec';
      readonly hash: 'SHA-256' | 'SHA-384' | 'SHA-512';
      readonly curve: 'P-256' | 'P-384' | 'P-521';
    }
  | {
      /** RFC 8037 `EdDSA` — Ed25519 only: Ed448 is not in browser
       * WebCrypto secure-curves support, so it stays out of the table. */
      readonly kind: 'ed';
    };

const ALG_INFO = {
  HS256: { kind: 'hmac', hash: 'SHA-256' },
  HS384: { kind: 'hmac', hash: 'SHA-384' },
  HS512: { kind: 'hmac', hash: 'SHA-512' },
  RS256: { kind: 'rsa', hash: 'SHA-256', algName: 'RSASSA-PKCS1-v1_5' },
  RS384: { kind: 'rsa', hash: 'SHA-384', algName: 'RSASSA-PKCS1-v1_5' },
  RS512: { kind: 'rsa', hash: 'SHA-512', algName: 'RSASSA-PKCS1-v1_5' },
  PS256: { kind: 'rsa', hash: 'SHA-256', algName: 'RSA-PSS' },
  PS384: { kind: 'rsa', hash: 'SHA-384', algName: 'RSA-PSS' },
  PS512: { kind: 'rsa', hash: 'SHA-512', algName: 'RSA-PSS' },
  ES256: { kind: 'ec', hash: 'SHA-256', curve: 'P-256' },
  ES384: { kind: 'ec', hash: 'SHA-384', curve: 'P-384' },
  ES512: { kind: 'ec', hash: 'SHA-512', curve: 'P-521' },
  EdDSA: { kind: 'ed' },
} as const satisfies Record<string, AlgInfo>;

export type JwtAlgorithm = keyof typeof ALG_INFO;

/** Key material: an HMAC secret, an imported `CryptoKey`, or a JWK. */
export type JwtKey = string | Uint8Array | CryptoKey | JsonWebKey;

/** A JWK with the `kid` rotation field (TS's dom `JsonWebKey` lacks it). */
type JwkWithKid = JsonWebKey & { readonly kid?: string };

/** PSS salt lengths per RFC 7518 §3.5: the hash's digest size. */
function pssSaltLength(hash: 'SHA-256' | 'SHA-384' | 'SHA-512'): number {
  return hash === 'SHA-256' ? 32 : hash === 'SHA-384' ? 48 : 64;
}

/** Subtle sign/verify algorithm parameters for the asymmetric families:
 * Ed25519 takes the string identifier (some runtimes mishandle the
 * object form for secure curves), RSA-PSS carries its RFC 7518 §3.5
 * salt length, and the rest name the hash in an algorithm object. */
function asymParams(
  info: Exclude<AlgInfo, { kind: 'hmac' }>
): AlgorithmIdentifier | string {
  if (info.kind === 'ed') {
    return 'Ed25519';
  }
  if (info.kind === 'rsa') {
    return info.algName === 'RSA-PSS'
      ? ({ name: 'RSA-PSS', saltLength: pssSaltLength(info.hash) } as AlgorithmIdentifier)
      : ({ name: info.algName, hash: info.hash } as AlgorithmIdentifier);
  }
  return { name: 'ECDSA', hash: info.hash } as AlgorithmIdentifier;
}

/** The full parameter set per family — HMAC signs (and re-signs to
 * verify) with the string identifier. */
function signatureParams(info: AlgInfo): AlgorithmIdentifier | string {
  return info.kind === 'hmac' ? 'HMAC' : asymParams(info);
}

function jwtError(message: string): Error {
  const error = new Error(message);
  error.name = 'JwtError';
  return error;
}

/** Shape predicate for verification failures (check the `name`, not `instanceof`). */
export function isJwtError(error: unknown): boolean {
  return error instanceof Error && error.name === 'JwtError';
}

/**
 * Key-import cache — an alias of crypto-util's {@link HmacKeyCache} (the
 * same `get`/`set` contract `lruStore` returns), kept under jwt's name
 * so an injected store slots in without an adapter on either side. The
 * key encodes the algorithm and usages plus a SHA-256 hex digest of the
 * key material — the material itself is never embedded, since an
 * injected store may persist or log whatever it is keyed by. The value
 * is a `Promise` of a process-local, non-extractable `CryptoKey`: it
 * cannot be serialized or shipped to another process, so an injected
 * store customizes the in-process import cache (its bounds, eviction
 * policy, or an id→secret mapping the process imports itself) rather
 * than sharing imported keys across instances. The default is an
 * in-process LRU bounded at 100 entries; injecting a store bypasses it
 * entirely.
 */
export type JwtKeyStore = HmacKeyCache;

/** Default key-store bound: past this many distinct imports the least
 * recently used entry is dropped (re-imported on demand), so attacker-
 * shaped key material cannot grow the cache without bound. */
const KEY_CACHE_LIMIT = 100;

const defaultKeyStore: JwtKeyStore = lruStore(KEY_CACHE_LIMIT);

/** One imported asymmetric key per (alg, JWK digest, usage). */
async function importAsymKey(
  jwk: JsonWebKey,
  alg: JwtAlgorithm,
  usages: readonly KeyUsage[],
  store: JwtKeyStore
): Promise<CryptoKey> {
  const info = ALG_INFO[alg];
  const cacheKey = `${alg}:${usages.join('+')}:${await materialDigest(JSON.stringify(jwk))}`;
  return cachedImport(store, cacheKey, () => {
    if (info.kind === 'rsa') {
      return crypto.subtle.importKey(
        'jwk',
        jwk,
        { name: info.algName, hash: info.hash },
        false,
        usages
      );
    }
    if (info.kind === 'ec') {
      return crypto.subtle.importKey(
        'jwk',
        jwk,
        { name: 'ECDSA', namedCurve: info.curve },
        false,
        usages
      );
    }
    if (info.kind === 'ed') {
      // The string identifier, not an algorithm object — some runtimes
      // mishandle the object form for secure curves.
      return crypto.subtle.importKey('jwk', jwk, 'Ed25519', false, usages);
    }
    throw jwtError(`HMAC key material cannot be imported as a JWK (${alg})`);
  });
}

function isSecretKey(key: JwtKey): key is string | Uint8Array {
  return typeof key === 'string' || key instanceof Uint8Array;
}

/** True when a CryptoKey's algorithm family matches the JWT alg. */
function keyMatches(key: CryptoKey, info: AlgInfo): boolean {
  const name = key.algorithm.name;
  switch (info.kind) {
    case 'hmac':
      return name === 'HMAC';
    case 'rsa':
      return name === info.algName;
    case 'ec':
      return name === 'ECDSA';
    case 'ed':
      // X25519 keys share the OKP family but cannot sign — the name is
      // the discriminator.
      return name === 'Ed25519';
  }
}

/** Ed25519 capability probe — undefined until first asked, then the
 * cached verdict. Probing with a real (non-extractable, immediately
 * dropped) keygen is the honest test: it exercises the same code path
 * import/sign/verify would. */
let ed25519Support: Promise<boolean> | undefined;

/** Throws a clear `JwtError` when this runtime's WebCrypto lacks
 * Ed25519 (pre-20 Node, some embedded runtimes) — one keygen, cached
 * for the process lifetime, so the check costs nothing after the first
 * EdDSA token. */
async function assertEd25519(): Promise<void> {
  if (ed25519Support === undefined) {
    ed25519Support = crypto.subtle
      .generateKey('Ed25519', false, ['sign'])
      .then(
        () => true,
        () => false
      );
  }
  if (!(await ed25519Support)) {
    throw jwtError(
      'EdDSA is not supported by this runtime\'s WebCrypto (Ed25519 is stable in Node >= 20)'
    );
  }
}

/** Resolves key material for one operation, rejecting family mismatches.
 * HMAC keys import with both usages (verification re-signs and compares
 * constant-time), so signing and verifying the same secret share one
 * cached import. */
async function resolveKey(
  key: JwtKey,
  alg: JwtAlgorithm,
  usages: readonly KeyUsage[],
  store: JwtKeyStore
): Promise<CryptoKey> {
  const info = ALG_INFO[alg];
  if (info.kind === 'ed') {
    await assertEd25519();
  }
  if (info.kind === 'hmac') {
    if (!isSecretKey(key)) {
      throw jwtError(`HMAC algorithm ${alg} requires a secret string or Uint8Array`);
    }
    // The store passes through as-is — JwtKeyStore *is* the shared HMAC
    // cache contract (HmacKeyCache), same get/set shape.
    return getHmacKey(key, info.hash, store);
  }
  if (key instanceof CryptoKey) {
    if (!keyMatches(key, info)) {
      throw jwtError(`key does not match algorithm ${alg}`);
    }
    return key;
  }
  const jwk = key as JsonWebKey;
  const expected = info.kind === 'rsa' ? 'RSA' : info.kind === 'ec' ? 'EC' : 'OKP';
  if (jwk.kty !== expected) {
    throw jwtError(`key kty '${String(jwk.kty)}' does not match algorithm ${alg}`);
  }
  if (info.kind === 'ed' && jwk.crv !== 'Ed25519') {
    throw jwtError(`key crv '${String(jwk.crv)}' does not match algorithm ${alg} (Ed25519 only)`);
  }
  return importAsymKey(jwk, alg, usages, store);
}

export type JwtSignOptions = {
  /** Algorithm; default HS256. Required when signing with a `CryptoKey`
   * or JWK (it cannot be derived safely). */
  readonly alg?: JwtAlgorithm;
  /** Lifetime in seconds from now (sets `exp`). */
  readonly expiresIn?: number;
  /** Delay in seconds before the token becomes valid (sets `nbf`). */
  readonly notBefore?: number;
  /** `iat` in seconds; default now. `false` omits the claim. */
  readonly issuedAt?: number | false;
  readonly audience?: string | readonly string[];
  readonly issuer?: string;
  readonly subject?: string;
  readonly jwtId?: string;
  /** Clock override (tests, deterministic replays); default `Date.now`.
   * Milliseconds epoch — `iat`/`exp`/`nbf` derive from it exactly as
   * they do from the real clock. */
  readonly now?: () => number;
  /**
   * Key-import cache — the signing twin of `verifyJwt`'s option. The
   * default is an in-process LRU bounded at 100 entries; injecting a
   * store bypasses it entirely. Keys are SHA-256 digests of the key
   * material (never the raw secret).
   */
  readonly keyStore?: JwtKeyStore;
};

/** The standard registered claims — present when the options set them. */
export type RegisteredClaims = {
  readonly iat?: number;
  readonly exp?: number;
  readonly nbf?: number;
  readonly iss?: string;
  readonly sub?: string;
  readonly aud?: string | string[];
  readonly jti?: string;
};

/**
 * Signs a payload as a compact JWT: `b64url(header).b64url(payload).b64url(signature)`.
 * Claims from the options override same-named payload keys.
 */
export async function signJwt(
  payload: Record<string, unknown>,
  key: JwtKey,
  options: JwtSignOptions = {}
): Promise<string> {
  if (options.alg === undefined && !isSecretKey(key)) {
    throw jwtError('signJwt: the alg option is required when signing with a CryptoKey or JWK');
  }
  const alg = options.alg ?? 'HS256';
  const info = ALG_INFO[alg];
  const now = Math.floor((options.now ?? Date.now)() / 1000);
  const claims: Record<string, unknown> = { ...payload };
  if (options.issuedAt !== false) {
    claims.iat = options.issuedAt ?? now;
  }
  if (options.expiresIn !== undefined) {
    claims.exp = now + options.expiresIn;
  }
  if (options.notBefore !== undefined) {
    claims.nbf = now + options.notBefore;
  }
  if (options.audience !== undefined) {
    claims.aud = options.audience;
  }
  if (options.issuer !== undefined) {
    claims.iss = options.issuer;
  }
  if (options.subject !== undefined) {
    claims.sub = options.subject;
  }
  if (options.jwtId !== undefined) {
    claims.jti = options.jwtId;
  }
  const headerText = b64urlEncode(utf8Bytes(JSON.stringify({ alg, typ: 'JWT' })));
  const payloadText = b64urlEncode(utf8Bytes(JSON.stringify(claims)));
  const signingKey = await resolveKey(key, alg, ['sign'], options.keyStore ?? defaultKeyStore);
  const data = utf8Bytes(`${headerText}.${payloadText}`);
  const sig = new Uint8Array(
    await crypto.subtle.sign(signatureParams(info), signingKey, data)
  );
  return `${headerText}.${payloadText}.${b64urlEncode(sig)}`;
}

export type JwtVerifyOptions = {
  /** Allowed algorithms; default every supported one. `none` is rejected
   * unconditionally. Key-family matching still guards against confusion:
   * the supplied key must match the header's algorithm family. */
  readonly algorithms?: readonly JwtAlgorithm[];
  /** Required audience(s) — the token's `aud` must intersect. */
  readonly audience?: string | readonly string[];
  /** Required issuer(s). */
  readonly issuer?: string | readonly string[];
  /** Clock skew tolerance in seconds; default 0. */
  readonly clockTolerance?: number;
  /** Reject tokens whose payload carries no numeric `exp` claim; default
   * false — expiry stays optional, as before. */
  readonly requireExpiry?: boolean;
  /**
   * Key-import cache. The default is an in-process LRU bounded at 100
   * entries; injecting a store bypasses the default cache entirely. Keys
   * are SHA-256 digests of the key material (never the raw secret); values
   * are process-local `CryptoKey`s, so a store bounds/expires imports in
   * this process rather than sharing them across instances.
   */
  readonly keyStore?: JwtKeyStore;
  /** Clock override (tests, deterministic replays); default `Date.now`.
   * Milliseconds epoch — the `exp`/`nbf`/`iat` checks run against it
   * exactly as they do against the real clock. */
  readonly now?: () => number;
};

/** Throws unless the token's claim intersects the allowed set — a
 * scalar option widens to a one-element list, and the claim itself may
 * be an array (RFC 7519 §4.1.3 `aud`). */
function hasValue(
  allowed: string | readonly string[] | undefined,
  value: unknown,
  what: string
): void {
  if (allowed === undefined) {
    return;
  }
  const list = typeof allowed === 'string' ? [allowed] : allowed;
  const values = Array.isArray(value) ? value : [value];
  const ok = values.some((item) => list.some((expected) => expected === item));
  if (!ok) {
    throw jwtError(`token ${what} '${String(values[0])}' not allowed`);
  }
}

/**
 * Verifies a compact JWT: structure, algorithm, signature, expiry,
 * not-before, and requested audience/issuer. Returns the payload plus its
 * registered claims; throws a `JwtError` on any failure. HMAC verification
 * compares constant-time against a re-signed digest; asymmetric families
 * verify through `crypto.subtle.verify`.
 */
export async function verifyJwt<T = Record<string, unknown>>(
  token: string,
  key: JwtKey,
  options: JwtVerifyOptions = {}
): Promise<T & RegisteredClaims> {
  const parts = token.split('.');
  const header = headerFromParts(parts);
  const [headerText, payloadText, sigText] = parts;
  if (
    typeof header.alg !== 'string' ||
    !Object.hasOwn(ALG_INFO, header.alg) ||
    (options.algorithms !== undefined && !options.algorithms.includes(header.alg as JwtAlgorithm))
  ) {
    throw jwtError(`unsupported algorithm '${String(header.alg)}'`);
  }
  const alg = header.alg as JwtAlgorithm;
  const info = ALG_INFO[alg];
  // The confusion defense lives in resolveKey: an RS header can never be
  // verified with HMAC secret bytes, and vice versa.
  const verifyingKey = await resolveKey(key, alg, ['verify'], options.keyStore ?? defaultKeyStore);
  const data = utf8Bytes(`${headerText}.${payloadText}`);
  if (info.kind === 'hmac') {
    // hmacVerify re-signs and compares constant-time. The resolved key
    // (imported 'sign'+'verify' above) passes through untouched — the
    // usage-aware import already happened through the caller's store.
    if (!(await hmacVerify(data, sigText ?? '', verifyingKey))) {
      throw jwtError('invalid signature');
    }
  } else {
    // The signature segment decodes here, lazily: an undecodable segment
    // is an invalid signature (JwtError → 401 through jwtAuth), not the
    // plain Error the module-local decoder would throw past the contract.
    // The HMAC twin reaches the same verdict by decoding inside hmacVerify.
    const sigBytes = decodeB64url(sigText ?? '');
    if (sigBytes === null) {
      throw jwtError('invalid signature');
    }
    const ok = await crypto.subtle.verify(
      asymParams(info),
      verifyingKey,
      sigBytes as Uint8Array<ArrayBuffer>,
      data as Uint8Array<ArrayBuffer>
    );
    if (!ok) {
      throw jwtError('invalid signature');
    }
  }
  let payload: T & RegisteredClaims;
  try {
    const parsed: unknown = JSON.parse(
      decoder.decode(b64urlDecode(payloadText ?? ''))
    );
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error('payload is not an object');
    }
    payload = parsed as T & RegisteredClaims;
  } catch {
    throw jwtError('malformed token payload');
  }
  const now = Math.floor((options.now ?? Date.now)() / 1000);
  const tolerance = options.clockTolerance ?? 0;
  if (options.requireExpiry === true && typeof payload.exp !== 'number') {
    throw jwtError('token missing exp');
  }
  // RFC 7519 §4.1.4: the current time MUST be *before* exp — exp === now
  // is already expired (the same <= polarity csrf's expiry uses; the
  // tolerance only widens acceptance for clock skew).
  if (typeof payload.exp === 'number' && payload.exp <= now - tolerance) {
    throw jwtError('token expired');
  }
  if (typeof payload.nbf === 'number' && payload.nbf > now + tolerance) {
    throw jwtError('token not yet valid');
  }
  if (typeof payload.iat === 'number' && payload.iat > now + tolerance) {
    throw jwtError('token issued in the future');
  }
  hasValue(options.issuer, payload.iss, 'issuer');
  hasValue(options.audience, payload.aud, 'audience');
  return payload;
}

/** The token header a key resolver sees. */
export type JwtHeader = {
  readonly alg: string;
  readonly kid?: string;
};

/** Resolves key material from a token header — the key-rotation hook. */
export type KeyResolver = (header: JwtHeader) => JwtKey | Promise<JwtKey>;

export type JwksOptions = {
  /** Cache lifetime in ms; default 5 minutes. */
  readonly ttlMs?: number;
  /** Fetch implementation; default the global fetch. */
  readonly fetchFn?: typeof fetch;
  /** Timeout in ms for the whole fetch (headers and body); default 10 s.
   * `Number.POSITIVE_INFINITY` disables the timeout. */
  readonly timeoutMs?: number;
  /** Caller abort signal composed with the per-fetch timeout; aborting it
   * fails the fetch with a `JwtError`. */
  readonly signal?: AbortSignal;
  /** Maximum JWKS response body bytes; default 1 MiB. The declared
   * `content-length` is checked early and the decoded body is counted as
   * it streams; `Number.POSITIVE_INFINITY` lifts the limit. */
  readonly maxBytes?: number;
  /**
   * Document cache. The default is an in-process LRU bounded at 50 URLs;
   * injecting a store bypasses the default cache entirely. Entries keep
   * the `{ exp, keys }` shape, so TTL refresh applies to any store.
   */
  readonly store?: JwksStore;
  /** Clock override (tests, deterministic replays); default `Date.now`.
   * Milliseconds epoch — drives document expiry and the forced-refetch
   * cooldown. */
  readonly now?: () => number;
};

/** One cached JWKS document: `exp` is the ms-epoch refresh deadline. */
export type JwksEntry = {
  readonly exp: number;
  readonly keys: readonly (JsonWebKey & { readonly kid?: string })[];
};

/**
 * JWKS document cache keyed by endpoint URL — see {@link JwksOptions.store}.
 * The injected store owns its own bounds and lifetime policy; TTL refresh
 * still happens on read.
 */
export type JwksStore = {
  get(url: string): JwksEntry | undefined;
  set(url: string, entry: JwksEntry): void;
};

/** Default JWKS-store bound: past this many distinct endpoints the least
 * recently used document is dropped (refetched on demand), so a multi-
 * tenant issuer allowlist cannot grow the cache without bound. */
const JWKS_CACHE_LIMIT = 50;

const defaultJwksStore: JwksStore = lruStore(JWKS_CACHE_LIMIT);

/** Upper bound on the forced-refetch cooldown: the window between two
 * refetches triggered by an unknown `kid`. A shorter `ttlMs` wins, since
 * the document then refreshes on its own sooner. */
const JWKS_FORCED_REFETCH_COOLDOWN_MS = 30_000;

/** Default whole-fetch timeout for JWKS documents: a stalled IdP cannot
 * pin verification requests indefinitely. */
const DEFAULT_JWKS_TIMEOUT_MS = 10_000;
/** Default JWKS response-body bound: key sets are tiny; 1 MiB leaves
 * generous room for multi-key rotations without letting an endpoint
 * stream an unbounded document into memory. */
const DEFAULT_JWKS_MAX_BYTES = 1024 * 1024;

/** Cancels a response body without letting a platform cancel rejection
 * escape as an unhandled rejection. */
function discardBody(res: Response): void {
  void res.body?.cancel().catch(() => undefined);
}

/** Races a promise against a signal so timeouts and caller aborts settle
 * even when an injected fetch/stream ignores the signal it was handed. */
function raceSignal<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined
): Promise<T> {
  if (signal === undefined) return promise;
  if (signal.aborted) {
    void promise.catch(() => undefined);
    return Promise.reject(
      signal.reason ?? new DOMException('Aborted', 'AbortError')
    );
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      }
    );
  });
}

/** Maps every fetch/read failure onto the JwtError contract: timeout,
 * caller abort, oversized/non-JSON responses and network errors are all
 * JwtErrors, with already-classified failures passed through. */
function jwksFetchError(
  error: unknown,
  timeoutSignal: AbortSignal | undefined,
  timeoutMs: number,
  externalSignal: AbortSignal | undefined
): Error {
  if (isJwtError(error)) return error as Error;
  if (externalSignal?.aborted) return jwtError('jwks fetch aborted');
  if (timeoutSignal?.aborted) {
    return jwtError(`jwks fetch timed out after ${timeoutMs} ms`);
  }
  const detail =
    error instanceof Error && error.message !== ''
      ? error.message
      : String(error);
  return jwtError(`jwks fetch failed: ${detail}`);
}

/** Reads a JWKS response body under both the byte budget and the
 * fetch signal: `content-length` is rejected before reading, and streamed
 * chunks are counted as they arrive so an unannounced oversized body is
 * cancelled mid-flight. */
async function readJwksBody(
  res: Response,
  maxBytes: number,
  signal: AbortSignal | undefined
): Promise<unknown> {
  const contentLength = res.headers.get('content-length');
  if (maxBytes !== Number.POSITIVE_INFINITY && contentLength !== null) {
    const declared = Number(contentLength);
    if (Number.isFinite(declared) && declared > maxBytes) {
      discardBody(res);
      throw jwtError(`jwks response too large: exceeds maxBytes (${maxBytes})`);
    }
  }
  const body = res.body;
  if (body === null) {
    throw jwtError('malformed jwks: response is not JSON');
  }
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await raceSignal(reader.read(), signal);
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        throw jwtError(`jwks response too large: exceeds maxBytes (${maxBytes})`);
      }
      chunks.push(value);
    }
  } catch (error) {
    // Oversized, aborted and failed reads all release the response body.
    void reader.cancel().catch(() => undefined);
    throw error;
  }
  const text = decoder.decode(concatBytes(chunks, size));
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw jwtError('malformed jwks: response is not JSON');
  }
}

/**
 * Builds a {@link KeyResolver} over a JWKS endpoint: fetches the key set,
 * caches it for `ttlMs`, and picks by `kid` (first key when the token
 * carries none). A `kid` miss against an unexpired cached document may
 * force one refetch, so a key published after the cached document was
 * fetched becomes visible mid-TTL (rotation races) — at most one refetch
 * per cooldown (`min(ttlMs, 30s)`), so an arbitrary `kid` cannot turn every
 * request into an outbound fetch. A forced refetch that does not bring the
 * `kid` leaves the cached document and its refresh deadline untouched.
 * Documents are cached per URL module-wide in an LRU bounded at 50
 * endpoints, so many app instances in one process share the rotation;
 * inject a `store` to share documents across processes (their entries are
 * plain JSON), not imported keys.
 */
export function createJwksResolver(
  url: string,
  options: JwksOptions = {}
): KeyResolver {
  const ttl = options.ttlMs ?? 300_000;
  const cooldown = Math.max(0, Math.min(ttl, JWKS_FORCED_REFETCH_COOLDOWN_MS));
  const timeoutMs = options.timeoutMs ?? DEFAULT_JWKS_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? DEFAULT_JWKS_MAX_BYTES;
  if (
    timeoutMs !== Number.POSITIVE_INFINITY &&
    (!Number.isFinite(timeoutMs) || timeoutMs < 0)
  ) {
    throw new Error(
      `Invalid jwt timeoutMs ${String(timeoutMs)}: must be a non-negative number or Infinity`
    );
  }
  if (
    maxBytes !== Number.POSITIVE_INFINITY &&
    (!Number.isSafeInteger(maxBytes) || maxBytes < 0)
  ) {
    throw new Error(
      `Invalid jwt maxBytes ${String(maxBytes)}: must be a non-negative integer or Infinity`
    );
  }
  const fetchFn = options.fetchFn ?? globalThis.fetch;
  const store = options.store ?? defaultJwksStore;
  const clock = options.now ?? Date.now;
  // `-Infinity`: the first unknown `kid` may always force one refetch.
  let lastForcedRefetch = Number.NEGATIVE_INFINITY;
  const fetchKeys = async (): Promise<JwksEntry> => {
    const fetchedAt = clock();
    const timeoutSignal =
      timeoutMs === Number.POSITIVE_INFINITY
        ? undefined
        : AbortSignal.timeout(timeoutMs);
    const signal =
      options.signal === undefined
        ? timeoutSignal
        : timeoutSignal === undefined
          ? options.signal
          : composeSignals(options.signal, timeoutSignal);
    try {
      if (signal?.aborted === true) {
        throw signal.reason ?? new DOMException('Aborted', 'AbortError');
      }
      const res = await raceSignal(
        fetchFn(url, signal === undefined ? undefined : { signal }),
        signal
      );
      if (!res.ok) {
        discardBody(res);
        throw jwtError(`jwks fetch failed: HTTP ${res.status}`);
      }
      const body = await readJwksBody(res, maxBytes, signal);
      if (
        typeof body !== 'object' ||
        body === null ||
        !Array.isArray((body as { keys?: unknown }).keys) ||
        (body as { keys: unknown[] }).keys.length === 0
      ) {
        throw jwtError('malformed jwks: missing keys');
      }
      return {
        exp: fetchedAt + ttl,
        keys: (body as { keys: JwkWithKid[] }).keys,
      };
    } catch (error) {
      throw jwksFetchError(error, timeoutSignal, timeoutMs, options.signal);
    }
  };
  const fetchDocument = async (): Promise<JwksEntry> => {
    const entry = await fetchKeys();
    store.set(url, entry);
    return entry;
  };
  const keyFor = (entry: JwksEntry, kid: string | undefined) => {
    const candidates =
      kid === undefined ? entry.keys : entry.keys.filter((key) => key.kid === kid);
    return candidates[0];
  };
  return async (header) => {
    const now = clock();
    let cached = store.get(url);
    let fetchedThisCall = false;
    if (cached === undefined || cached.exp <= now) {
      cached = await fetchDocument();
      fetchedThisCall = true;
    }
    let key = keyFor(cached, header.kid);
    if (key === undefined && header.kid !== undefined && !fetchedThisCall) {
      // Rotation race: a key published after the cached document was
      // fetched is invisible mid-TTL. One refetch is allowed per cooldown
      // (checked and claimed before the await so concurrent misses share
      // it); a refresh that does not bring the kid is discarded — the old
      // document keeps its refresh deadline, so unknown kids cannot pin the
      // TTL forward with fruitless fetches.
      if (now - lastForcedRefetch >= cooldown) {
        lastForcedRefetch = now;
        const refreshed = await fetchKeys();
        const refreshedKey = keyFor(refreshed, header.kid);
        if (refreshedKey !== undefined) {
          store.set(url, refreshed);
          key = refreshedKey;
        }
      }
    }
    if (key === undefined) {
      throw jwtError(
        header.kid === undefined
          ? 'no jwks key available'
          : `no jwks key for kid '${header.kid}'`
      );
    }
    return key;
  };
}

export type JwtAuthOptions = {
  /** HMAC secret — one of `secret`/`key`/`keyResolver`/`jwks` is required
   * unless `verify` is provided. */
  readonly secret?: string | Uint8Array;
  /** Static key material (CryptoKey/JWK for RS/PS/ES, secret for HS). */
  readonly key?: JwtKey;
  /** Per-token key resolution (key rotation, multi-issuer). */
  readonly keyResolver?: KeyResolver;
  /** JWKS endpoint — shorthand for {@link createJwksResolver}. */
  readonly jwks?: string | {
    readonly url: string;
    readonly ttlMs?: number;
    readonly fetchFn?: typeof fetch;
    readonly timeoutMs?: number;
    readonly signal?: AbortSignal;
    readonly maxBytes?: number;
    readonly store?: JwksStore;
    readonly now?: () => number;
  };
  /**
   * Key-import cache forwarded to `verifyJwt`. The default is an
   * in-process LRU bounded at 100 entries; injecting a store bypasses
   * the default cache entirely. Keys are SHA-256 digests of the key
   * material (never the raw secret).
   */
  readonly keyStore?: JwtKeyStore;
  /** Algorithms the gate accepts; default every supported one. */
  readonly algorithms?: readonly JwtAlgorithm[];
  /** Required audience(s) — the token's `aud` must intersect; forwarded
   * to `verifyJwt`. */
  readonly audience?: string | readonly string[];
  /** Required issuer(s) — forwarded to `verifyJwt`. */
  readonly issuer?: string | readonly string[];
  /** Clock skew tolerance in seconds; default 0. */
  readonly clockTolerance?: number;
  /** Reject tokens with no numeric `exp` claim; default false. */
  readonly requireExpiry?: boolean;
  /** Header carrying the token; default `authorization`. */
  readonly header?: string;
  /** Scheme prefix naming the token in the header value; default
   * `'Bearer '`. The scheme matches case-insensitively and any run of
   * whitespace separates it from the token — the same extraction
   * `bearerAuth` uses. An empty prefix means the whole header is the
   * token. */
  readonly prefix?: string;
  /** Cookie name to fall back to when the header is absent. */
  readonly cookie?: string;
  /** Realm advertised in the 401 challenge; default `'s200'`. */
  readonly realm?: string;
  /** Clock override (tests, deterministic replays); default `Date.now`.
   * Forwarded to `verifyJwt` and the JWKS resolver. */
  readonly now?: () => number;
  /** Custom verification (another library, exotic tokens) — the returned
   * value lands on `ctx.state.jwt`. */
  readonly verify?: (token: string) => unknown | Promise<unknown>;
};

/** Splits-tolerant header parse — the single implementation `verifyJwt`
 * and the resolver path (`parseHeaderOf`) share: a token without three
 * non-empty segments throws `malformed token`, a header segment that
 * fails base64url decoding or JSON parsing, or decodes to anything other
 * than a JSON object, `malformed token header`, in that order. `alg`/`kid`
 * stay exactly as the token carried them — verifyJwt's
 * unsupported-algorithm message quotes the raw value. */
function headerFromParts(
  parts: readonly string[]
): { alg?: unknown; kid?: unknown } {
  if (parts.length !== 3 || parts.some((part) => part === '')) {
    throw jwtError('malformed token');
  }
  try {
    const parsed: unknown = JSON.parse(
      decoder.decode(b64urlDecode(parts[0] ?? ''))
    );
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error('header is not an object');
    }
    return parsed as { alg?: unknown; kid?: unknown };
  } catch {
    throw jwtError('malformed token header');
  }
}

function parseHeaderOf(token: string): JwtHeader {
  const { alg, kid } = headerFromParts(token.split('.'));
  return {
    alg: typeof alg === 'string' ? alg : '',
    kid: typeof kid === 'string' ? kid : undefined,
  };
}

/**
 * The JWT gate middleware: extracts the token (header `Authorization:
 * Bearer …`, or a cookie), verifies it, and stores the payload on
 * `ctx.state.jwt` — augment your `State` interface with the payload shape
 * to read it typed. Missing/invalid tokens answer `401` and the chain
 * below never runs.
 */
export function jwtAuth(options: JwtAuthOptions): Middleware<State> {
  const configured =
    options.secret !== undefined ||
    options.key !== undefined ||
    options.keyResolver !== undefined ||
    options.jwks !== undefined ||
    options.verify !== undefined;
  if (!configured) {
    throw new Error(
      'jwtAuth: provide a secret, key, keyResolver, jwks, or a custom verify function'
    );
  }
  const headerName = options.header ?? 'authorization';
  // The prefix names the scheme; its trailing separator is lenient —
  // `extractBearer` (shared with bearerAuth) takes any whitespace run,
  // either casing. An empty prefix means the whole header is the token.
  const scheme = (options.prefix ?? 'Bearer ').trimEnd();
  // RFC 9110 §11.6.1: a 401 carries a challenge naming how to
  // authenticate. Raw-header and cookie transports configure no scheme,
  // so their challenge falls back to the Bearer family the token lives
  // in — the same shape `bearerAuth` answers with.
  const schemeName = scheme === '' ? 'Bearer' : scheme;
  const challenge = `${schemeName} realm="${options.realm ?? 's200'}"`;
  const cookieName = options.cookie;
  const verify = options.verify;
  const staticKey: JwtKey | undefined = options.key ?? options.secret;
  const verifyOptions: JwtVerifyOptions = {
    algorithms: options.algorithms,
    audience: options.audience,
    issuer: options.issuer,
    clockTolerance: options.clockTolerance,
    requireExpiry: options.requireExpiry,
    keyStore: options.keyStore,
    now: options.now,
  };
  const resolver: KeyResolver | undefined =
    options.keyResolver ??
    (options.jwks !== undefined
      ? createJwksResolver(
          typeof options.jwks === 'string' ? options.jwks : options.jwks.url,
          typeof options.jwks === 'string'
            ? { now: options.now }
            : {
                ttlMs: options.jwks.ttlMs,
                fetchFn: options.jwks.fetchFn,
                timeoutMs: options.jwks.timeoutMs,
                signal: options.jwks.signal,
                maxBytes: options.jwks.maxBytes,
                store: options.jwks.store,
                now: options.jwks.now ?? options.now,
              }
        )
      : undefined);
  return async (ctx: Ctx, next) => {
    let token: string | undefined;
    const headerValue = ctx.req.headers.get(headerName);
    if (headerValue !== null) {
      token =
        scheme === ''
          ? (headerValue === '' ? undefined : headerValue)
          : extractBearer(headerValue, scheme);
    }
    if (token === undefined && cookieName !== undefined) {
      token = getCookie(ctx, cookieName);
    }
    if (token === undefined || token === '') {
      unauthorized(challenge);
    }
    try {
      ctx.state.jwt =
        verify !== undefined
          ? await verify(token)
          : await verifyJwt(
              token,
              resolver !== undefined
                ? await resolver(parseHeaderOf(token))
                : (staticKey as JwtKey),
              verifyOptions
            );
    } catch (error) {
      if (isJwtError(error)) {
        // RFC 6750 §3.1: an invalid token's challenge names the error,
        // so clients can tell "bad credentials" from "none sent".
        unauthorized(`${challenge}, error="invalid_token"`);
      }
      throw error;
    }
    await next();
  };
}
