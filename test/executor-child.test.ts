import type { MessagePort } from 'node:worker_threads';
import type { Server as HttpServer } from 'node:http';
import type { Server as NetServer, Socket } from 'node:net';
import type { App } from '../src/app';

import { EventEmitter, once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { createServer as createNetServer, connect as connectSocket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { afterAll, afterEach, describe, it, vi } from 'vitest';

import { createApp, get, post } from '../src/app';
import {
  appFromEntry,
  createShardServer,
  installShardResolution,
  runThreadShard,
  startShardWorker,
} from '../src/executor-child';

const dir = mkdtempSync(join(tmpdir(), 's200-executor-child-'));
const SRC_ROOT = new URL('../src/', import.meta.url).href;
let counter = 0;

function writeModule(name: string, source: string): string {
  const path = join(dir, `${name}-${counter++}.mjs`);
  writeFileSync(path, source);
  return path;
}

function writeAppEntry(name: string): string {
  return writeModule(
    name,
    [
      `import { createApp, get, post } from '${SRC_ROOT}app.ts';`,
      'const app = createApp();',
      "get(app, '/ping', (ctx) => new Response('pong:' + ctx.url.hostname));",
      "post(app, '/echo', async (ctx) => new Response(await ctx.req.text()));",
      'export { app };',
    ].join('\n')
  );
}

class FakeParentPort extends EventEmitter {
  readonly messages: unknown[] = [];
  failPost = false;

  postMessage(message: unknown): void {
    if (this.failPost) {
      throw new Error('parent is gone');
    }
    this.messages.push(message);
  }

  asPort(): MessagePort {
    return this as unknown as MessagePort;
  }

  ready(): { type: 'ready'; port?: number } | undefined {
    return this.messages.find(
      (message) => (message as { type?: string }).type === 'ready'
    ) as { type: 'ready'; port?: number } | undefined;
  }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function until(condition: () => boolean, timeoutMs: number, what: string): Promise<void> {
  const started = Date.now();
  while (!condition()) {
    if (Date.now() - started > timeoutMs) {
      throw new Error('timeout waiting for ' + what);
    }
    await sleep(10);
  }
}

function listen(server: NetServer, port = 0): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      const address = server.address();
      resolve(typeof address === 'object' && address !== null ? address.port : 0);
    });
  });
}

function closeHttp(server: HttpServer): Promise<void> {
  server.closeAllConnections?.();
  return new Promise((resolve) => server.close(() => resolve()));
}

function httpGet(port: number, path = '/ping'): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: '127.0.0.1', port, path, method: 'GET', agent: false, headers: { connection: 'close' } },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          body += chunk;
        });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
      }
    );
    req.on('error', reject);
    req.end();
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('executor-child: appFromEntry', () => {
  it('accepts app, default, and createApp() exports, in path or URL form', async () => {
    const appEntry = writeModule(
      'app-export',
      'export const app = { routes: [], tag: "app" };'
    );
    const fromApp = (await appFromEntry(appEntry)) as unknown as { tag: string };
    fromApp.tag.should.equal('app');

    const defaultEntry = writeModule('default-export', 'export default { routes: [], tag: "default" };');
    const fromDefault = (await appFromEntry(pathToFileURL(defaultEntry).href)) as unknown as {
      tag: string;
    };
    fromDefault.tag.should.equal('default');

    const asyncCreate = writeModule(
      'create-export',
      'export async function createApp() { return { routes: [], tag: "create" }; }'
    );
    const fromCreate = (await appFromEntry(asyncCreate)) as unknown as { tag: string };
    fromCreate.tag.should.equal('create');

    const nullApp = writeModule(
      'null-app',
      'export const app = null; export default { routes: [], tag: "fallback" };'
    );
    const fallback = (await appFromEntry(nullApp)) as unknown as { tag: string };
    fallback.tag.should.equal('fallback');
  });

  it('rejects entries with no valid app shape', async () => {
    const rejectionOf = async (entry: string): Promise<Error> => {
      try {
        await appFromEntry(entry);
      } catch (error) {
        return error as Error;
      }
      throw new Error('expected appFromEntry to reject');
    };
    const invalid = writeModule('invalid-shape', 'export const app = { nope: true };');
    (await rejectionOf(invalid)).message.should.match(/exports no app/);

    const empty = writeModule('no-exports', 'export const x = 1;');
    (await rejectionOf(empty)).message.should.match(/exports no app/);

    const badCreate = writeModule(
      'bad-create',
      'export function createApp() { return 42; }'
    );
    (await rejectionOf(badCreate)).message.should.match(/exports no app/);
  });
});

