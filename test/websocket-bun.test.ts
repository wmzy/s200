import type { BunUpgrader, BunWs } from '../src/websocket-bun';

import { describe, it } from 'vitest';

import { createApp, use } from '../src/app';
import { upgradeWebSocket } from '../src/websocket';
import { createBunWebSocketBridge } from '../src/websocket-bun';

/** Flushes the handler microtask (the bridge starts route handlers on
 * `Promise.resolve().then`, exactly like the cloudflare bridge). */
const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

type FakeWs = BunWs & { data?: unknown };

/** A fake Bun socket that records what crossed it. */
type RecordingWs = FakeWs & {
  readonly sent: (string | Uint8Array)[];
  readonly closes: [number, string][];
};

/** A structural stand-in for Bun's per-connection socket: every member
 * the bridge touches records what crossed it, and `data` carries the
 * upgrade record from the upgrader into `open` (one seam cast — the
 * plain object satisfies the narrowed BunWs shape). */
const createFakeWs = (): RecordingWs => {
  const sent: (string | Uint8Array)[] = [];
  const closes: [number, string][] = [];
  return {
    send: (data: string | Uint8Array): void => {
      sent.push(data);
    },
    close: (code: number, reason: string): void => {
      closes.push([code, reason]);
    },
    ping: (): void => {
      /* Bun's ping passthrough — nothing to record. */
    },
    getBufferedAmount: (): number => 0,
    sent,
    closes,
  } as RecordingWs;
};

/** An upgrader that stashes the data record onto the fake socket, the
 * seam Bun.serve provides via `ws.data`. */
const upgraderFor = (ws: FakeWs): BunUpgrader => ({
  upgrade: (_request, options) => {
    ws.data = options?.data;
    return true;
  },
});

const handshake = (path: string): Request =>
  new Request(`http://bun${path}`, { headers: { upgrade: 'websocket' } });

describe('bun websocket bridge (unit)', () => {
  it('delivers messages to registered callbacks and echoes nothing', async () => {
    const app = createApp();
    const received: unknown[] = [];
    upgradeWebSocket(app, '/chat', (socket) => {
      socket.onMessage((data) => received.push(data));
    });
    const ws = createFakeWs();
    const bridge = createBunWebSocketBridge(app);
    (await bridge.upgrade(handshake('/chat'), upgraderFor(ws))).should.equal(
      true
    );
    bridge.websocket.open?.(ws);
    await tick();
    bridge.websocket.message?.(ws, 'hi');
    received.should.deep.equal(['hi']);
    ws.closes.should.deep.equal([]);
  });

  it('fans out a throwing message callback through onError and closes 1011', async () => {
    // A callback that throws mid-dispatch must not escape into Bun's
    // event delivery — the shared containment contract (reportHandlerError)
    // applies to the message path, same as the node adapter.
    const app = createApp();
    const errors: Error[] = [];
    upgradeWebSocket(app, '/throw', (socket) => {
      socket.onError((error) => errors.push(error));
      socket.onMessage(() => {
        throw new Error('mid-dispatch');
      });
    });
    const ws = createFakeWs();
    const bridge = createBunWebSocketBridge(app);
    (await bridge.upgrade(handshake('/throw'), upgraderFor(ws))).should.equal(
      true
    );
    bridge.websocket.open?.(ws);
    await tick();
    bridge.websocket.message?.(ws, 'x');
    errors.should.have.length(1);
    errors[0]!.message.should.equal('mid-dispatch');
    ws.closes.should.deep.equal([[1011, 'handler error']]);
  });
});

