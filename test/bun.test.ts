import type { BunServeOptions } from '../src/bun';
import type { BunUpgrader, BunWsHandlers } from '../src/websocket-bun';

import { createReadStream, existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';

import { afterAll, beforeAll, describe, it, vi } from 'vitest';

import { createApp, get } from '../src/app';
import {
  createFileRangeReader as createBunFileRangeReader,
  createFileReader as createBunFileReader,
  createFileStat as createBunFileStat,
  createRealPathGuard as createBunRealPathGuard,
  serve as serveBun,
} from '../src/bun';

type FakeBunFile = ReturnType<typeof makeBunFile>;
type CapturedServeOptions = {
  port?: number;
  hostname?: string;
  fetch: (
    request: Request,
    server: BunUpgrader
  ) => Response | Promise<Response | undefined> | undefined;
  websocket?: BunWsHandlers;
};

const FAKE_PORT = 45678;

function makeBunFile(path: string): {
  exists(): Promise<boolean>;
  arrayBuffer(): Promise<ArrayBuffer>;
  stream(): ReadableStream<Uint8Array>;
  slice(start: number, end: number): { stream(): ReadableStream<Uint8Array> };
  readonly size: number;
  readonly lastModified: number;
} {
  return {
    async exists() {
      return existsSync(path);
    },
    async arrayBuffer() {
      if (path.endsWith('boom.txt')) {
        throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      }
      const bytes = readFileSync(path);
      return bytes.buffer.slice(
        bytes.byteOffset,
        bytes.byteOffset + bytes.byteLength
      ) as ArrayBuffer;
    },
    stream() {
      return Readable.toWeb(createReadStream(path)) as ReadableStream<Uint8Array>;
    },
    slice(start, end) {
      return {
        stream() {
          return Readable.toWeb(
            createReadStream(path, { start, end: end - 1 })
          ) as ReadableStream<Uint8Array>;
        },
      };
    },
    get size() {
      return statSync(path).size;
    },
    get lastModified() {
      return statSync(path).mtimeMs;
    },
  };
}

let lastServeOptions: CapturedServeOptions | undefined;
let lastServeHandle: { port: number; stop: (closeActive?: boolean) => Promise<void> } | undefined;
const stopCalls: (boolean | undefined)[] = [];

const fakeBun = {
  serve(options: CapturedServeOptions) {
    lastServeOptions = options;
    let resolveStop: (() => void) | undefined;
    const stopped = new Promise<void>((resolve) => {
      resolveStop = resolve;
    });
    lastServeHandle = {
      port: FAKE_PORT,
      async stop(closeActive?: boolean) {
        stopCalls.push(closeActive);
        resolveStop?.();
        await stopped;
      },
    };
    return lastServeHandle as unknown as {
      port: number;
      stop: (closeActiveConnections?: boolean) => void | Promise<void>;
    };
  },
  file(path: string): FakeBunFile {
    return makeBunFile(path);
  },
};

const noopUpgrader = { upgrade: () => true };

let dir = '';
let outsideDir = '';

beforeAll(async () => {
  vi.stubGlobal('Bun', fakeBun);
  dir = mkdtempSync(join(tmpdir(), 's200-bun-'));
  outsideDir = mkdtempSync(join(tmpdir(), 's200-bun-outside-'));
  await writeFile(join(dir, 'hello.txt'), 'hello from bun');
  await mkdir(join(dir, 'sub'));
  await writeFile(join(dir, 'sub', 'nested.txt'), 'nested');
  await writeFile(join(dir, 'boom.txt'), 'unreadable in fake Bun');
  await writeFile(join(outsideDir, 'secret.txt'), 'secret');
  await symlink(join(outsideDir, 'secret.txt'), join(dir, 'leak.txt'));
  await symlink(outsideDir, join(dir, 'out-dir'));
  // A symlink loop surfaces ELOOP from statSync — a non-missing IO error.
  symlinkSync('loop', join(dir, 'loop'));
});

afterAll(async () => {
  vi.unstubAllGlobals();
  rmSync(dir, { recursive: true, force: true });
  rmSync(outsideDir, { recursive: true, force: true });
});

describe('bun adapter: serve', () => {
  it('wires Bun.serve options, exposes the handle, and closes via stop(true)', async () => {
    lastServeOptions = undefined;
    lastServeHandle = undefined;
    stopCalls.length = 0;
    const app = createApp();
    get(app, '/ping', () => new Response('pong'));
    const server = serveBun(app);
    server.port.should.equal(FAKE_PORT);
    server.url.should.equal(`http://localhost:${FAKE_PORT}`);
    (server.server === lastServeHandle).should.be.true;
    lastServeOptions!.port?.should.equal(0);
    (lastServeOptions!.hostname === undefined).should.be.true;
    (lastServeOptions!.websocket === undefined).should.be.true;

    const response = await lastServeOptions!.fetch(
      new Request('http://localhost/ping'),
      noopUpgrader
    );
    (response instanceof Response).should.be.true;
    (await response!.text()).should.equal('pong');

    await server.close();
    stopCalls.should.deep.equal([true]);
  });

  it('forwards explicit port/hostname and the websocket bridge', async () => {
    lastServeOptions = undefined;
    const app = createApp();
    get(app, '/http', () => new Response('http'));
    const upgradeCalls: Request[] = [];
    let mode: 'upgraded' | 'rejected' | 'fallthrough' = 'upgraded';
    const handlers: BunWsHandlers = { open: () => undefined };
    const websocket = {
      upgrade: async (req: Request, upgrader: BunUpgrader) => {
        upgradeCalls.push(req);
        if (mode === 'upgraded') {
          upgrader.upgrade(req);
          return true;
        }
        if (mode === 'rejected') {
          return new Response('denied', { status: 403 });
        }
        return false;
      },
      websocket: handlers,
    } satisfies NonNullable<BunServeOptions['websocket']>;
    const server = serveBun(app, { port: 4321, hostname: '127.0.0.1', websocket });
    lastServeOptions!.port?.should.equal(4321);
    lastServeOptions!.hostname?.should.equal('127.0.0.1');
    (lastServeOptions!.websocket === handlers).should.be.true;

    const upgraded = await lastServeOptions!.fetch(
      new Request('http://localhost/ws'),
      noopUpgrader
    );
    (upgraded === undefined).should.be.true;
    upgradeCalls.length.should.equal(1);

    mode = 'rejected';
    const rejected = await lastServeOptions!.fetch(
      new Request('http://localhost/ws'),
      noopUpgrader
    );
    rejected!.status.should.equal(403);
    (await rejected!.text()).should.equal('denied');

    mode = 'fallthrough';
    const fellThrough = await lastServeOptions!.fetch(
      new Request('http://localhost/http'),
      noopUpgrader
    );
    (await fellThrough!.text()).should.equal('http');
    await server.close();
  });
});

describe('bun adapter: file helpers', () => {
  it('reads whole files, streams, thresholded streams, and misses', async () => {
    const read = createBunFileReader(dir);
    const bytes = (await read('/hello.txt')) as Uint8Array;
    new TextDecoder().decode(bytes).should.equal('hello from bun');
    const nested = (await read('sub/nested.txt')) as Uint8Array;
    new TextDecoder().decode(nested).should.equal('nested');
    (await read('missing.txt') === null).should.be.true;
    (await read('sub') === null).should.be.true;
    (await read('leak.txt') === null).should.be.true;

    const streamed = createBunFileReader(dir, { stream: true });
    const stream = await streamed('hello.txt');
    (stream instanceof Uint8Array).should.be.false;
    (await new Response(stream as BodyInit).text()).should.equal('hello from bun');
    (await streamed('missing.txt') === null).should.be.true;
    (await streamed('sub') === null).should.be.true;
    (await streamed('leak.txt') === null).should.be.true;

    const lowThreshold = createBunFileReader(dir, { streamThreshold: 4 });
    const thresholdStream = await lowThreshold('hello.txt');
    (thresholdStream instanceof Uint8Array).should.be.false;
    (await new Response(thresholdStream as BodyInit).text()).should.equal('hello from bun');

    const raw = createBunFileReader(dir, { realPath: false });
    new TextDecoder().decode((await raw('leak.txt')) as Uint8Array).should.equal('secret');
    let boom: unknown;
    try {
      await raw('boom.txt');
    } catch (error) {
      boom = error;
    }
    (boom as { code?: string } | undefined)?.code?.should.equal('EACCES');
    let loop: unknown;
    try {
      await createBunFileReader(dir, { realPath: false, stream: true })('loop');
    } catch (error) {
      loop = error;
    }
    (loop as { code?: string } | undefined)?.code?.should.equal('ELOOP');
  });

  it('stats files, skips directories and escaping symlinks', async () => {
    const stat = createBunFileStat(dir);
    const info = await stat('hello.txt');
    info?.size.should.equal('hello from bun'.length);
    info?.mtimeMs.should.be.a('number');
    (await stat('missing.txt') === null).should.be.true;
    (await stat('sub') === null).should.be.true;
    (await stat('leak.txt') === null).should.be.true;
  });

  it('streams inclusive byte ranges and rejects directories/escapes', async () => {
    const readRange = createBunFileRangeReader(dir);
    const stream = await readRange('hello.txt', 0, 4);
    (await new Response(stream as BodyInit).text()).should.equal('hello');
    (await readRange('missing.txt', 0, 1) === null).should.be.true;
    (await readRange('sub', 0, 1) === null).should.be.true;
    (await readRange('leak.txt', 0, 1) === null).should.be.true;
    let loop: unknown;
    try {
      await createBunFileRangeReader(dir)('loop', 0, 1);
    } catch (error) {
      loop = error;
    }
    // The guard sees the loop symlink as existing-but-unresolvable and
    // fails closed before the range reader's stat.
    (loop === undefined).should.be.true;

    // With the default guard the loop link reads as an escape (null).
    (await readRange('loop', 0, 1) === null).should.be.true;
  });

  it('guards symlink escapes but reports plain misses as resolved paths', async () => {
    const guard = createBunRealPathGuard(dir);
    const inside = await guard('hello.txt');
    (inside === null).should.be.false;
    (await guard('leak.txt') === null).should.be.true;
    (await guard('missing.txt') === null).should.be.false;
    (await guard('no/such/dir/file.txt') === null).should.be.false;
    (await guard('out-dir/missing.txt') === null).should.be.true;
    (await guard('loop') === null).should.be.true;
    const missingRoot = createBunRealPathGuard(join(dir, 'no-such-root'));
    (await missingRoot('x.txt') === null).should.be.true;
  });
});