describe('executor-child: createShardServer', () => {
  it('bridges GET/HEAD/POST requests through the shared writer', async () => {
    const app = createApp();
    get(app, '/ping', (ctx) => new Response(`pong:${ctx.url.hostname}:${ctx.url.pathname}`));
    post(app, '/echo', async (ctx) => new Response(await ctx.req.text()));
    const server = createShardServer(app);
    const port = await listen(server);
    try {
      const ping = await httpGet(port, '/ping');
      ping.status.should.equal(200);
      ping.body.should.equal('pong:127.0.0.1:/ping');

      const echo = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = httpRequest(
          {
            host: '127.0.0.1',
            port,
            path: '/echo',
            method: 'POST',
            agent: false,
            headers: { connection: 'close' },
          },
          (res) => {
            let body = '';
            res.setEncoding('utf8');
            res.on('data', (chunk: string) => {
              body += chunk;
            });
            res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
          }
        );
        req.on('error', reject);
        req.end('shard body');
      });
      echo.status.should.equal(200);
      echo.body.should.equal('shard body');

      const head = await new Promise<number>((resolve, reject) => {
        const req = httpRequest(
          {
            host: '127.0.0.1',
            port,
            path: '/ping',
            method: 'HEAD',
            agent: false,
            headers: { connection: 'close' },
          },
          (res) => {
            res.resume();
            res.on('end', () => resolve(res.statusCode ?? 0));
          }
        );
        req.on('error', reject);
        req.end();
      });
      head.should.equal(200);
    } finally {
      await closeHttp(server);
    }
  });

  it('answers 500 JSON with the thrown error detail when dispatch fails', async () => {
    const stringBoom = new Proxy({} as Record<string, unknown>, {
      get() {
        throw 'string failure';
      },
    });
    const serverA = createShardServer(stringBoom as unknown as App);
    const portA = await listen(serverA);
    try {
      const res = await httpGet(portA, '/');
      res.status.should.equal(500);
      JSON.parse(res.body).should.deep.equal({
        error: 'shard executor failed to serve',
        detail: 'string failure',
      });
    } finally {
      await closeHttp(serverA);
    }

    const errorBoom = new Proxy({} as Record<string, unknown>, {
      get() {
        throw new Error('error failure');
      },
    });
    const serverB = createShardServer(errorBoom as unknown as App);
    const portB = await listen(serverB);
    try {
      const res = await httpGet(portB, '/');
      res.status.should.equal(500);
      JSON.parse(res.body).detail.should.equal('error failure');
    } finally {
      await closeHttp(serverB);
    }
  });
});

describe('executor-child: installShardResolution', () => {
  it('memoizes and installs an extensionless .ts fallback hook', async () => {
    await Promise.all([installShardResolution(), installShardResolution()]);
    if (typeof (await import('node:module')).registerHooks === 'function') {
      const stem = `hook-target-${counter++}`;
      const target = join(dir, stem);
      writeFileSync(target + '.ts', 'export const answer = 42;\n');
      const importer = join(dir, `${stem}-importer.mjs`);
      writeFileSync(
        importer,
        `import { answer } from './${stem}'; export const value = answer;\n`
      );
      // A native .mjs load hits Node's resolver (and the registered hook)
      // for the extensionless .ts specifier.
      const loaded = (await import(pathToFileURL(importer).href)) as { value: number };
      loaded.value.should.equal(42);
    }
  });
});

