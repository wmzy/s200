import { describe, it } from 'vitest';

import { createApp, get, handle, post, put, use } from '../src/app';
import { httpError } from '../src/errors';
import { describeApp, describeRoute } from '../src/meta';
import { createMcpHandler, toolManifest } from '../src/mcp';
import { json } from '../src/respond';
import { trustProxy } from '../src/trust-proxy';

/** The app under test: annotated CRUD routes plus one bare health check. */
function mcpApp() {
  const app = createApp();
  get(app, '/users', (ctx) => json(ctx, { users: ['ada', 'grace'] }));
  get(app, '/users/:id', (ctx) => {
    if (ctx.params.id === 'missing') throw httpError(404, 'user not found');
    return json(ctx, { id: ctx.params.id, verbose: ctx.query.get('verbose') });
  });
  post(app, '/users', async (ctx) => {
    const body = (await ctx.req.json()) as { name?: string };
    return json(ctx, { created: body.name ?? 'anon' }, { status: 201 });
  });
  describeApp(app, { title: 'Users API', version: '7.2.0' });
  describeRoute(app, 'GET', '/users', {
    summary: 'List users',
  });
  describeRoute(app, 'GET', '/users/:id', {
    summary: 'Fetch one user',
    description: 'Returns the user by id.',
    query: { verbose: { type: 'boolean' } },
  });
  describeRoute(app, 'POST', '/users', {
    summary: 'Create a user',
    body: {
      type: 'object',
      properties: { name: { type: 'string' }, role: { type: 'string', nullable: true } },
      required: ['name'],
    },
  });
  get(app, '/health', (ctx) => json(ctx, { ok: true }));
  return app;
}

/** POSTs one JSON-RPC message through the handler. */
async function call(handler: (request: Request) => Promise<Response>, message: unknown) {
  return handler(
    new Request('http://localhost/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: typeof message === 'string' ? message : JSON.stringify(message),
    })
  );
}

