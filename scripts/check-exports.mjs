#!/usr/bin/env node
/**
 * Package-exports consistency gate.
 *
 * The published entry surface lives in three places that must agree:
 * `package.json` `exports`, the Vite lib entries in `vite.config.mts`, and
 * the source files under `src/`. This check enforces the one-entry-per-
 * battery convention before publint/attw run on the built artifacts:
 *
 * - every Vite entry (except the bin-only `cli` entry) has a matching
 *   `package.json` export whose key is `./<src name>` (with `/` replaced
 *   by `-`, and `.` for `index`), and vice versa;
 * - every export carries exactly `import`/`require`, each with exactly
 *   `types` and `default` pointing at the conventional dist paths;
 * - top-level `main` / `module` / `types` mirror the root export, and the
 *   `bin.s200` entry points at the built `cli` bundle;
 * - every Vite entry names an existing `src/<entry>.ts` file.
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const errors = [];

const pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'));
const viteSource = readFileSync(resolve(root, 'vite.config.mts'), 'utf8');

/** Parses the `entry: { ... }` map in vite.config.mts. */
function parseViteEntries(source) {
  const anchor = source.indexOf('entry: {');
  if (anchor === -1) {
    throw new Error('vite.config.mts: `entry: {` block not found');
  }
  let depth = 0;
  let start = -1;
  let end = -1;
  for (let i = anchor + 'entry:'.length; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '{') {
      depth += 1;
      if (start === -1) {
        start = i + 1;
      }
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        end = i;
        break;
      }
    }
  }
  if (start === -1 || end === -1) {
    throw new Error('vite.config.mts: unterminated `entry: {` block');
  }
  const block = source.slice(start, end);
  const entries = new Map();
  for (const rawLine of block.split('\n')) {
    const line = rawLine.trim();
    if (line === '' || line.startsWith('//') || line.startsWith('/*')) {
      continue;
    }
    const match =
      /^(?:'([^']+)'|"([^"]+)"|([A-Za-z_$][\w$]*))\s*:\s*resolve\(\s*dirname\s*,\s*(['"])([^'"]+)\4\s*\),?$/.exec(
        line
      );
    if (!match) {
      errors.push(`vite.config.mts: unrecognized entry line: ${line}`);
      continue;
    }
    const key = match[1] ?? match[2] ?? match[3];
    const src = match[5];
    if (entries.has(key)) {
      errors.push(`vite.config.mts: duplicate entry key '${key}'`);
    }
    entries.set(key, src);
  }
  return entries;
}

/** The Vite entry key for an export subpath: `.` -> index, ./a/b -> a-b. */
function entryKeyForExport(exportKey) {
  if (exportKey === '.') {
    return 'index';
  }
  return exportKey.replace(/^\.\//, '').replaceAll('/', '-');
}

let viteEntries;
try {
  viteEntries = parseViteEntries(viteSource);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}

for (const [key, src] of viteEntries) {
  if (src !== `src/${key}.ts`) {
    errors.push(
      `vite.config.mts: entry '${key}' points at '${src}' (expected 'src/${key}.ts')`
    );
  }
  if (!existsSync(resolve(root, src))) {
    errors.push(`vite.config.mts: entry '${key}' source '${src}' does not exist`);
  }
}

const exportsMap = pkg.exports;
if (exportsMap === null || typeof exportsMap !== 'object' || Array.isArray(exportsMap)) {
  errors.push('package.json: `exports` must be an object');
  process.exit(1);
}

const seenExportEntries = new Set();
for (const [exportKey, target] of Object.entries(exportsMap)) {
  if (exportKey !== '.' && !exportKey.startsWith('./')) {
    errors.push(`package.json exports: invalid subpath key '${exportKey}'`);
    continue;
  }
  const entryKey = entryKeyForExport(exportKey);
  seenExportEntries.add(entryKey);
  if (!viteEntries.has(entryKey)) {
    errors.push(
      `package.json exports: '${exportKey}' has no matching vite.config.mts entry '${entryKey}'`
    );
  }
  if (entryKey === 'cli') {
    errors.push(`package.json exports: bin-only entry './cli' must not be exported`);
  }
  if (target === null || typeof target !== 'object' || Array.isArray(target)) {
    errors.push(`package.json exports['${exportKey}']: must be an import/require map`);
    continue;
  }
  const conditions = Object.keys(target).sort().join(',');
  if (conditions !== 'import,require') {
    errors.push(
      `package.json exports['${exportKey}']: expected exactly import/require (got ${conditions || 'none'})`
    );
  }
  const expected = {
    import: {
      types: `./dist/types/${entryKey}.d.mts`,
      default: `./dist/${entryKey}.mjs`,
    },
    require: {
      types: `./dist/types/${entryKey}.d.ts`,
      default: `./dist/${entryKey}.cjs`,
    },
  };
  for (const [condition, expectedTargets] of Object.entries(expected)) {
    const value = target[condition];
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      errors.push(
        `package.json exports['${exportKey}'].${condition}: must be a types/default map`
      );
      continue;
    }
    const keys = Object.keys(value).sort().join(',');
    if (keys !== 'default,types') {
      errors.push(
        `package.json exports['${exportKey}'].${condition}: expected exactly types/default (got ${keys || 'none'})`
      );
    }
    for (const [field, expectedPath] of Object.entries(expectedTargets)) {
      if (value[field] !== expectedPath) {
        errors.push(
          `package.json exports['${exportKey}'].${condition}.${field}: ` +
            `expected '${expectedPath}', got '${String(value[field])}'`
        );
      }
    }
  }
}

for (const [key, src] of viteEntries) {
  if (key === 'cli') {
    // Bin-only entry (`s200 dev`): must have a bin entry and no export.
    if (typeof pkg.bin?.s200 !== 'string') {
      errors.push('package.json bin: missing s200 bin entry for the cli build');
    }
    continue;
  }
  if (!seenExportEntries.has(key)) {
    errors.push(
      `package.json exports: vite.config.mts entry '${key}' (${src}) is missing from exports`
    );
  }
}

/** Dist paths compare with or without the conventional `./` prefix. */
function normalizeDistPath(path) {
  return typeof path === 'string' ? path.replace(/^\.\//, '') : path;
}

const rootExport = exportsMap['.'];
if (
  normalizeDistPath(rootExport?.require?.default) !== normalizeDistPath(pkg.main)
) {
  errors.push(
    `package.json main: expected root require default '${rootExport?.require?.default}', got '${pkg.main}'`
  );
}
if (
  normalizeDistPath(rootExport?.import?.default) !== normalizeDistPath(pkg.module)
) {
  errors.push(
    `package.json module: expected root import default '${rootExport?.import?.default}', got '${pkg.module}'`
  );
}
if (
  normalizeDistPath(rootExport?.require?.types) !== normalizeDistPath(pkg.types)
) {
  errors.push(
    `package.json types: expected root require types '${rootExport?.require?.types}', got '${pkg.types}'`
  );
}
if (pkg.bin?.s200 !== 'dist/cli.mjs') {
  errors.push(`package.json bin.s200: expected 'dist/cli.mjs', got '${String(pkg.bin?.s200)}'`);
}

if (errors.length > 0) {
  for (const error of errors) {
    console.error(error);
  }
  console.error(`\nexports consistency FAILED: ${errors.length} issue(s)`);
  process.exit(1);
}

const exportCount = Object.keys(exportsMap).length;
console.log(
  `exports OK: ${exportCount} exports match ${viteEntries.size} vite entries ` +
    `(${viteEntries.size - 1} exported + cli bin)`
);
