import { describe, it, vi } from 'vitest';

import {
  byteBodyOf,
  bytesOf,
  cachedUrl,
  isLightRequest,
  isLightResponse,
  LightHeaders,
  LightRequest,
  LightResponse,
  setCachedUrl,
} from '../src/light';

const streamOf = (...chunks: string[]): ReadableStream<Uint8Array> =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
      controller.close();
    },
  });

describe('LightHeaders', () => {
  it('builds from Headers, pair iterables, records, and raw arrays', async () => {
    const fromPlatform = new LightHeaders(new Headers([['x-a', '1']]));
    fromPlatform.get('x-a')?.should.equal('1');

    const fromPairs = new LightHeaders([
      ['x-b', '2'],
      ['x-b', '3'],
    ]);
    fromPairs.get('X-B')?.should.equal('2, 3');

    const fromRecord = new LightHeaders({ 'X-C': '4' });
    fromRecord.get('x-c')?.should.equal('4');

    const raw = LightHeaders.fromRaw([
      ':method',
      'GET',
      'X-Dup',
      'a',
      'x-dup',
      'b',
      'trailing',
    ]);
    // Pseudo-headers and the incomplete trailing pair are dropped.
    raw.get('x-dup')?.should.equal('a, b');
    raw.has(':method').should.be.false;
    raw.has('trailing').should.be.false;

    const cookies = new LightHeaders({
      'set-cookie': 'a=1',
    });
    cookies.append('set-cookie', 'b=2');
    cookies.getSetCookie().should.deep.equal(['a=1', 'b=2']);
    new LightHeaders().getSetCookie().should.deep.equal([]);

    const record: Record<string, string | string[]> = {};
    cookies.fillRecord(record);
    record['set-cookie']?.should.deep.equal(['a=1', 'b=2']);

    const seenNoThis: [string, string][] = [];
    const receiver = { tag: 'this' };
    const seenWithThis: { self: unknown; pair: [string, string] }[] = [];
    cookies.forEach((value, key) => {
      seenNoThis.push([key, value]);
    });
    cookies.forEach(
      function (this: typeof receiver, value, key) {
        seenWithThis.push({ self: this, pair: [key, value] });
      },
      receiver
    );
    seenNoThis.should.deep.equal([
      ['set-cookie', 'a=1'],
      ['set-cookie', 'b=2'],
    ]);
    seenWithThis.map((entry) => entry.pair).should.deep.equal(seenNoThis);
    seenWithThis.every((entry) => entry.self === receiver).should.be.true;

    [...cookies.keys()].should.deep.equal(['set-cookie', 'set-cookie']);
    [...cookies.values()].should.deep.equal(['a=1', 'b=2']);
    [...cookies].should.deep.equal(seenNoThis);
  });

  it('validates header names/values eagerly and deletes existing slots only', () => {
    const headers = new LightHeaders({ a: '1', b: '2' });
    headers.set('A', '3');
    headers.get('a')?.should.equal('3');
    headers.delete('missing');
    headers.delete('a');
    headers.has('a').should.be.false;
    (() => new LightHeaders().set('', 'x')).should.throw(TypeError);
    (() => new LightHeaders().set('bad name', 'x')).should.throw(TypeError);
    (() => new LightHeaders().set('ok', 'bad\nvalue')).should.throw(TypeError);
    (() => new LightHeaders().append('ok', 'bad\0value')).should.throw(TypeError);
    (() => new LightHeaders().append('ok', 'bad\rvalue')).should.throw(TypeError);
  });
});

describe('LightRequest', () => {
  it('wraps headers variants, caches URLs and reads bodies in every flavor', async () => {
    const platformHeaders = new Headers({ a: '1' });
    const lightHeaders = new LightHeaders({ b: '2' });
    const fromPlatform = new LightRequest({
      method: 'GET',
      url: 'http://x/',
      headers: platformHeaders,
    });
    (fromPlatform.headers === platformHeaders).should.be.true;
    const fromLight = new LightRequest({
      method: 'GET',
      url: 'http://x/',
      headers: lightHeaders,
    });
    fromLight.headers.get('b')?.should.equal('2');
    const fromPairs = new LightRequest({
      method: 'POST',
      url: 'http://x/',
      headers: [['c', '3']],
      body: streamOf('{"ok":', 'true}'),
    });
    fromPairs.headers.get('c')?.should.equal('3');
    isLightRequest(fromPairs as unknown as Request).should.be.true;
    fromPairs.signal?.should.equal(null);
    const controller = new AbortController();
    const withSignal = new LightRequest({
      method: 'GET',
      url: 'http://x/',
      headers: [],
      signal: controller.signal,
    });
    withSignal.signal?.should.equal(controller.signal);

    const url = new URL('http://x/path');
    setCachedUrl(fromPairs as unknown as Request, url);
    cachedUrl(fromPairs as unknown as Request)?.should.equal(url);

    (await fromPairs.text()).should.equal('{"ok":true}');
    // Cached replay survives a second read.
    (await fromPairs.text()).should.equal('{"ok":true}');
    (await fromPairs.json() as { ok: boolean }).should.deep.equal({ ok: true });
    const bytes = new Uint8Array(await fromPairs.arrayBuffer());
    new TextDecoder().decode(bytes).should.equal('{"ok":true}');

    const empty = new LightRequest({ method: 'GET', url: 'http://x/', headers: [] });
    new TextDecoder().decode(new Uint8Array(await empty.arrayBuffer())).should.equal('');
    const form = new LightRequest({
      method: 'POST',
      url: 'http://x/',
      headers: new LightHeaders({ 'content-type': 'application/x-www-form-urlencoded' }),
      body: streamOf('a=1&b=two'),
    });
    (await form.formData()).get('b')?.should.equal('two');
  });
});

