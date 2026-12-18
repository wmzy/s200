/**
 * Node adapter for `s200/websocket`: a zero-dependency RFC 6455 server.
 * `createUpgradeHandler(app)` returns the callback for the http server's
 * `'upgrade'` event — wire it through `s200/node`'s `serve` option:
 *
 * ```ts
 * import { serve } from 's200/node';
 * import { upgradeWebSocket } from 's200/websocket';
 * import { createUpgradeHandler } from 's200/websocket/node';
 *
 * const app = createApp();
 * upgradeWebSocket(app, '/chat', (socket, ctx) => { … });
 * const server = await serve(app, { port: 3000, upgrade: createUpgradeHandler(app) });
 * ```
 *
 * Scope: handshake, text/binary messages with fragmentation, ping/pong,
 * close handshake, and a payload budget — plus the route options:
 * subprotocol negotiation (`protocols`, server preference order — the
 * first declared protocol the client also offered wins, echoed back as
 * `Sec-WebSocket-Protocol`) and permessage-deflate
 * (`perMessageDeflate: true`, RFC 7692 — accepted only as
 * no-context-takeover in both directions: stateless per-message
 * deflate/inflate, `server_max_window_bits` echoed only when the client
 * offered it, decompression bounded by `maxPayload`). Bring `ws` and wire
 * the raw `'upgrade'` event yourself only for what stays out of scope —
 * connection limits, clustering, other extensions.
 *
 * @module
 */

import type { App } from './app';
import type { Ctx } from './types';

import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';

import { STATUS_CODES } from 'node:http';
import { createHash } from 'node:crypto';
import { deflateRawSync, inflateRawSync } from 'node:zlib';

import { setCachedUrl } from './light';
import { rawHeaderPairs, splitList, splitTokens } from './raw-headers';
import { safeAuthority } from './safe-host';

import {
  createWsSession,
  createWsSocket,
  matchWebSocket,
  negotiateProtocol,
  reportHandlerError,
  resolveUpgrade,
  runWsHandler,
  type WebSocketHandler,
  type WsData,
} from './websocket';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

// Fatal: a text frame that is not valid UTF-8 must fail the connection
// (close 1007), not mojibake through a lossy decode. Non-streaming decode
// calls are stateless, so one decoder serves every message.
const TEXT_DECODER = new TextDecoder('utf-8', { fatal: true });
const TEXT_ENCODER = new TextEncoder();

export type NodeUpgradeOptions = {
  /** Maximum accumulated message size in bytes; default 4 MiB. A frame
   * whose declared length exceeds the budget — alone, or atop a
   * fragmented message in progress — fails at header-parse time with
   * 1009, before its payload is buffered. */
  readonly maxPayload?: number;
};

/** The callback signature of node's http `'upgrade'` event. */
export type NodeUpgradeHandler = (
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer
) => void;

/**
 * Builds the `'upgrade'` callback for `s200/node`'s `serve` option:
 * matches the request path against the app's WebSocket routes, runs the
 * app + route middleware chain, and on approval answers the RFC 6455
 * handshake and runs the matched handler per connection. A middleware
 * that answers (writes or returns a `Response`, or throws — mapped like
 * HTTP) rejects the upgrade: its response is written to the socket as
 * plain HTTP instead of `101`. Unknown paths destroy the socket; invalid
 * handshakes get a 400.
 */
export function createUpgradeHandler(
  app: App,
  options: NodeUpgradeOptions = {}
): NodeUpgradeHandler {
  const maxPayload = options.maxPayload ?? 4 * 1024 * 1024;
  return (req, socket, head) => {
    acceptUpgrade(app, req, socket, head, maxPayload);
  };
}

