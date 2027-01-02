import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { writeBoxToolPins } from '../src/box/tool-pins.ts';
import { CACHE_ENV_KEYS, pycacheEnv, sandboxEnv } from '../src/sandbox/sandbox.ts';

const dirs: string[] = [];
const tmp = (p: string) => {
  const d = mkdtempSync(join(tmpdir(), p));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function python(): string | null {
  for (const bin of ['python3', 'python']) {
    try {
      execFileSync(bin, ['-c', 'import sys; assert sys.version_info >= (3, 8)'], { stdio: 'ignore' });
      return bin;
    } catch {
      // next
    }
  }
  return null;
}

describe('compiled Python files stay out of the tool folder', () => {
  it('every sandboxed session env points them into the agent own home', () => {
    const sb = {
      home: '/agents/a1/home',
      configDir: '/agents/a1/claude',
      scratch: '/agents/a1/scratch',
      tmp: '/tmp/a1',
      cacheRoot: '/cache',
    };
    const env = sandboxEnv(sb as Parameters<typeof sandboxEnv>[0], '/nonexistent-home');
    expect(env.PYTHONPYCACHEPREFIX).toBe('/agents/a1/home/.cache/python-pycache');
    // never the shared cache
    expect(env.PYTHONPYCACHEPREFIX?.startsWith('/cache')).toBe(false);
    // not a shared-cache key: the unsandboxed DevOps env keeps it (it points into the agent's own home)
    expect(CACHE_ENV_KEYS).not.toContain('PYTHONPYCACHEPREFIX');
  });

  it('the DevOps box env points them into the box home', () => {
    const roDir = tmp('aom-pins-');
    const env = writeBoxToolPins({ roDir, boxHome: '/box/home' } as Parameters<typeof writeBoxToolPins>[0]);
    expect(env.PYTHONPYCACHEPREFIX).toBe(pycacheEnv('/box/home').PYTHONPYCACHEPREFIX);
  });

  const py = python();
  it.skipIf(!py)('a module imported with the variable set leaves no __pycache__ next to it', () => {
    const tools = tmp('aom-tools-');
    const home = tmp('aom-home-');
    mkdirSync(join(tools, 'lib'));
    writeFileSync(join(tools, 'lib', 'pinned_mod.py'), 'VALUE = 42\n');
    const out = execFileSync(py as string, ['-c', 'import pinned_mod; print(pinned_mod.VALUE)'], {
      env: { PATH: process.env.PATH ?? '', PYTHONPATH: join(tools, 'lib'), ...pycacheEnv(home) },
      encoding: 'utf8',
    });
    expect(out.trim()).toBe('42');
    expect(readdirSync(join(tools, 'lib'))).toEqual(['pinned_mod.py']);
    expect(existsSync(join(home, '.cache', 'python-pycache'))).toBe(true);
  });
});
