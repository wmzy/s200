import { afterEach, describe, it, vi } from 'vitest';

afterEach(() => {
  vi.doUnmock('node:module');
  vi.resetModules();
});

describe('executor-child: resolution hook fallbacks', () => {
  it('is a no-op when the runtime has no registerHooks', async () => {
    vi.resetModules();
    vi.doMock('node:module', async (importOriginal) => ({
      ...(await importOriginal<Record<string, unknown>>()),
      registerHooks: undefined,
    }));
    const { installShardResolution } = await import('../src/executor-child');
    await installShardResolution();
  });

  it('retries failed resolutions with a .ts suffix and passes successful ones through', async () => {
    type Hooks = {
      resolve(
        specifier: string,
        context: unknown,
        nextResolve: (specifier: string, context?: unknown) => unknown
      ): unknown;
    };
    let installed: Hooks | undefined;
    vi.resetModules();
    vi.doMock('node:module', async (importOriginal) => ({
      ...(await importOriginal<Record<string, unknown>>()),
      registerHooks: (hooks: Hooks) => {
        installed = hooks;
      },
    }));
    const { installShardResolution } = await import('../src/executor-child');
    await installShardResolution();
    (installed === undefined).should.be.false;

    const seen: string[] = [];
    const fallback = installed!.resolve('./missing', {}, (specifier) => {
      seen.push(specifier);
      if (specifier.endsWith('.ts')) {
        return 'resolved-ts';
      }
      throw new Error('extensionless resolution failed');
    });
    (fallback as string).should.equal('resolved-ts');
    seen.should.deep.equal(['./missing', './missing.ts']);

    const direct = installed!.resolve('./direct.js', {}, (specifier) => {
      seen.push(specifier);
      return 'resolved-direct';
    });
    (direct as string).should.equal('resolved-direct');
    seen.should.deep.equal(['./missing', './missing.ts', './direct.js']);
  });
});