function acceptUpgrade(
  app: App,
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  maxPayload: number
): void {
  // Node emits an unhandled 'error' on a listener-less socket as an
  // uncaught exception — process death. An upgraded socket can fail at
  // ANY point (the 400 write, the middleware phase, draining a rejection
  // response), and `once('error')` only covers the first failure, so the
  // guard stays attached for the whole socket lifetime. It records
  // transport death for the pre-handshake phase; `runConnection` layers
  // its own handler and close/dispatch logic on top afterwards.
  let dead = false;
  const onDead = (): void => {
    dead = true;
  };
  socket.on('error', onDead);
  socket.once('close', onDead);

  // The raw Host header must not reach the URL parser unvalidated: a
  // crafted Host ('a b', '[') makes `new URL` throw inside the 'upgrade'
  // event — an uncaught exception that kills the process. Same gate as
  // `s200/node`'s request URLs (safe-host.ts): unsafe falls back to
  // localhost, and the upgrade proceeds on the real path.
  const host = safeAuthority(req.headers.host);
  // Upgrade happens before a Request exists; TLS sockets expose `encrypted`
  // (HTTP/2 has no upgrade event, so HTTP/1.1-over-TLS is the only TLS
  // path here).
  const encrypted =
    (req.socket as { readonly encrypted?: boolean } | undefined)?.encrypted === true;
  const url = new URL(req.url ?? '/', `${encrypted ? 'https' : 'http'}://${host}`);
  const matched = matchWebSocket(app, url.pathname);
  if (matched === undefined) {
    socket.destroy();
    return;
  }

  const upgrade = req.headers.upgrade;
  const connection = req.headers.connection;
  const version = req.headers['sec-websocket-version'];
  const key = req.headers['sec-websocket-key'];
  const tokens =
    typeof connection === 'string' ? splitTokens(connection) : [];
  if (
    typeof upgrade !== 'string' ||
    upgrade.toLowerCase() !== 'websocket' ||
    !tokens.includes('upgrade') ||
    version !== '13' ||
    typeof key !== 'string' ||
    key === ''
  ) {
    socket.end(
      'HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'
    );
    return;
  }

  const accept = createHash('sha1').update(key + WS_GUID).digest('base64');

  // Subprotocol negotiation: server preference order — the first protocol
  // the route declares that the client also offered wins. The header's
  // node type is string | string[] | undefined; only a plain string is an
  // offer (a non-string counts as none, as before the shared helper).
  const offered = req.headers['sec-websocket-protocol'];
  const protocol = negotiateProtocol(
    typeof offered === 'string' ? offered : null,
    matched.route.protocols
  );

  // permessage-deflate (RFC 7692): accept only as no-context-takeover in
  // both directions — stateless per-message compression, no shared window
  // state to maintain. server_max_window_bits is echoed only when the
  // client offered it (§7.1.2.2: a server must not include it otherwise).
  let deflate = false;
  let extensionHeader = '';
  if (matched.route.perMessageDeflate === true) {
    const extHeader = req.headers['sec-websocket-extensions'];
    const offer =
      typeof extHeader === 'string' ? extHeader.toLowerCase() : '';
    if (splitList(offer).some((ext) => ext.startsWith('permessage-deflate'))) {
      deflate = true;
      const windowBits = offer.includes('server_max_window_bits')
        ? '; server_max_window_bits=15'
        : '';
      extensionHeader = `Sec-WebSocket-Extensions: permessage-deflate; server_no_context_takeover; client_no_context_takeover${windowBits}\r\n`;
    }
  }

  // Request-shaped context source: params/query/url as an HTTP handler
  // would see them. rawHeaders keeps duplicate headers instead of node's
  // merged view (raw-headers.ts's shared mapping). The pseudo-header drop
  // inside it is a no-op on this path — HTTP/1.1 upgrades carry no
  // ':'-prefixed names — but keeps the adapters building headers through
  // the same helper.
  const headers = new Headers(rawHeaderPairs(req.rawHeaders));
  const request = new Request(url, { method: req.method ?? 'GET', headers });
  // The URL was parsed for routing above — cache it on the request the
  // same way `s200/node`'s toRequest does, so ctx.url reads never
  // re-parse (the cachedUrl optimization covers upgrades too).
  setCachedUrl(request, url);

  // The middleware chain (app's own, then the route's) decides BEFORE the
  // 101 goes out — any rejection Response is answered as plain HTTP on
  // this socket instead. While the chain runs, the socket may die: watch
  // it, never write to a dead socket.
  void resolveUpgrade(app, matched.route, request, url, matched.params).then(
    async (decision): Promise<void> => {
      // Hands the socket back from the close guard; a dead socket is
      // destroyed and reported as unreleasable. The 'error' guard stays:
      // dropping it here would leave the rejection write (and the gap
      // before runConnection's own listener) unprotected.
      const release = (): boolean => {
        socket.removeListener('close', onDead);
        if (dead) {
          socket.destroy();
          return false;
        }
        return true;
      };
      if (!decision.ok) {
        // Buffer the rejection body while the close guard still owns the
        // socket — after release, a transport error only flips `dead`.
        const rejection = await responseBytes(decision.response);
        if (!release()) return;
        socket.end(rejection);
        return;
      }
      if (!release()) return;
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n' +
          `Sec-WebSocket-Accept: ${accept}\r\n` +
          (protocol === undefined ? '' : `Sec-WebSocket-Protocol: ${protocol}\r\n`) +
          extensionHeader +
          '\r\n'
      );
      runConnection(
        socket,
        head,
        maxPayload,
        deflate,
        protocol,
        matched.route.handler,
        decision.ctx
      );
    }
  );
}