describe('toolManifest', () => {
  it('exposes only annotated routes by default, with slugged names', () => {
    const { tools } = toolManifest(mcpApp());
    tools.map((tool) => tool.name).should.deep.equal(['get_users', 'get_users__id', 'post_users']);
    tools.map((tool) => tool.description).should.deep.equal([
      'List users',
      'Fetch one user\n\nReturns the user by id.',
      'Create a user',
    ]);
  });

  it('includeUnannotated adds bare routes with a METHOD /pattern description', () => {
    const { tools } = toolManifest(mcpApp(), { includeUnannotated: true });
    const health = tools.find((tool) => tool.name === 'get_health');
    (health?.description ?? '').should.equal('GET /health');
  });

  it('merges path, query and body into one inputSchema with required', () => {
    const { tools } = toolManifest(mcpApp());
    const fetchOne = tools.find((tool) => tool.name === 'get_users__id');
    fetchOne?.inputSchema.type.should.equal('object');
    fetchOne?.inputSchema.properties.should.deep.equal({
      id: { type: 'string' },
      verbose: { type: 'boolean' },
    });
    (fetchOne?.inputSchema.required ?? []).should.deep.equal(['id']);

    const create = tools.find((tool) => tool.name === 'post_users');
    create?.inputSchema.properties.should.deep.equal({
      name: { type: 'string' },
      role: { type: ['string', 'null'] },
    });
    (create?.inputSchema.required ?? []).should.deep.equal(['name']);
  });

  it('publishes meta.params annotations in the tool input schema (one flag, three views)', () => {
    const app = createApp();
    put(app, '/users/:id', (ctx) => json(ctx, { id: ctx.params.id }));
    describeRoute(app, 'PUT', '/users/:id', {
      summary: 'Replace a user',
      params: { id: { type: 'number' } },
    });
    const { tools } = toolManifest(app);
    tools[0]?.inputSchema.properties.should.deep.equal({ id: { type: 'number' } });
    (tools[0]?.inputSchema.required ?? []).should.deep.equal(['id']);
  });

  it('dedupes a required name shared by the path and the body schema', () => {
    const app = createApp();
    put(app, '/users/:id', (ctx) => json(ctx, { id: ctx.params.id }));
    describeRoute(app, 'PUT', '/users/:id', {
      summary: 'Replace a user',
      body: {
        type: 'object',
        properties: { id: { type: 'string' }, name: { type: 'string' } },
        required: ['id', 'name'],
      },
    });
    const { tools } = toolManifest(app);
    const replace = tools.find((tool) => tool.name === 'put_users__id');
    // JSON Schema's `required` is a `uniqueItems` array: `id` is both a
    // required path parameter and a required body property.
    (replace?.inputSchema.required ?? []).should.deep.equal(['id', 'name']);
  });

  it('lists a required query entry under required; bare entries stay optional', () => {
    const app = createApp();
    get(app, '/report', (ctx) => json(ctx, { ok: true }));
    describeRoute(app, 'GET', '/report', {
      summary: 'Report',
      query: {
        format: { schema: { type: 'string' }, required: true },
        verbose: { type: 'boolean' },
      },
    });
    const { tools } = toolManifest(app);
    const report = tools.find((tool) => tool.name === 'get_report');

    report?.inputSchema.properties.should.deep.equal({
      format: { type: 'string' },
      verbose: { type: 'boolean' },
    });
    // The same flag `openapiSpec` emits and `withRouteValidation` gates.
    (report?.inputSchema.required ?? []).should.deep.equal(['format']);
  });

  it('nests a multipart body under one required body argument', () => {
    const app = createApp();
    post(app, '/avatars', (ctx) => json(ctx, { ok: true }));
    describeRoute(app, 'POST', '/avatars', {
      summary: 'Upload an avatar',
      body: {
        form: {
          label: { schema: { type: 'string' }, required: true },
          avatar: { file: true, contentTypes: ['image/png'] },
        },
      },
    });
    const { tools } = toolManifest(app);
    const upload = tools.find((tool) => tool.name === 'post_avatars');

    // JSON-RPC arguments are JSON, not file parts: the form keeps its
    // shape (files as binary strings) under one `body` argument.
    upload?.inputSchema.properties.should.deep.equal({
      body: {
        type: 'object',
        properties: {
          label: { type: 'string' },
          avatar: { type: 'string', format: 'binary' },
        },
        required: ['label'],
      },
    });
    (upload?.inputSchema.required ?? []).should.deep.equal(['body']);
  });
});

