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
        // Per-file floors for the modules that carry the most intricate
        // control flow (websocket origin gating, executor supervision and
        // relay fallback, lightweight Web API shims). Floors sit below the
        // local Node 26 baseline so Node 22 V8 branch mapping differences in
        // CI don't flake, while any real drop in these files fails the gate.
        'src/bun.ts': {
          perFile: true,
          statements: 95,
          branches: 95,
          functions: 95,
          lines: 95,
        },
        'src/websocket-bun.ts': {
          perFile: true,
          statements: 95,
          branches: 95,
          functions: 95,
          lines: 95,
        },
        'src/self-url.ts': {
          perFile: true,
          statements: 95,
          branches: 95,
          functions: 95,
          lines: 95,
        },
        'src/light.ts': {
          perFile: true,
          statements: 95,
          branches: 90,
          functions: 95,
          lines: 95,
        },
        'src/executor-child.ts': {
          perFile: true,
          statements: 90,
          branches: 75,
          functions: 90,
          lines: 90,
        },
        'src/executor.ts': {
          perFile: true,
          statements: 88,
          branches: 80,
          functions: 85,
          lines: 90,
        },
      },
    },
  },
});