/** Serializes a rejection Response as raw HTTP/1.1 bytes to answer the
 * upgrade request with: status line (node's reason phrase when the
 * Response carries none), its headers, a content-length recomputed from
 * the buffered body, and `Connection: close` — the socket ends with it. */
async function responseBytes(res: Response): Promise<Buffer> {
  const body = Buffer.from(await res.arrayBuffer());
  const reason =
    res.statusText !== ''
      ? res.statusText
      : (STATUS_CODES[res.status] ?? 'Unknown');
  const lines = [`HTTP/1.1 ${String(res.status)} ${reason}`];
  for (const [name, value] of res.headers) {
    if (name === 'content-length' || name === 'connection' || name === 'transfer-encoding') {
      continue; // recomputed below; close semantics and body framing are decided here
    }
    lines.push(`${name}: ${value}`);
  }
  lines.push(`Content-Length: ${String(body.byteLength)}`, 'Connection: close');
  return Buffer.concat([
    Buffer.from(`${lines.join('\r\n')}\r\n\r\n`, 'latin1'),
    body,
  ]);
}

/** One server-side frame: FIN+RSV+opcode byte, length, payload. */
function frameHeader(opcode: number, length: number, rsv1 = false): Buffer {
  const b0 = 0x80 | (rsv1 ? 0x40 : 0) | opcode;
  if (length < 126) {
    return Buffer.from([b0, length]);
  }
  if (length < 65536) {
    const header = Buffer.alloc(4);
    header[0] = b0;
    header[1] = 126;
    header.writeUInt16BE(length, 2);
    return header;
  }
  const header = Buffer.alloc(10);
  header[0] = b0;
  header[1] = 127;
  header.writeBigUInt64BE(BigInt(length), 2);
  return header;
}

/** Close-frame reason payload: control frames carry at most 125 bytes,
 * and the first two are the code — so a reason is capped at 123 bytes,
 * cut at a UTF-8 code-point boundary (never mid-sequence). */
function encodeCloseReason(reason: string): Uint8Array {
  const bytes = TEXT_ENCODER.encode(reason);
  if (bytes.byteLength <= 123) return bytes;
  let end = 123;
  while (end > 0 && (bytes[end] ?? 0) >>> 6 === 0b10) end -= 1;
  return bytes.subarray(0, end);
}

/** A close frame's payload: the 2-byte code then the reason bytes. */
function closePayload(code: number, reasonBytes: Uint8Array): Buffer {
  const payload = Buffer.alloc(2 + reasonBytes.byteLength);
  payload.writeUInt16BE(code, 0);
  payload.set(reasonBytes, 2);
  return payload;
}

