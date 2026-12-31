import type { Socket } from 'node:net';
import type { ShardSpec } from '../src/shard';
import type { Supervisor } from '../src/executor';

import { connect, createServer as createNetServer } from 'node:net';

import { afterEach, describe, it, vi } from 'vitest';

import { runShards } from '../src/executor';

// The relay fallback is what node < 26 runs (handle transfer throws in
// postMessage), while local dev may be on node 26 where real workers take
// the transfer path. A fake Worker lets this file drive both hand-offs
// deterministically on any runtime.
type FakeWorker = {
  options: { workerData: { mode: string; port?: number; entry?: string } };
  postCalls: { message: unknown; transfer?: readonly unknown[] }[];
  terminated: boolean;
  on(event: string, listener: (...args: unknown[]) => void): FakeWorker;
  emit(event: string, ...args: unknown[]): void;
};

const harness = vi.hoisted(() => ({
  workers: [] as FakeWorker[],
  onPost: undefined as ((worker: FakeWorker, message: unknown) => void) | undefined,
}));

vi.mock('node:worker_threads', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  class Worker {
    readonly listeners = new Map<string, ((...args: unknown[]) => void)[]>();
    readonly postCalls: { message: unknown; transfer?: readonly unknown[] }[] = [];
    terminated = false;
    readonly options: FakeWorker['options'];

    constructor(_script: string, options: FakeWorker['options']) {
      this.options = options;
      harness.workers.push(this as unknown as FakeWorker);
    }

    on(event: string, listener: (...args: unknown[]) => void): this {
      const list = this.listeners.get(event) ?? [];
      list.push(listener);
      this.listeners.set(event, list);
      return this;
    }

    once(event: string, listener: (...args: unknown[]) => void): this {
      const wrapper = (...args: unknown[]): void => {
        this.off(event, wrapper);
        listener(...args);
      };
      return this.on(event, wrapper);
    }

    off(event: string, listener: (...args: unknown[]) => void): this {
      const list = this.listeners.get(event) ?? [];
      this.listeners.set(
        event,
        list.filter((entry) => entry !== listener)
      );
      return this;
    }

    emit(event: string, ...args: unknown[]): void {
      for (const listener of [...(this.listeners.get(event) ?? [])]) {
        listener(...args);
      }
    }

    postMessage(message: unknown, transfer?: readonly unknown[]): void {
      this.postCalls.push({ message, transfer });
      if ((message as { type?: string }).type === 'drain') {
        queueMicrotask(() => this.emit('exit', 0));
      }
      harness.onPost?.(this as unknown as FakeWorker, message);
    }

    async terminate(): Promise<number> {
      this.terminated = true;
      this.emit('exit', 1);
      return 1;
    }
  }
  return { ...actual, Worker };
});

const spec: ShardSpec = {
  id: 'relay',
  prefix: '/relay',
  routes: [],
  policy: {},
};

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function until(condition: () => boolean, timeoutMs: number, what: string): Promise<void> {
  const started = Date.now();
  while (!condition()) {
    if (Date.now() - started > timeoutMs) {
      throw new Error('timeout waiting for ' + what);
    }
    await sleep(5);
  }
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createNetServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

function openClient(port: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1', () => resolve(socket));
    socket.on('error', reject);
  });
}

async function readHttp(socket: Socket): Promise<string> {
  return new Promise((resolve) => {
    let text = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      text += chunk;
    });
    socket.on('close', () => resolve(text));
    socket.on('end', () => resolve(text));
  });
}

async function ask(socket: Socket, responseText: Promise<string>): Promise<string> {
  socket.write('GET /relay/ping HTTP/1.1\r\nHost: relay\r\nConnection: close\r\n\r\n');
  return responseText;
}

