// Generates ESM-flavored copies of the tsc declaration output:
// dist/types/*.d.ts -> dist/types/*.d.mts, with relative imports rewritten
// to explicit ".d.mts" specifiers. tsc emits extensionless relative imports
// ("from './types'"), which do not resolve under node16 ESM resolution, so
// the ".d.mts" tree shipped for the "import" condition (see package.json
// exports) needs extensioned specifiers. Verified by publint --strict and
// @arethetypeswrong/cli.
//
// The package root is `"type": "module"`, which makes plain `.d.ts` files
// ESM by default — but the `require` condition points at that tree as the
// CommonJS declarations. A nested manifest pins `dist/types` back to
// CommonJS: `.d.ts` resolves as CJS (extensionless imports included) while
// `.d.mts` stays ESM by extension. Without it publint and attw flag the
// require types as masquerading ESM.
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const dir = 'dist/types';
const files = readdirSync(dir).filter((f) => f.endsWith('.d.ts'));

for (const file of files) {
  const source = readFileSync(join(dir, file), 'utf8').replace(
    /(from\s+')(\.\/[^']+)'/g,
    (match, prefix, specifier) =>
      /\.[a-z]+$/.test(specifier) ? match : `${prefix}${specifier}.d.mts'`,
  );
  writeFileSync(join(dir, file.replace(/\.d\.ts$/, '.d.mts')), source);
}

writeFileSync(
  join(dir, 'package.json'),
  `${JSON.stringify({ type: 'commonjs' }, null, 2)}\n`,
);

console.log(`Generated ${files.length} .d.mts files in ${dir}`);