function runConnection(
  socket: Duplex,
  head: Buffer,
  maxPayload: number,
  deflate: boolean,
  protocol: string | undefined,
  handler: WebSocketHandler,
  ctx: Ctx
): void {
  const session = createWsSession();

  let pending = head;
  let finished = false;
  let closeSent = false;
  let closeCode = 1005; // "no status received" until one is negotiated
  let closeReason = '';
  let fragOpcode = 0; // 0 = no fragmented message in progress
  let fragChunks: Buffer[] = [];
  let fragSize = 0;
  let msgRsv1 = false; // first frame of the in-progress message had RSV1

  const writeFrame = (opcode: number, payload: Uint8Array, rsv1 = false): void => {
    if (finished) return;
    // Buffer.concat takes Uint8Array views as-is — wrapping payload in
    // Buffer.from would copy every outbound frame (pong, data, close).
    socket.write(Buffer.concat([frameHeader(opcode, payload.byteLength, rsv1), payload]));
  };

  /** Compressed send per RFC 7692 + no-context-takeover: each message is
   * deflated statelessly; a payload that does not shrink is sent raw
   * (RSV1 unset — the peer inflates only what is flagged). */
  const sendMessage = (opcode: number, payload: Uint8Array): void => {
    if (deflate && payload.byteLength > 0) {
      const compressed = deflateRawSync(payload);
      if (compressed.byteLength < payload.byteLength) {
        writeFrame(opcode, compressed, true);
        return;
      }
    }
    writeFrame(opcode, payload);
  };

  const sendClose = (code: number, reason: string): void => {
    if (closeSent || finished) return;
    closeSent = true;
    closeCode = code;
    closeReason = reason;
    const payload = closePayload(code, encodeCloseReason(reason));
    // writeFrame's `finished` guard is a no-op here (checked above), but
    // going through it keeps every outbound close one serialization rule
    // with data/pong frames.
    writeFrame(0x8, payload);
    socket.end(); // flush, then close our side once the peer answers
  };

  const failProtocol = (): void => sendClose(1002, 'protocol error');
  const failTooBig = (): void => sendClose(1009, 'message too big');
  const failUtf8 = (): void => sendClose(1007, 'invalid utf-8');

  const dispatchClose = (): void => {
    finished = true;
    for (const cb of session.onClose) cb(closeCode, closeReason);
    session.onClose.length = 0;
    session.onMessage.length = 0;
    session.onError.length = 0;
  };

  const deliver = (opcode: number, payload: Buffer, inflate: boolean): void => {
    if (inflate) {
      // Stateless inflate (client_no_context_takeover was negotiated):
      // bound the decompressed size so a compressed bomb cannot balloon
      // past maxPayload — Node reports the overflow as ERR_BUFFER_TOO_LARGE.
      try {
        payload = inflateRawSync(payload, { maxOutputLength: maxPayload + 1 });
      } catch (error) {
        if (
          error instanceof Error &&
          (error as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE'
        ) {
          failTooBig();
        } else {
          failProtocol();
        }
        return;
      }
    }
    let data: WsData;
    if (opcode === 0x1) {
      try {
        data = TEXT_DECODER.decode(payload);
      } catch {
        failUtf8();
        return;
      }
    } else {
      // Copy out of the shared parse buffer: payload must not pin it.
      data = payload.buffer.slice(
        payload.byteOffset,
        payload.byteOffset + payload.byteLength
      ) as ArrayBuffer;
    }
    for (const cb of session.onMessage) {
      try {
        cb(data);
      } catch (error) {
        reportHandlerError(error, session, sendClose);
        return;
      }
    }
  };

  const parseFrames = (): void => {
    for (;;) {
      // After the close exchange, further frames are ignored (§5.5.1).
      if (finished || closeSent) return;
      if (pending.length < 2) return;
      const b0 = pending[0] ?? 0;
      const b1 = pending[1] ?? 0;
      const fin = (b0 & 0x80) !== 0;
      const rsv1 = (b0 & 0x40) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (pending.length < 4) return;
        len = pending.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (pending.length < 10) return;
        const big = pending.readBigUInt64BE(2);
        // §5.2: 64-bit lengths are unsigned and readBigUInt64BE reads them
        // that way, so no sign bit exists to test. The real gate is the
        // safe-number cap: lengths above MAX_SAFE_INTEGER (the §5.2
        // MSB-set case included — it reads as ≥ 2^63) cannot be tracked
        // as one JS number and could never arrive as a single frame, so
        // waiting for them would stall the parser. Reject at header-parse
        // time.
        if (big > BigInt(Number.MAX_SAFE_INTEGER)) {
          failProtocol();
          return;
        }
        len = Number(big);
        offset = 10;
      }
      // RFC 6455 §5.5: control frames are single-frame and ≤125 bytes.
      if (opcode >= 0x8 && (!fin || len > 125)) {
        failProtocol();
        return;
      }
      // §5.2: RSV2/RSV3 are extensions we never negotiate; RSV1 means
      // permessage-deflate — legal only when negotiated, on the FIRST frame
      // of a data message, never on control frames or continuations.
      if ((b0 & 0x30) !== 0) {
        failProtocol();
        return;
      }
      if (rsv1 && (!deflate || opcode >= 0x8 || opcode === 0x0)) {
        failProtocol();
        return;
      }
      // §5.1: every client frame MUST be masked.
      if (!masked) {
        failProtocol();
        return;
      }
      // DoS guard at header-parse time: reject BEFORE waiting for the
      // payload — a data frame whose declared length alone exceeds
      // maxPayload, or a continuation that would push an in-progress
      // fragmented message past it, fails with 1009 immediately, without
      // buffering a payload the memory cannot afford. Control frames are
      // already capped at 125 bytes above; data frames in an invalid
      // fragmentation state keep their 1002 path in the switch below.
      const oversizeHeader =
        opcode === 0x0
          ? fragOpcode !== 0 && fragSize + len > maxPayload
          : opcode < 0x8 && fragOpcode === 0 && len > maxPayload;
      if (oversizeHeader) {
        failTooBig();
        return;
      }
      const mask = pending.subarray(offset, offset + 4);
      offset += 4;
      if (pending.length < offset + len) return; // incomplete — wait for more
      let payload = pending.subarray(offset, offset + len);
      if (len > 0) {
        // Copy while unmasking: payload shares `pending`, which must stay
        // intact for the next frame (and never leak into handler hands).
        const unmasked = Buffer.allocUnsafe(len);
        for (let i = 0; i < len; i += 1) {
          unmasked[i] = (payload[i] ?? 0) ^ (mask[i % 4] ?? 0);
        }
        payload = unmasked;
      }
      pending = pending.subarray(offset + len);

      // oversize is rejected at header-parse time above
      switch (opcode) {
        case 0x0: {
          // Continuation: only legal mid-fragmentation, and never with
          // RSV1 (it flags only a message's first frame).
          if (fragOpcode === 0) {
            failProtocol();
            return;
          }
          fragSize += len;
          fragChunks.push(payload);
          if (fin) {
            const message = Buffer.concat(fragChunks, fragSize);
            fragChunks = [];
            fragSize = 0;
            const op = fragOpcode;
            fragOpcode = 0;
            const inflate = msgRsv1;
            msgRsv1 = false;
            deliver(op, message, inflate);
          }
          break;
        }
        case 0x1:
        case 0x2: {
          if (fragOpcode !== 0) {
            failProtocol();
            return;
          }
          if (!fin) {
            fragOpcode = opcode;
            fragChunks = [payload];
            fragSize = len;
            msgRsv1 = rsv1;
          } else {
            deliver(opcode, payload, rsv1);
          }
          break;
        }
        case 0x8: {
          // Close: echo the code/reason (or an empty frame for a bare one),
          // then let the TCP close finish the exchange.
          const code = len >= 2 ? payload.readUInt16BE(0) : 1005;
          let reason = '';
          if (len > 2) {
            try {
              reason = TEXT_DECODER.decode(payload.subarray(2));
            } catch {
              /* a bad reason is not a protocol failure */
            }
          }
          if (closeSent) {
            closeCode = code === 1005 ? closeCode : code;
          } else {
            closeCode = code === 1005 ? 1000 : code;
            closeReason = reason;
            closeSent = true;
            if (code === 1005) {
              writeFrame(0x8, new Uint8Array(0));
            } else {
              const echo = closePayload(code, TEXT_ENCODER.encode(reason));
              writeFrame(0x8, echo);
            }
          }
          socket.end();
          return;
        }
        case 0x9:
          // Ping → pong with the same payload (§5.5.3).
          writeFrame(0xa, payload);
          break;
        case 0xa:
          // Pong: surface to the heartbeat watchers.
          for (const cb of session.onPong) cb();
          break;
        default:
          failProtocol();
          return;
      }
    }
  };

  socket.on('data', (chunk: Buffer) => {
    pending =
      pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);
    parseFrames();
  });
  socket.on('error', (error) => {
    if (finished) return;
    for (const cb of session.onError) cb(error);
    // An errored socket is done; destroy so the 'close' path runs.
    socket.destroy();
  });
  socket.on('end', () => {
    // Upgraded sockets are allowHalfOpen: a client FIN alone (no close
    // frame) would leave this side open forever — report 1006 and finish.
    if (closeSent || finished) return;
    closeCode = 1006;
    dispatchClose();
    socket.destroy();
  });
  socket.on('close', () => {
    if (!closeSent) {
      // Transport dropped without a close frame: report 1006.
      closeCode = 1006;
    }
    dispatchClose();
  });

  // The transport closures are the only socket-API part native to node:
  // RFC 6455 framing for send/ping, writableLength for backpressure, and
  // the guarded sendClose; everything else is the shared factory's.
  const socketApi = createWsSocket(session, protocol, {
    send(data) {
      if (typeof data === 'string') {
        sendMessage(0x1, TEXT_ENCODER.encode(data));
      } else {
        sendMessage(0x2, data instanceof Uint8Array ? data : new Uint8Array(data));
      }
    },
    close: sendClose,
    ping(payload) {
      const bytes =
        payload === undefined
          ? new Uint8Array(0)
          : typeof payload === 'string'
            ? TEXT_ENCODER.encode(payload)
            : payload;
      writeFrame(0x9, bytes);
    },
    bufferedAmount: () => socket.writableLength,
  });

  runWsHandler(handler, socketApi, ctx, session, sendClose);
}