async function responder(body: string): Promise<{ port: number; close: () => Promise<void> }> {
  const sockets = new Set<Socket>();
  const server = createNetServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.once('data', () => {
      socket.end(
        'HTTP/1.1 200 OK\r\ncontent-length: ' +
          body.length +
          '\r\nconnection: close\r\n\r\n' +
          body
      );
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  return {
    port,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

const active: Supervisor[] = [];
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  harness.onPost = undefined;
  for (const supervisor of active.splice(0)) {
    await supervisor.stop();
  }
  for (const cleanup of cleanups.splice(0)) {
    await cleanup();
  }
});

describe('executor: mocked worker hand-off and relay', () => {
  it('transfers the listener on ready and ignores a repeated ready after hand-off', async () => {
    const port = await freePort();
    const supervisor = runShards([
      { spec, executor: { kind: 'thread', entry: '/unused-entry.mjs' }, port },
    ]);
    active.push(supervisor);
    await supervisor.start();
    const client = await openClient(port);
    cleanups.push(async () => {
      client.destroy();
    });
    await until(() => harness.workers.length === 1, 1000, 'worker spawn');
    const worker = harness.workers[0]!;

    worker.emit('message', { type: 'ready', port: 4444 });
    const serve = worker.postCalls.find(
      (call) => (call.message as { type?: string }).type === 'serve'
    )!;
    (serve !== undefined).should.be.true;
    (Array.isArray(serve.transfer) && serve.transfer.length >= 1).should.be.true;
    const transferred = (serve.message as { server: import('node:net').Server }).server;
    const transferredSockets = serve.transfer!.slice(1) as Socket[];
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          for (const socket of transferredSockets) socket.destroy();
          transferred.close(() => resolve());
        })
    );
    supervisor.units()[0]!.state.should.equal('ready');

    // A duplicate ready finds unit.server undefined (ownership moved) and
    // is a no-op instead of transferring an already-transferred listener.
    const before = worker.postCalls.length;
    worker.emit('message', { type: 'ready', port: 4444 });
    worker.postCalls.length.should.equal(before);
    supervisor.units()[0]!.state.should.equal('ready');

    worker.emit('error', new Error('worker reported an error'));
    supervisor.units()[0]!.lastError?.should.equal('worker reported an error');

    await supervisor.stop();
    supervisor.units()[0]!.state.should.equal('stopped');
  });

  it('falls back to relaying parked and subsequent sockets when handle transfer throws', async () => {
    const port = await freePort();
    const privateServer = await responder('relayed-one');
    cleanups.push(privateServer.close);
    harness.onPost = (_worker, message) => {
      if ((message as { type?: string }).type === 'serve') {
        throw new Error('DataCloneError: transfer unsupported');
      }
    };
    const before = harness.workers.length;
    const supervisor = runShards([
      { spec, executor: { kind: 'thread', entry: '/unused-entry.mjs' }, port },
    ]);
    active.push(supervisor);
    await supervisor.start();

    const first = await openClient(port);
    cleanups.push(async () => {
      first.destroy();
    });
    const firstResponse = readHttp(first);
    first.write('GET /relay/first HTTP/1.1\r\nHost: relay\r\nConnection: close\r\n\r\n');
    await until(() => harness.workers.length === before + 1, 1000, 'worker spawn');
    const worker = harness.workers[before]!;
    worker.options.workerData.mode.should.equal('lazy');

    // The failed transfer leaves the listener owned by the supervisor and
    // flips this unit (and process-wide capability) to relay mode.
    worker.emit('message', { type: 'ready', port: privateServer.port });
    (await firstResponse).should.contain('relayed-one');
    supervisor.units()[0]!.state.should.equal('ready');

    // The next connection hits the relay branch directly — no new worker.
    const second = await openClient(port);
    cleanups.push(async () => {
      second.destroy();
    });
    const secondResponse = await ask(second, readHttp(second));
    secondResponse.should.contain('relayed-one');
    harness.workers.length.should.equal(before + 1);

    await supervisor.stop();
    supervisor.units()[0]!.state.should.equal('stopped');
  });

  it('spawns relay-mode workers eagerly and destroys sockets when no private port is reported', async () => {
    const port = await freePort();
    const before = harness.workers.length;
    const supervisor = runShards([
      { spec, executor: { kind: 'thread', entry: '/unused-entry.mjs' }, port },
    ]);
    active.push(supervisor);
    await supervisor.start();

    const client = await openClient(port);
    cleanups.push(async () => {
      client.destroy();
    });
    const closed = new Promise<void>((resolve) => client.on('close', () => resolve()));
    await until(() => harness.workers.length === before + 1, 1000, 'relay worker spawn');
    const worker = harness.workers[before]!;
    // The capability probe already resolved false in the previous test.
    worker.options.workerData.mode.should.equal('eager');
    (worker.options.workerData.port === undefined).should.be.true;

    worker.emit('message', { type: 'ready' });
    await closed;
    supervisor.units()[0]!.state.should.equal('ready');

    await supervisor.stop();
    supervisor.units()[0]!.state.should.equal('stopped');
  });
});
