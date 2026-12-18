# Request Intake (`s200/validate`, `s200/query`, `s200/accepts`, `s200/multipart`, `s200/upload`)

Validation gates, typed query parsing, content negotiation, and multipart handling.

## Validate (`s200/validate`)

Wraps any injected parse function as a **gate middleware**; the parsed value lands on `ctx.state.validated`. Zero-dependency: bring a hand-rolled check (or a library's `.parse`) — s200 only calls it.

```ts
post(app, '/articles', jsonBody(ArticleSchema.parse), (ctx) => {
  json(ctx, { saved: ctx.state.validated });
});
```

| Function | Meaning |
| --- | --- |
| `validate(parse, options?)` | Gate over a plain parse function `(ctx) => unknown` — it receives the whole context, so it can read the method, headers, or a manually-parsed body itself; a thrown value rejects the chain unchanged (the app's error path decides the status) |
| `jsonBody<S>(schema)` | Gate over a JSON-body schema — a parse function **or** a Standard Schema value (anything with `~standard`) |
| `validateParams<S>(schema)` | Gate over the route's captured path params (`ctx.params`) — the params twin of `queryParams`: a Standard Schema runs over the whole params record (same 422 issues envelope as `jsonBody`), a parse function `(params: Q) => T` decides its own failure mode; the schema's parsed output lands on `ctx.state.validated`, its input brands the route's `in` channel as `{ params }` |
| `validateHeaders<S>(schema)` | The runtime header gate — `requiresHeaders`' enforcement twin: a Standard Schema or parse function over the lowercased `HeaderRecord` `parseHeaders` produces; same 422 envelope, and the brand rides the same `{ headers }` channel so `s200/client` types (and demands) `init.headers` |
| `parseHeaders(ctx)` | Request headers → `HeaderRecord` (`Record<string, string>`): names lowercased by the platform, repeated headers comma-joined exactly like `headers.get(name)` |
| `requiresHeaders<K>(...keys)` | Declares the request headers a route reads — a pure pass-through gate in the `throws` mold: nothing is checked, the keys just ride the route's `in` channel so `s200/client` demands them as `init.headers` (a record with every key required). Enforcement is middleware's job — `validateHeaders` (or `validate(parse)`) reading `ctx.req.headers` is the runtime twin |
| `bodyShape<T>()` | Declares the structured body type a route reads (`bodyShape<FormData>()` on an upload route, `bodyShape<Blob>()` on a binary one) — same declaration-only mold; `s200/client` types (and demands) `init.body` as exactly `T` and encodes it from the runtime value: a plain object/array is JSON-stringified with a default `content-type: application/json`, while `FormData`/`Blob`/streams ride to fetch untouched. Runtime reading stays with the handler (`streamForm`, `uploadForm`, or the raw `ctx.req.body`) |
| `standardValidate(schema, data)` | The raw Standard Schema call: `validate()` → `{ value }` or `{ issues }`; empty `issues` counts as success |
| `validationError(scope, issues)` | The 422 every validation gate throws (shared with `withRouteValidation` from `s200/openapi`): the body's `error` key keeps the first issue's summary — scope-qualified (`'body.items.2.name: …'`) when `scope` names the request location, the raw first message otherwise — and `issues` carries the full list |
| `formatIssuePath(path)` | Issue path array → string: object keys dotted, array indices bracketed (`['user', 'tags', 0]` → `'user.tags[0]'`); a missing or empty path formats as `''` |
| `isStandardSchema(value)` | Structural `~standard` predicate |

`ValidateOptions`: `{ key?: string }` — `ctx.state` slot for the parsed value, default `'validated'`.

### The Standard Schema channel

```ts
type StandardSchemaV1 = { '~standard': { version: 1; vendor: string; validate(value: unknown): StandardResult } };
type StandardSchema<T = unknown> = StandardSchemaV1 & { types?: { input: unknown; output: T } };
type StandardIssue = { message: string; path?: readonly PropertyKey[] };
type StandardResult = { value?: unknown; issues?: readonly StandardIssue[] };
type ReportedIssue = { path: string; message: string };   // the 422 body's issue entry
type InputOf<S> = …;   // schema.types.input
type OutputOf<S> = …;  // schema.types.output
```

The phantom `types` prop types both sides for free: `jsonBody(schema)` demands and types the client's `init.body` (the input side, so transforming schemas are honest end to end), while `types.output` is what lands on `ctx.state.validated`. On failure the gate answers `422` with every issue — `error` keeps the first message (the compat key) and `issues` carries the full list with formatted paths:

```json
{
  "error": "expected string",
  "issues": [
    { "path": "user.name", "message": "expected string" },
    { "path": "user.tags[0]", "message": "expected integer" }
  ]
}
```

Success paths carry no `issues` key anywhere. `queryParams`, `validateParams`, and `validateHeaders` reject the same way; `withRouteValidation` (see [OpenAPI](/api/openapi)) qualifies each path with its request location (`body.…` / `query.…` / `params.…`) via the same `validationError` builder.

With the params and headers gates, every request location has a runtime gate: body (`jsonBody`), query (`queryParams`), path params (`validateParams`), headers (`validateHeaders`) — one dual-flavor pattern (Standard Schema or parse function), one 422 envelope:

```ts
get(app, '/users/:id', validateParams(IdSchema), (ctx) => {
  json(ctx, { id: ctx.state.validated.id });   // the schema's parsed output
});
get(app, '/me', validateHeaders(AuthSchema), (ctx) => { … });   // same, over parseHeaders(ctx)
```

Values are seen verbatim — path params and headers live in the string domain, so coercion (`Number(params.id)`) is the parse flavor's job. On the caller's side the `_in` brands ride the route log: `validateHeaders` demands its declared headers as `init.headers` on `s200/client` (exactly `requiresHeaders`' channel), and `validateParams` records the declared params read beside the pattern's own path args.

| Type | Meaning |
| --- | --- |
| `ParamsInput` | The read shapes a `validateParams` callback may declare (the params record, or any narrower read with optional keys) |
| `HeaderRecord` | `Record<string, string>` — what `parseHeaders` produces |
| `HeadersInput` | The read shapes a `validateHeaders` callback may declare (the header record, or any narrower read with optional keys) |

## Query (`s200/query`)

The query-string twin of `validate`:

```ts
get(app, '/list', queryParams((q) => ({
  page: Number(q.page ?? 1),
  tags: q.tag ?? [],                    // repeated ?tag=a&tag=b → ['a','b']
})), (ctx) => json(ctx, ctx.state.validated));
```

| Function | Meaning |
| --- | --- |
| `parseQuery(ctx)` | Query string → `QueryRecord` (null-prototype object; repeated keys collect into `string[]`) |
| `queryParams<S>(schema)` | Gate over a Standard Schema — the query twin of `jsonBody` |
| `queryParams<Q, T>(read)` | Gate over a plain read function `(query: Q) => T` |

| Type | Meaning |
| --- | --- |
| `QueryRecord` | `Record<string, string \| string[]>` |
| `QueryInput` | The read shapes a `queryParams` callback may declare (values, numbers, booleans, arrays, optional keys) |
| `QueryParamsOptions` | `{ key?: string }` — `ctx.state` slot, default `'validated'` |

## Accepts (`s200/accepts`)

RFC 9110 content negotiation over `Accept` / `Accept-Encoding` / `Accept-Language` — q-values, wildcards, prefix ranges, and the §12.4.2 precedence (a more specific range overrides a wildcard, including a specific q=0 ban):

```ts
const want = accepts(ctx);
const type = want.type(['application/json', 'text/html']) ?? 'application/json';
```

`Accepts` (the return of `accepts(ctx)`):

| Method | Meaning |
| --- | --- |
| `type(candidates)` | Best media-type match, or `undefined` |
| `encoding(candidates)` | Best `Accept-Encoding` match |
| `language(candidates)` | Best `Accept-Language` match |

## Multipart (`s200/multipart`)

Incremental `multipart/form-data` parsing — the whole body is **never** buffered; each part is handed to `onPart` the moment its closing boundary is seen:

```ts
import { streamForm } from 's200/multipart';
await streamForm(ctx, (part) => { /* part.name, part.data, … */ });
// streamForm(ctx, onPart, options?) — options.limit budgets the whole body
// (default 16 MiB; Infinity lifts it);
// maxParts (default 256) and maxPartSize (default 8 MiB) bound the form
```

`FormPart`: `{ name: string; filename?: string; contentType?: string; data: Uint8Array }` — binary-safe, byte-exact.

Memory is bounded per part, not per body: one part's bytes accumulate until its delimiter arrives, plus a scan window across chunk edges. A part's header block is capped at 16 KiB and transport padding at 256 bytes; a body crossing either is rejected as malformed. The accumulation itself is capped mid-stream: `maxPartSize` (default 8 MiB) rejects an oversized part with a `413` `HttpError` while its bytes are still arriving (the part is never fully buffered), and `maxParts` (default 256) rejects a form of endless parts at the offending part's headers — the platform body is cancelled either way. `Number.POSITIVE_INFINITY` lifts either cap. The `limit` budget (default 16 MiB) rejects an oversized upload with a `413` while the body streams; an aborted `ctx.signal` surfaces as an `AbortError`; a second read of an already-streamed body rejects with a `409`.

## Upload (`s200/upload`)

`uploadForm` parses a multipart request over `streamForm` and walks every accepted file through an injected **sink** — s200 stays zero-dependency, the sink decides where the bytes land (disk, object storage, a hash):

```ts
import { uploadForm, safeFilename } from 's200/upload';
import { join } from 'node:path';
import { writeFile } from 'node:fs/promises';

const result = await uploadForm(
  ctx,
  // filenames are raw client input — sanitize before they meet a path
  (file) => writeFile(join(dir, safeFilename(file.filename)), file.data),   // the sink
  {
    limit: 10 * 1024 * 1024,          // total body budget (default 16 MiB), enforced while streaming
    maxFileSize: 5 * 1024 * 1024,     // per-file cap (413); files only, mid-stream only above the 8 MiB streaming floor
    maxFiles: 8,                        // file-part cap (413)
    accept: ['image/'],                 // content-type allowlist (415)
  }
);
// result: { files: UploadedFile[], fields: QueryRecord }
```

| Function | Meaning |
| --- | --- |
| `uploadForm(ctx, sink, options?)` | Parses, gates, and lands an upload; fields come back as text, files as buffered `UploadFile`s plus whatever id the sink returned |
| `safeFilename(name)` | Collapses a client filename to a safe basename: control characters (NUL included) stripped, `/` and `\` reduced to the last segment, edge dots/spaces trimmed (`../../etc/passwd` → `passwd`); an empty result (`../..`, `///`) returns the deterministic `'upload'` |

| Type | Meaning |
| --- | --- |
| `UploadFile` | `{ name, filename, contentType?, data: Uint8Array, size }` — one buffered file part |
| `UploadSink` | `(file: UploadFile) => Promise<string \| void> \| string \| void` — a returned string is reported as that file's `id`; a rejection aborts the whole upload |
| `UploadAccept` | `readonly string[]` (media-type prefixes) or `(part: FormPart) => boolean` |
| `UploadSniff` | `(head: Uint8Array, part: FormPart) => boolean \| Promise<boolean>` — the content-trust verdict on the first `sniffBytes` (default 512) of every file part; `false` rejects with a `415` |
| `UploadOptions` | `{ limit?, maxFileSize?, maxFiles?, maxParts?, accept?, sniff?, sniffBytes? }` — all optional; the gates the example above shows plus the sniff hook |
| `UploadedFile` | `{ name, filename, contentType?, size, id? }` |
| `UploadResult` | `{ files: readonly UploadedFile[]; fields: QueryRecord }` |

Gates: `accept` (415) and `maxFiles` (413) run at part delivery; `maxFileSize` caps FILE parts only — a file over the cap rejects with a `413` (naming the file and the limit) before the sink sees it, at part completion for a file below the 8 MiB streaming floor and mid-stream above it (the crossing byte rejects, the source is cancelled). Text fields are never bounded by it: they keep the total `limit` (default 16 MiB, `Infinity` lifts it) plus the stream's own 8 MiB per-part default. `maxParts` (default 256, fields included) rejects endless-part forms mid-stream the same way. Every rejection and any sink error abort the upload: the parse stops, the platform source is cancelled, the error bubbles. A part is the unit of buffering: each file sits fully in memory by the time the sink sees it — for truly huge files, use `streamForm` directly.

Content sniffing is an injection seam, not a feature: `sniff` receives the first `sniffBytes` (default 512) of every file part plus the part itself, and its verdict decides whether the declared Content-Type is trustworthy — `false` rejects with a `415` (gate order `accept` → `maxFiles` → `maxFileSize` → `sniff` → sink, so an allowlist miss never reaches the hook, and field parts are never sniffed). No magic tables ship — the classic signatures are a three-line predicate:

```ts
uploadForm(ctx, sink, {
  accept: ['image/'],
  sniff: (head, part) =>
    part.contentType === 'image/png'
      ? head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e
      : true,   // the verdict is entirely yours — zero built-in signatures
});
```

The head is a view into the part buffer (zero copies) — a file shorter than the window hands its whole body. A failed verdict aborts the upload exactly like the other gates: mid-stream, later parts never parsed, the platform source cancelled.

Filenames are raw client input: never splice one into a path unsanitized — an `../../etc/cron.d/x` upload would escape the target directory. `safeFilename` is the companion for exactly that: it strips control characters (NUL included), takes the basename across both `/` and `\`, trims edge dots and spaces (so `..`, win32 dot-aliases, and dotfiles like `.env` never land), keeps unicode letters/digits and common safe punctuation untouched, and falls back to `'upload'` when nothing survives. It deliberately does not cover Windows reserved device names (`CON`, `NUL`, `COM1`, …) or NTFS alternate data streams (`file.txt:ads` keeps its colon), and sets no length cap — enforce those in the sink if the target platform needs them.