describe('bun websocket bridge (transport + lifecycle)', () => {
  it('falls through for unmatched routes and answers middleware denials as HTTP', async () => {
    const app = createApp();
    upgradeWebSocket(
      app,
      '/gated',
      (ctx) => {
        ctx.res = new Response('no token', { status: 401 });
      },
      () => undefined
    );
    const bridge = createBunWebSocketBridge(app);
    const ws = createFakeWs();
    (await bridge.upgrade(handshake('/elsewhere'), upgraderFor(ws))).should.equal(false);
    const denied = await bridge.upgrade(handshake('/gated'), upgraderFor(ws));
    (denied instanceof Response).should.be.true;
    if (denied instanceof Response) {
      denied.status.should.equal(401);
      (await denied.text()).should.equal('no token');
    }
  });

  it('negotiates subprotocols in the upgrade headers and carries state to the handler', async () => {
    const app = createApp();
    use(app, async (ctx, next) => {
      ctx.state.user = 'alice';
      await next();
    });
    let seen = '';
    upgradeWebSocket(
      app,
      '/proto',
      async (ctx, next) => {
        ctx.state.route = 'yes';
        await next();
      },
      (socket, ctx) => {
        seen = `${String(ctx.state.user)}/${String(ctx.state.route)}`;
        socket.send(socket.protocol ?? 'none');
      },
      { protocols: ['chat'] }
    );
    const ws = createFakeWs();
    const upgradeCalls: { headers?: Record<string, string> }[] = [];
    const bridge = createBunWebSocketBridge(app);
    const accepted = await bridge.upgrade(
      new Request('http://bun/proto', {
        headers: { upgrade: 'websocket', 'sec-websocket-protocol': 'chat' },
      }),
      {
        upgrade: (_request, options) => {
          upgradeCalls.push(options?.headers === undefined ? {} : { headers: options.headers });
          ws.data = options?.data;
          return true;
        },
      }
    );
    accepted.should.equal(true);
    upgradeCalls.should.deep.equal([{ headers: { 'sec-websocket-protocol': 'chat' } }]);
    bridge.websocket.open?.(ws);
    await tick();
    seen.should.equal('alice/yes');
    ws.sent.should.deep.equal(['chat']);
  });

  it('delegates send, ping, close, and bufferedAmount through the Bun socket', async () => {
    const app = createApp();
    let socketRef: import('../src/websocket').WsSocket | undefined;
    upgradeWebSocket(
      app,
      '/ops',
      (socket) => {
        socketRef = socket;
      },
      undefined
    );
    const ws = createFakeWs();
    const pings: (string | Uint8Array | undefined)[] = [];
    const opsWs = {
      ...ws,
      ping: (data?: string | Uint8Array) => {
        pings.push(data);
      },
      getBufferedAmount: () => 17,
    } as RecordingWs;
    const bridge = createBunWebSocketBridge(app);
    (await bridge.upgrade(handshake('/ops'), upgraderFor(opsWs))).should.equal(true);
    bridge.websocket.open?.(opsWs);
    await tick();
    const socket = socketRef!;
    socket.send('text');
    const raw = new Uint8Array([1, 2, 3]);
    socket.send(raw.buffer as ArrayBuffer);
    socket.ping('beat');
    socket.ping();
    socket.bufferedAmount.should.equal(17);
    socket.close();
    socket.close(4001, 'bye');
    ws.sent[0]!.should.equal('text');
    const binary = opsWs.sent[1];
    (binary instanceof Uint8Array).should.be.true;
    if (binary instanceof Uint8Array) {
      binary.should.deep.equal(raw);
    }
    pings.should.deep.equal(['beat', undefined]);
    opsWs.closes.should.deep.equal([
      [1000, ''],
      [4001, 'bye'],
    ]);
  });

  it('delivers close/pong events, drops listeners after close, and ignores unknown sockets', async () => {
    const app = createApp();
    let socketRef: import('../src/websocket').WsSocket | undefined;
    upgradeWebSocket(
      app,
      '/life',
      (socket) => {
        socketRef = socket;
        socket.onMessage((data) => {
          socket.send(`echo:${String(data)}`);
        });
        socket.onClose((code, reason) => {
          socket.send(`closed:${code}:${reason}`);
        });
        socket.onPong(() => {
          socket.send('pong');
        });
        socket.onError(() => {
          socket.send('error');
        });
      },
      undefined
    );
    const bridge = createBunWebSocketBridge(app);
    // Opening a socket without an upgrade payload is ignored.
    bridge.websocket.open?.(createFakeWs());

    const ws = createFakeWs();
    (await bridge.upgrade(handshake('/life'), upgraderFor(ws))).should.equal(true);
    bridge.websocket.open?.(ws);
    await tick();

    const unknown = createFakeWs();
    bridge.websocket.message?.(unknown, 'ignored');
    bridge.websocket.close?.(unknown, 1000, '');
    bridge.websocket.pong?.(unknown);

    bridge.websocket.pong?.(ws);
    bridge.websocket.message?.(ws, 'hi');
    await tick();
    bridge.websocket.close?.(ws, 1001, 'going');
    bridge.websocket.message?.(ws, 'after close');
    bridge.websocket.close?.(ws, 1001, 'again');
    socketRef?.send('late');
    await tick();
    ws.sent.should.deep.equal(['pong', 'echo:hi', 'closed:1001:going', 'late']);
  });
});
