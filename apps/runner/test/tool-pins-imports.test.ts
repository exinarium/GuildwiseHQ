import { describe, expect, it, vi } from 'vitest';

/**
 * The DevOps box tool pins take the Python cache setting from its own small module: loading them never loads the sandbox
 * environment module (and with it the toolchain modules), so a test that mocks a toolchain module still gets its mock.
 */

const loaded = vi.hoisted(() => ({ sandbox: false }));

vi.mock('../src/sandbox/sandbox.ts', async (orig) => {
  loaded.sandbox = true;
  return orig();
});

describe('the box tool pins', () => {
  it('do not load the sandbox environment module, and pin the Python cache into the box home', async () => {
    const { pycacheEnv } = await import('../src/sandbox/pycache-env.ts');
    await import('../src/box/tool-pins.ts');
    expect(loaded.sandbox).toBe(false);
    expect(pycacheEnv('/box/home')).toEqual({ PYTHONPYCACHEPREFIX: '/box/home/.cache/python-pycache' });
  });
});
