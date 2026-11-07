/**
 * Content negotiation: `accepts(ctx)` exposes RFC 9110-style matching for
 * `Accept`, `Accept-Encoding`, and `Accept-Language` — q-values,
 * wildcards, prefix ranges, and the §12.4.2 precedence rule (a more
 * specific range overrides a wildcard, including a specific q=0 ban).
 *
 * @module
 */

import type { Ctx } from './types';

import { splitList, splitParams, unquoteParam } from './raw-headers';

/**
 * One parsed Accept-family entry: the lowercased value, its quality, and
 * its other parameters. Exported only because {@link parseRanges}
 * mentions it in its signature (declaration emit); it is not battery
 * surface.
 *
 * @internal
 */
export type Range = {
  readonly value: string;
  readonly q: number;
  /**
   * The entry's non-q parameters (`;k=v`), lowercased-keyed; a quoted
   * value is unquoted with backslash escapes unfolded. Later occurrences
   * of a param name win. Version negotiation is the consumer: it reads
   * the `version` parameter off vendor media types. Empty when the entry
   * carries none.
   */
  readonly params: ReadonlyMap<string, string>;
};

// Read-only, never written: the placeholder `params` for ranges that
// carry none (the common case — plain Accept headers have no non-q
// parameters), so the shared empty Map costs one allocation for all of
// them instead of one per range.
const EMPTY_PARAMS: ReadonlyMap<string, string> = new Map();

/**
 * Parses an Accept-family header into `{ value, q, params }` ranges in
 * header order (order matters: at equal specificity, the earlier range
 * wins). q is clamped to [0, 1]; q=0 ranges stay — they ban candidates;
 * an unparseable q parameter is ignored (q stays 1). Parameter pieces
 * split quote-aware (`;` inside a quoted value, like `version="a;b"`, is
 * data — {@link splitParams}). Shared by every Accept-header consumer
 * (compress's pickEncoding rides it too), so the grammar is defined
 * exactly once.
 *
 * @internal
 */
export function parseRanges(header: string | null): Range[] {
  if (header === null) return [];
  const ranges: Range[] = [];
  for (const part of splitList(header)) {
    const pieces = splitParams(part);
    const value = (pieces[0] ?? '').trim().toLowerCase();
    if (value === '') continue;
    let q = 1;
    // Lazy: only ranges that actually carry a non-q parameter pay for a
    // Map — most headers never write here (pickEncoding rides this per
    // request with plain media ranges).
    let params: Map<string, string> | undefined;
    for (const param of pieces.slice(1)) {
      const kv = param.trim();
      if (kv.toLowerCase().startsWith('q=')) {
        // `q=` (empty) is as unparseable as `q=abc` — Number('') is 0,
        // which would silently turn the malformed param into a q=0 ban.
        const parsed = kv.length > 2 ? Number(kv.slice(2)) : Number.NaN;
        q = Number.isNaN(parsed) ? 1 : Math.min(1, Math.max(0, parsed));
        continue;
      }
      const eq = kv.indexOf('=');
      if (eq === -1) continue;
      (params ??= new Map<string, string>()).set(kv.slice(0, eq).trim().toLowerCase(), unquoteParam(kv.slice(eq + 1)));
    }
    ranges.push({ value, q, params: params ?? EMPTY_PARAMS });
  }
  return ranges;
}

/** Media-range match: exact, a type followed by slash-star (prefix
 * match), or the two wildcard forms (any-type/any-subtype and bare). */
function mediaMatches(range: string, candidate: string): boolean {
  if (range === '*' || range === '*/*') return true;
  if (range === candidate) return true;
  const slash = range.indexOf('/');
  return (
    slash >= 0 &&
    range.endsWith('/*') &&
    candidate.startsWith(range.slice(0, slash + 1))
  );
}

/** Media specificity: exact (2) > type-prefix (1) > wildcard (0). */
function mediaSpecificity(range: string): number {
  if (range === '*' || range === '*/*') return 0;
  return range.endsWith('/*') ? 1 : 2;
}

/** Language-range match (RFC 4647 basic filtering): exact or a prefix
 * with a `-` subtag boundary — `en` matches `en-US`, never `english`. */
function languageMatches(range: string, candidate: string): boolean {
  if (range === '*') return true;
  if (range === candidate) return true;
  return candidate.startsWith(`${range}-`);
}

/** Language specificity: exact (2) > subtag prefix (1) > `*` (0). */
function languageSpecificity(range: string): number {
  if (range === '*') return 0;
  return range.includes('-') ? 1 : 2;
}

/**
 * The negotiation core: for each provided candidate, the matching range
 * with the highest specificity decides its q (RFC 9110 §12.4.2 — a
 * specific `q=0` ban beats a permissive wildcard). The candidate with the
 * highest q wins; equal q keeps the server's own preference order.
 */
function pick(
  header: string | null,
  provided: readonly string[],
  matches: (range: string, candidate: string) => boolean,
  specificityOf: (range: string) => number
): string | undefined {
  const ranges = parseRanges(header);
  let best: { candidate: string; q: number } | undefined;
  for (const candidate of provided) {
    // One lowering per candidate, not per (candidate, range) pair — the
    // inner loop can run N×M times per request on the compress path.
    const lowered = candidate.toLowerCase();
    let decision: { q: number; spec: number } | undefined;
    for (const range of ranges) {
      if (!matches(range.value, lowered)) continue;
      const spec = specificityOf(range.value);
      if (decision === undefined || spec > decision.spec) {
        decision = { q: range.q, spec };
      }
    }
    if (decision === undefined || decision.q <= 0) continue;
    if (best === undefined || decision.q > best.q) {
      best = { candidate, q: decision.q };
    }
  }
  return best?.candidate;
}

/** Negotiation surface over one request's Accept-family headers. */
export type Accepts = {
  /** Best of `provided` media types; `undefined` when nothing matches. */
  type(provided: readonly string[]): string | undefined;
  /** Best of `provided` content codings per `Accept-Encoding`. */
  encoding(provided: readonly string[]): string | undefined;
  /** Best of `provided` language tags per `Accept-Language`. */
  language(provided: readonly string[]): string | undefined;
};

/**
 * Builds the negotiation helpers for a request. A missing Accept header
 * yields no match — callers pick the default themselves.
 */
export function accepts(ctx: Ctx): Accepts {
  return {
    type(provided) {
      return pick(
        ctx.req.headers.get('accept'),
        provided,
        mediaMatches,
        mediaSpecificity
      );
    },
    encoding(provided) {
      return pick(
        ctx.req.headers.get('accept-encoding'),
        provided,
        mediaMatches,
        mediaSpecificity
      );
    },
    language(provided) {
      return pick(
        ctx.req.headers.get('accept-language'),
        provided,
        languageMatches,
        languageSpecificity
      );
    },
  };
}