describe('LightResponse', () => {
  it('normalizes every body shape and exposes byte/stream access', async () => {
    const empty = new LightResponse(null, { status: 204, statusText: 'No Content' });
    empty.status.should.equal(204);
    empty.statusText.should.equal('No Content');
    (empty.body === null).should.be.true;
    (empty.bytesSync() === null).should.be.true;
    (await empty.text()).should.equal('');
    isLightResponse(empty).should.be.true;

    const text = new LightResponse('hello');
    new TextDecoder().decode(text.bytesSync() ?? new Uint8Array()).should.equal('hello');
    text.body?.should.be.instanceOf(ReadableStream);
    // Cloning copies bytes and headers without aliasing.
    text.headers.set('x-a', '1');
    const clone = text.clone() as unknown as LightResponse;
    clone.headers.set('x-a', '2');
    text.headers.get('x-a')?.should.equal('1');
    (clone.bytesSync() instanceof Uint8Array).should.be.true;

    const buffer = new ArrayBuffer(3);
    new Uint8Array(buffer).set([1, 2, 3]);
    const fromBuffer = new LightResponse(buffer);
    fromBuffer.bytesSync()?.should.deep.equal(new Uint8Array([1, 2, 3]));
    // Normalization copied the source ArrayBuffer.
    new Uint8Array(buffer).fill(9);
    fromBuffer.bytesSync()?.should.deep.equal(new Uint8Array([1, 2, 3]));

    const viewBacking = new Uint8Array([0, 4, 5, 6, 0]);
    const fromView = new LightResponse(
      viewBacking.subarray(1, 4) as unknown as BodyInit
    );
    fromView.bytesSync()?.should.deep.equal(new Uint8Array([4, 5, 6]));
    viewBacking[2] = 9;
    fromView.bytesSync()?.should.deep.equal(new Uint8Array([4, 5, 6]));

    const dataView = new DataView(new Uint8Array([7, 8, 9, 10]).buffer, 1, 2);
    const fromDataView = new LightResponse(dataView as unknown as BodyInit);
    fromDataView.bytesSync()?.should.deep.equal(new Uint8Array([8, 9]));

    const streamed = new LightResponse(streamOf('str', 'eamed'));
    (streamed.bytesSync() === null).should.be.true;
    (() => streamed.clone()).should.throw(/streamed/);
    (streamed.body === streamed.body).should.be.true;
    (await streamed.text()).should.equal('streamed');
    (streamed.body instanceof ReadableStream).should.be.true;

    const streamToJson = new LightResponse(streamOf('{"n":', '7}'));
    (await streamToJson.json() as { n: number }).should.deep.equal({ n: 7 });
    const bytesStream = new Uint8Array(await streamed.arrayBuffer());
    new TextDecoder().decode(bytesStream).should.equal('streamed');

    const blob = new Blob(['blob body']);
    const lazy = new LightResponse(blob as unknown as BodyInit);
    (lazy.bytesSync() === null).should.be.true;
    (() => lazy.clone()).should.throw(/streamed/);
    const lazyBody = lazy.body;
    const lazyText = await new Response(lazyBody as ReadableStream).text();
    lazyText.should.equal('blob body');
    new TextDecoder().decode(lazy.bytesSync() ?? new Uint8Array()).should.equal(
      'blob body'
    );

    const lazyJson = new LightResponse(new Blob(['{"lazy":true}']) as unknown as BodyInit);
    (await lazyJson.json() as { lazy: boolean }).should.deep.equal({ lazy: true });
    const originalResponse = globalThis.Response;
    const rejection = new Error('lazy body failed');
    vi.stubGlobal(
      'Response',
      class {
        arrayBuffer(): Promise<ArrayBuffer> {
          return Promise.reject(rejection);
        }
      }
    );
    try {
      const failed = new LightResponse({} as BodyInit);
      const reader = failed.body!.getReader();
      let caught: unknown;
      try {
        await reader.read();
      } catch (error) {
        caught = error;
      }
      (caught === rejection).should.be.true;
    } finally {
      vi.stubGlobal('Response', originalResponse);
    }
    const lazyArrayBuffer = new LightResponse(new Blob(['abc']) as unknown as BodyInit);
    new TextDecoder().decode(new Uint8Array(await lazyArrayBuffer.arrayBuffer())).should.equal(
      'abc'
    );
    (() => lazyArrayBuffer.clone()).should.not.throw();

    const headersSource = new Headers({ 'x-h': '1' });
    const kept = new LightResponse('x', { headers: headersSource });
    (kept.headers === headersSource).should.be.true;
    const lightSource = new LightHeaders({ 'x-l': '2' });
    const keptLight = new LightResponse('x', {
      headers: lightSource as unknown as HeadersInit,
    });
    keptLight.headers.get('x-l')?.should.equal('2');
    const pairInit = new LightResponse('x', { headers: [['x-p', '3']] });
    pairInit.headers.get('x-p')?.should.equal('3');
  });

  it('byteBodyOf and bytesOf fast-path light byte bodies and fall back for platform and stream bodies', async () => {
    const light = new LightResponse('abc');
    byteBodyOf(light as unknown as Response)?.should.deep.equal(
      new TextEncoder().encode('abc')
    );
    new TextDecoder()
      .decode(await bytesOf(light as unknown as Response))
      .should.equal('abc');

    const platform = new Response('def');
    (byteBodyOf(platform) === null).should.be.true;
    new TextDecoder().decode(await bytesOf(platform)).should.equal('def');

    const streamed = new LightResponse(streamOf('ghi'));
    (byteBodyOf(streamed as unknown as Response) === null).should.be.true;
    new TextDecoder().decode(await bytesOf(streamed as unknown as Response)).should.equal('ghi');
  });
});
