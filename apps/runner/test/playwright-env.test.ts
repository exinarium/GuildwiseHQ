import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { depsBoxPlan, recipeBoxPlan, toolBoxExecutor } from '../src/box/tool-box.ts';
import { testerBrowserNote, testerShiftEnv } from '../src/sandbox/test-services.ts';
import type { ExecOptions, Executor } from '../src/toolchain/exec.ts';
import { detectToolchains } from '../src/toolchain/registry.ts';
import { cleanupTmp, tmp } from './helpers.ts';

cleanupTmp();

const CACHE = '/home/u/.local/share/guildwise/toolchains/playwright-browsers';

describe('PLAYWRIGHT_BROWSERS_PATH in a tester shift', () => {
  const base = { autoBridged: false, tmp: '/tmp/agent', binDir: '/bin' };

  it('a tester gets the shared cache', () => {
    expect(testerShiftEnv({ ...base, isTester: true, browsersPath: CACHE }).PLAYWRIGHT_BROWSERS_PATH).toBe(
      CACHE,
    );
  });

  it('a tester without a readable cache gets none, and everyone else gets nothing at all', () => {
    expect(testerShiftEnv({ ...base, isTester: true })).not.toHaveProperty('PLAYWRIGHT_BROWSERS_PATH');
    expect(testerShiftEnv({ ...base, isTester: false, browsersPath: CACHE })).toEqual({});
  });

  it('the note says where the browser comes from and not to ask DevOps', () => {
    const n = testerBrowserNote(CACHE);
    expect(n).toContain(CACHE);
    expect(n).toContain('do not ask DevOps');
  });
});

describe('PLAYWRIGHT_BROWSERS_PATH in the tool box', () => {
  function world(withCache: boolean) {
    const root = tmp('aom-pwbox-');
    const tc = join(root, 'toolchains');
    mkdirSync(tc, { recursive: true });
    if (withCache) mkdirSync(join(tc, 'playwright-browsers'));
    return { tc, home: join(root, 'home') };
  }
  const spy = () => {
    const calls: Array<{ opts?: ExecOptions }> = [];
    const base: Executor = {
      async run(_c, _a, opts) {
        calls.push({ opts });
        return { exitCode: 0, stdout: '', stderr: '' };
      },
    };
    return { base, calls };
  };

  it('both boxes carry the cache of a verified tool folder, and the executor puts it in the exact env', async () => {
    const { tc, home } = world(true);
    const cache = join(tc, 'playwright-browsers');
    const recipe = recipeBoxPlan([tc], tc, home);
    const deps = depsBoxPlan([tc], '/repo', home, tc);
    expect(recipe.browsersPath).toBe(cache);
    expect(deps.browsersPath).toBe(cache);
    const { base, calls } = spy();
    await toolBoxExecutor(base, deps).run('pnpm', ['exec', 'playwright', 'test']);
    expect(calls[0]?.opts?.env?.PLAYWRIGHT_BROWSERS_PATH).toBe(cache);
    expect(calls[0]?.opts?.exactEnv).toBe(true);
  });

  it('a tool folder that did not verify, or no cache yet: no variable', async () => {
    const a = world(true);
    expect(recipeBoxPlan([], a.tc, a.home).browsersPath).toBeUndefined();
    expect(depsBoxPlan([], '/repo', a.home, a.tc).browsersPath).toBeUndefined();
    const b = world(false);
    expect(recipeBoxPlan([b.tc], b.tc, b.home).browsersPath).toBeUndefined();
    const { base, calls } = spy();
    await toolBoxExecutor(base, depsBoxPlan([b.tc], '/repo', b.home, b.tc)).run('node', ['-v']);
    expect(calls[0]?.opts?.env).not.toHaveProperty('PLAYWRIGHT_BROWSERS_PATH');
  });
});

describe('the Guildwise tool folder entry', () => {
  it('counts when only the browser cache is there, so the sandbox can read it', () => {
    const home = tmp('aom-pwreg-');
    const gw = join(home, '.local', 'share', 'guildwise', 'toolchains');
    mkdirSync(gw, { recursive: true });
    expect(
      detectToolchains({ home, systemRoots: [], env: { PATH: '' } }).some((e) => e.name === 'guildwise'),
    ).toBe(false);
    mkdirSync(join(gw, 'playwright-browsers'));
    const e = detectToolchains({ home, systemRoots: [], env: { PATH: '' } }).find(
      (x) => x.name === 'guildwise',
    );
    expect(e?.readDirs).toContain(gw);
    expect(e?.env).toEqual({});
  });
});