describe('createMcpHandler (JSON-RPC surface)', () => {
  it('derives the invocation authority from the inbound Host header', async () => {
    const app = createApp();
    get(app, '/where', (ctx) => json(ctx, { origin: ctx.url.origin }));
    describeRoute(app, 'GET', '/where', { summary: 'Echo origin' });
    const handler = createMcpHandler(app);
    // A hand-built Request keeps its host header (no fetch on the wire) —
    // the synthesized tools/call request must answer the deployment host,
    // not a hardcoded localhost.
    const res = await handler(
      new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { host: 'api.example.com' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 30,
          method: 'tools/call',
          params: { name: 'get_where', arguments: {} },
        }),
      })
    );
    const body = (await res.json()) as { result: { content: { text: string }[] } };
    JSON.parse(body.result.content[0]?.text ?? '{}').should.deep.equal({
      origin: 'http://api.example.com',
    });
  });

  it('honors an https inbound URL and trust-proxy forwarded headers on tools/call', async () => {
    const app = createApp();
    use(app, trustProxy({ hops: 1 }));
    get(app, '/where', (ctx) => json(ctx, { origin: ctx.url.origin }));
    describeRoute(app, 'GET', '/where', { summary: 'Echo origin' });
    const handler = createMcpHandler(app);
    const callWhere = (url: string, headers: Record<string, string>) =>
      handler(
        new Request(url, {
          method: 'POST',
          headers: {
            ...headers,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 31,
            method: 'tools/call',
            params: { name: 'get_where', arguments: {} },
          }),
        })
      );

    const secure = await callWhere('https://api.example.com/mcp', { host: 'api.example.com' });
    const secureBody = (await secure.json()) as { result: { content: { text: string }[] } };
    JSON.parse(secureBody.result.content[0]?.text ?? '{}').should.deep.equal({
      origin: 'https://api.example.com',
    });

    const proxied = await callWhere('http://internal/mcp', {
      host: 'internal',
      'x-forwarded-proto': 'https',
      'x-forwarded-host': 'public.example',
    });
    const proxiedBody = (await proxied.json()) as { result: { content: { text: string }[] } };
    JSON.parse(proxiedBody.result.content[0]?.text ?? '{}').should.deep.equal({
      origin: 'https://public.example',
    });
  });

  it('answers initialize with an echoed supported version, capabilities and serverInfo', async () => {
    const handler = createMcpHandler(mcpApp());
    const res = await call(handler, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'c', version: '0' } },
    });
    res.status.should.equal(200);
    (res.headers.get('content-type') ?? '').should.equal('application/json');
    const body = (await res.json()) as {
      result: { protocolVersion: string; capabilities: { tools: object }; serverInfo: { name: string; version: string } };
    };
    body.result.protocolVersion.should.equal('2025-03-26');
    body.result.capabilities.should.deep.equal({ tools: {} });
    body.result.serverInfo.should.deep.equal({ name: 'Users API', version: '7.2.0' });
  });

  it('falls back to the latest supported version when the request asks for an unknown one', async () => {
    const handler = createMcpHandler(mcpApp());
    const res = await call(handler, {
      jsonrpc: '2.0',
      id: 'a',
      method: 'initialize',
      params: { protocolVersion: '1999-01-01' },
    });
    const body = (await res.json()) as { result: { protocolVersion: string } };
    body.result.protocolVersion.should.equal('2025-06-18');
  });

  it('honors the serverInfo option over the app meta', async () => {
    const handler = createMcpHandler(mcpApp(), {
      serverInfo: { name: 'custom', version: '9.9.9' },
    });
    const res = await call(handler, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    const body = (await res.json()) as { result: { serverInfo: { name: string; version: string } } };
    body.result.serverInfo.should.deep.equal({ name: 'custom', version: '9.9.9' });
  });

  it('answers notifications (no id) with 202 and an empty body', async () => {
    const handler = createMcpHandler(mcpApp());
    const res = await call(handler, {
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    });
    res.status.should.equal(202);
    (await res.text()).should.equal('');
  });

  it('lists tools with the manifest shape', async () => {
    const handler = createMcpHandler(mcpApp());
    const res = await call(handler, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
    const body = (await res.json()) as { result: { tools: { name: string }[] } };
    body.result.tools.map((tool) => tool.name).should.deep.equal([
      'get_users',
      'get_users__id',
      'post_users',
    ]);
  });

  it('round-trips a tool call through the real route', async () => {
    const handler = createMcpHandler(mcpApp());
    const res = await call(handler, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'get_users__id', arguments: { id: '7', verbose: 'true' } },
    });
    res.status.should.equal(200);
    const body = (await res.json()) as {
      result: { content: { type: string; text: string }[]; isError: boolean };
    };
    body.result.isError.should.equal(false);
    body.result.content.should.have.length(1);
    body.result.content[0]?.type.should.equal('text');
    JSON.parse(body.result.content[0]?.text ?? '{}').should.deep.equal({ id: '7', verbose: 'true' });
  });

  it('sends the flattened body arguments as JSON and reports the route status', async () => {
    const handler = createMcpHandler(mcpApp());
    const res = await call(handler, {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'post_users', arguments: { name: 'ada' } },
    });
    const body = (await res.json()) as { result: { content: { text: string }[]; isError: boolean } };
    body.result.isError.should.equal(false);
    JSON.parse(body.result.content[0]?.text ?? '{}').should.deep.equal({ created: 'ada' });
  });

  it('marks a route-answered 404 as isError', async () => {
    const handler = createMcpHandler(mcpApp());
    const res = await call(handler, {
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'get_users__id', arguments: { id: 'missing' } },
    });
    const body = (await res.json()) as { result: { content: { text: string }[]; isError: boolean } };
    body.result.isError.should.equal(true);
    JSON.parse(body.result.content[0]?.text ?? '{}').should.deep.equal({ error: 'user not found' });
  });

  it('answers an unknown tool with -32602', async () => {
    const handler = createMcpHandler(mcpApp());
    const res = await call(handler, {
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: { name: 'nope', arguments: {} },
    });
    const body = (await res.json()) as { error: { code: number; message: string } };
    body.error.code.should.equal(-32602);
    body.error.message.should.contain('Unknown tool');
  });

  it('answers a missing required path argument with -32602', async () => {
    const handler = createMcpHandler(mcpApp());
    const res = await call(handler, {
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: 'get_users__id', arguments: {} },
    });
    const body = (await res.json()) as { error: { code: number } };
    body.error.code.should.equal(-32602);
  });

  it('fills wildcard captures piecewise — slashes stay segment separators', async () => {
    const app = createApp();
    get(app, '/files/*path', (ctx) =>
      json(ctx, { pathname: ctx.url.pathname, path: ctx.params.path })
    );
    describeRoute(app, 'GET', '/files/*path', { summary: 'Fetch by path' });
    const handler = createMcpHandler(app);
    const res = await call(handler, {
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: { name: 'get_files__path', arguments: { path: 'a/b c' } },
    });
    const body = (await res.json()) as { result: { content: { text: string }[]; isError: boolean } };
    body.result.isError.should.equal(false);
    // The canonical URL shape is '/files/a/b%20c' (each piece encoded,
    // '/' a separator — s200/client's policy, now shared through
    // pattern-fill) instead of the packed '/files/a%2Fb%20c' the old
    // whole-value encode produced. The router decodes both spellings to
    // the same capture; the pathname echo pins the encoding itself.
    JSON.parse(body.result.content[0]?.text ?? '{}').should.deep.equal({
      pathname: '/files/a/b%20c',
      path: 'a/b c',
    });
  });

  it('answers an unknown method with -32601', async () => {
    const handler = createMcpHandler(mcpApp());
    const res = await call(handler, { jsonrpc: '2.0', id: 8, method: 'resources/list' });
    const body = (await res.json()) as { error: { code: number } };
    body.error.code.should.equal(-32601);
  });

  it('answers unreadable JSON with -32700 and a null id', async () => {
    const handler = createMcpHandler(mcpApp());
    const res = await call(handler, '{"jsonrpc":');
    res.status.should.equal(400);
    const body = (await res.json()) as { id: null; error: { code: number } };
    body.should.have.property('id', null);
    body.error.code.should.equal(-32700);
  });

  it('rejects batch arrays with -32600', async () => {
    const handler = createMcpHandler(mcpApp());
    const res = await call(handler, [{ jsonrpc: '2.0', id: 1, method: 'tools/list' }]);
    res.status.should.equal(400);
    const body = (await res.json()) as { error: { code: number; message: string } };
    body.error.code.should.equal(-32600);
    body.error.message.should.contain('2025-06-18');
  });

  it('answers non-POST requests with 405', async () => {
    const handler = createMcpHandler(mcpApp());
    const res = await handler(new Request('http://localhost/mcp', { method: 'GET' }));
    res.status.should.equal(405);
    (res.headers.get('allow') ?? '').should.equal('POST');
  });

  it('serves routes registered after the handler was created', async () => {
    const app = mcpApp();
    const handler = createMcpHandler(app);
    get(app, '/late', (ctx) => json(ctx, { late: true }));
    describeRoute(app, 'GET', '/late', { summary: 'Late route' });
    const res = await call(handler, {
      jsonrpc: '2.0',
      id: 9,
      method: 'tools/call',
      params: { name: 'get_late', arguments: {} },
    });
    const body = (await res.json()) as { result: { content: { text: string }[]; isError: boolean } };
    body.result.isError.should.equal(false);
    JSON.parse(body.result.content[0]?.text ?? '{}').should.deep.equal({ late: true });
  });
});

describe('createMcpHandler (mounted behind a route)', () => {
  it('works wired through post(app, …) with handle', async () => {
    const app = createApp();
    const mcpHandler = createMcpHandler(mcpApp(), { serverInfo: { name: 'inner', version: '1' } });
    post(app, '/mcp', (ctx) => mcpHandler(ctx.req));
    const res = await handle(
      app,
      new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
      })
    );
    res.status.should.equal(200);
    const body = (await res.json()) as { result: { serverInfo: { name: string } } };
    body.result.serverInfo.name.should.equal('inner');
  });
});
