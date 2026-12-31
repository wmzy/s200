import { pathToFileURL } from 'node:url';

import { describe, it } from 'vitest';

import { selfPathOf, selfUrlOf } from '../src/self-url';

describe('self-url', () => {
  it('prefers the ESM URL unless a CJS filename is provided', () => {
    selfUrlOf(undefined, 'file:///pkg/dist/index.mjs').should.equal(
      'file:///pkg/dist/index.mjs'
    );
    selfUrlOf('/pkg/dist/index.cjs', 'file:///pkg/dist/index.mjs').should.equal(
      pathToFileURL('/pkg/dist/index.cjs').href
    );
  });

  it('derives the path from the CJS filename or the flattened ESM URL', () => {
    selfPathOf(undefined, 'file:///pkg/dist/index.mjs').should.equal(
      '/pkg/dist/index.mjs'
    );
    selfPathOf('/pkg/dist/index.cjs', 'file:///pkg/dist/index.mjs').should.equal(
      '/pkg/dist/index.cjs'
    );
  });
});
