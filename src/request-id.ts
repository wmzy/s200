/**
 * Request-id middleware: canonical request correlation id per request.
 * Incoming ids are honored (proxies stamp their own); missing ones are
 * generated. The id is exposed on `ctx.state.requestId` and stamped onto
 * the response — error responses included, since the error boundary
 * materializes them inside the chain.
 *
 * @module
 */

import type { Ctx, Middleware, Next } from './types';

import { setHeader } from './respond';

export type RequestIdOptions = {
  /** Request/response header name; default `x-request-id`. */
  readonly header?: string;
  /** Id generator; default `crypto.randomUUID()`. */
  readonly generator?: () => string;
};

export function requestId(options: RequestIdOptions = {}): Middleware {
  const header = options.header ?? 'x-request-id';
  const generator = options.generator ?? (() => crypto.randomUUID());
  return (ctx: Ctx, next: Next): Promise<void> => {
    let id = ctx.req.headers.get(header);
    if (id === null || id.trim() === '') {
      id = generator();
    }
    ctx.state.requestId = id;
    // The id rides `ctx.state` and the response only: inbound Request
    // headers are immutable on edge runtimes (Cloudflare Workers), and
    // mutating a caller-supplied Request would leak the id into the
    // caller's object. Handlers and inner middleware read the state slot.
    return next().then(() => {
      setHeader(ctx, header, id);
    });
  };
}