describe('executor-child: shard worker runtime', () => {
  it('serves in eager mode, drains once, and swallows postMessage failures', async () => {
    const exitCalls: (number | undefined)[] = [];
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      exitCalls.push(code);
      return undefined as never;
    }) as typeof process.exit);

    const app = createApp();
    get(app, '/ping', () => new Response('pong'));
    const parent = new FakeParentPort();
    await startShardWorker(app, parent.asPort(), { mode: 'eager', port: 0 });
    await until(() => parent.ready() !== undefined, 4000, 'ready message');
    const ready = parent.ready()!;
    ready.type.should.equal('ready');
    (typeof ready.port).should.equal('number');
    const response = await fetch(`http://127.0.0.1:${ready.port}/ping`);
    (await response.text()).should.equal('pong');

    // Simulate a parent port that rejects the drain acknowledgement.
    parent.failPost = true;
    parent.emit('message', { type: 'drain' });
    await until(() => exitCalls.length === 1, 4000, 'worker exit');
    exitCalls.should.deep.equal([0]);
    // A second drain call is a no-op (one-shot gate).
    parent.emit('message', { type: 'drain' });
    await sleep(20);
    exitCalls.should.deep.equal([0]);
  });

  it('adopts a transferred listener and sockets in lazy/serve mode', async () => {
    const exitCalls: (number | undefined)[] = [];
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      exitCalls.push(code);
      return undefined as never;
    }) as typeof process.exit);

    const app = createApp();
    get(app, '/ping', () => new Response('adopted:pong'));
    const parent = new FakeParentPort();
    await startShardWorker(app, parent.asPort(), { mode: 'lazy' });
    await until(() => parent.ready() !== undefined, 4000, 'ready message');
    parent.ready()!.type.should.equal('ready');

    const accepted = createNetServer({ pauseOnConnect: true });
    const acceptPort = await listen(accepted);
    const adopted = createNetServer();
    const client = connectSocket(acceptPort, '127.0.0.1');
    const [socket] = (await once(accepted, 'connection')) as [Socket];
    parent.emit('message', { type: 'serve', server: adopted, sockets: [socket] });
    client.write('GET /ping HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n');
    const text = await new Promise<string>((resolve, reject) => {
      let data = '';
      client.setEncoding('utf8');
      client.on('data', (chunk: string) => {
        data += chunk;
      });
      client.on('end', () => resolve(data));
      client.on('error', reject);
    });
    text.should.contain('adopted:pong');

    // A new connection arriving on the adopted listener is forwarded too.
    const client2 = connectSocket(acceptPort, '127.0.0.1');
    const [socket2] = (await once(accepted, 'connection')) as [Socket];
    adopted.emit('connection', socket2);
    client2.write('GET /ping HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n');
    const text2 = await new Promise<string>((resolve, reject) => {
      let data = '';
      client2.setEncoding('utf8');
      client2.on('data', (chunk: string) => {
        data += chunk;
      });
      client2.on('end', () => resolve(data));
      client2.on('error', reject);
    });
    text2.should.contain('adopted:pong');

    client.destroy();
    client2.destroy();
    accepted.close();
    adopted.close();
    parent.emit('message', { type: 'drain' });
    await until(() => exitCalls.length === 1, 4000, 'worker exit');
  });

  it('runThreadShard loads the entry and starts the worker', async () => {
    const exitCalls: (number | undefined)[] = [];
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      exitCalls.push(code);
      return undefined as never;
    }) as typeof process.exit);

    const entry = writeAppEntry('thread-entry');
    const parent = new FakeParentPort();
    await runThreadShard(entry, parent.asPort(), { mode: 'eager', port: 0 });
    await until(() => parent.ready() !== undefined, 4000, 'ready message');
    const port = parent.ready()!.port!;
    const ping = await httpGet(port, '/ping');
    ping.status.should.equal(200);
    ping.body.should.contain('pong:');
    parent.emit('message', { type: 'drain' });
    await until(() => exitCalls.length === 1, 4000, 'worker exit');
  });
});

