import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.ts'],
    exclude: ['test/setup.ts'],
    setupFiles: ['./test/setup.ts'],
    coverage: {
      provider: 'v8',
      reporter: ['text-summary', 'lcov'],
      // Floor just under the current full-suite baseline so a real coverage
      // drop fails CI while small Node/V8 mapping differences between CI
      // (Node 22) and local (Node 26) runs stay green.
      thresholds: {
        statements: 91,
        branches: 87,
        functions: 88,
        lines: 92,
      },
    },
  },
});