describe('executor-child: forked process shim', () => {
  async function freePort(): Promise<number> {
    const server = createNetServer();
    const port = await listen(server);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    return port;
  }

  async function loadShimProcess(entry: string): Promise<{
    port: number;
    restore: () => void;
  }> {
    const port = await freePort();
    const beforeSigterm = new Set(process.listeners('SIGTERM'));
    const beforeMessage = new Set(process.listeners('message'));
    const prevEntry = process.env.S200_ENTRY;
    const prevRunner = process.env.S200_RUNNER;
    const prevPort = process.env.S200_PORT;
    process.env.S200_ENTRY = entry;
    delete process.env.S200_RUNNER;
    process.env.S200_PORT = String(port);
    vi.resetModules();
    await import('../src/executor-child');
    return {
      port,
      restore: () => {
        for (const listener of process.listeners('SIGTERM')) {
          if (!beforeSigterm.has(listener)) {
            process.off('SIGTERM', listener);
          }
        }
        for (const listener of process.listeners('message')) {
          if (!beforeMessage.has(listener)) {
            process.off('message', listener);
          }
        }
        if (prevEntry === undefined) delete process.env.S200_ENTRY;
        else process.env.S200_ENTRY = prevEntry;
        if (prevRunner === undefined) delete process.env.S200_RUNNER;
        else process.env.S200_RUNNER = prevRunner;
        if (prevPort === undefined) delete process.env.S200_PORT;
        else process.env.S200_PORT = prevPort;
        vi.resetModules();
      },
    };
  }

  it('boots from S200_ENTRY/S200_PORT and drains on SIGTERM', async () => {
    const exitCalls: (number | undefined)[] = [];
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      exitCalls.push(code);
      return undefined as never;
    }) as typeof process.exit);
    const entry = writeAppEntry('process-shim');
    const shim = await loadShimProcess(entry);
    try {
      // Poll until the shim's HTTP listener answers.
      const started = Date.now();
      let response: { status: number; body: string } | undefined;
      while (response === undefined) {
        try {
          response = await httpGet(shim.port, '/ping');
        } catch {
          if (Date.now() - started > 5000) {
            throw new Error('process shim did not start');
          }
          await sleep(20);
        }
      }
      response.status.should.equal(200);
      response.body.should.contain('pong:');
      // Unrelated IPC messages are ignored; a drain message exits cleanly.
      process.emit('message', { type: 'noop' });
      await sleep(10);
      exitCalls.length.should.equal(0);
      process.emit('message', { type: 'drain' });
      await until(() => exitCalls.length === 1, 5000, 'process shim exit');
      exitCalls.should.deep.equal([0]);
      // SIGTERM after the one-shot drain stays a no-op.
      process.emit('SIGTERM');
      await sleep(10);
      exitCalls.should.deep.equal([0]);
    } finally {
      shim.restore();
    }
  });

  it('reports a boot failure to stderr and exits 1', async () => {
    const exitCalls: (number | undefined)[] = [];
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      exitCalls.push(code);
      return undefined as never;
    }) as typeof process.exit);
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const missing = join(dir, `missing-entry-${counter++}.mjs`);
    const shim = await loadShimProcess(missing);
    try {
      await until(() => exitCalls.length === 1, 5000, 'process shim failure exit');
      exitCalls.should.deep.equal([1]);
      const output = stderr.mock.calls.map((call) => String(call[0])).join('');
      output.should.contain('s200 executor runner failed:');
    } finally {
      shim.restore();
    }
  });
});
