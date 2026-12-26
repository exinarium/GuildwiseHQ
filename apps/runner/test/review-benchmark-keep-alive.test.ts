import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { runnerPaths } from '../src/paths.ts';
import { whileAlive } from '../src/review/benchmark/keep-alive.ts';
import { loadSet } from '../src/review/benchmark/manifest.ts';
import { runBenchmark } from '../src/review/benchmark/run.ts';
import { scriptedReviewer } from './helpers/scripted-reviewer.ts';
import { tmp } from './helpers.ts';

const MODULE = join(import.meta.dirname, '../src/review/benchmark/keep-alive.ts');

/** Runs a script in a fresh Node whose only pending work is an unref'd timer, as a review waiting on its model is. */
function run(wrapped: boolean) {
  const body = `const slow = () => new Promise((r) => { const t = setTimeout(() => r('done'), 300); t.unref(); });
    const { whileAlive } = await import(${JSON.stringify(MODULE)});
    const v = await ${wrapped ? 'whileAlive(slow)' : 'slow()'};
    console.log('result:' + v);`;
  return spawnSync(process.execPath, ['--input-type=module', '-e', body], {
    encoding: 'utf8',
    timeout: 20_000,
  });
}

describe('the benchmark waits for every review', () => {
  it('without the hold, Node exits silently while the review is pending', () => {
    const r = run(false);
    expect(r.status).toBe(13); // unsettled top-level await
    expect(r.stdout).not.toContain('result:');
  });

  it('with the hold, the run waits for the review and returns its result', () => {
    const r = run(true);
    expect(r.stdout).toContain('result:done');
    expect(r.status).toBe(0);
  });

  it('releases the hold when the work fails', async () => {
    await expect(whileAlive(() => Promise.reject(new Error('x')))).rejects.toThrow('x');
  });
});

describe('runBenchmark holds the process open for the whole run', () => {
  it('starts a referenced interval before the first review and clears it when the run ends', async () => {
    const set = loadSet(join(import.meta.dirname, '../../../benchmarks/review-defects'), {
      caseIds: ['clean-01'],
    });
    const held: unknown[] = [];
    const released: unknown[] = [];
    const realSet = globalThis.setInterval;
    const realClear = globalThis.clearInterval;
    const setSpy = vi.spyOn(globalThis, 'setInterval').mockImplementation(((...a: unknown[]) => {
      const h = (realSet as (...x: unknown[]) => ReturnType<typeof setInterval>)(...a);
      held.push(h);
      return h;
    }) as typeof setInterval);
    const clearSpy = vi.spyOn(globalThis, 'clearInterval').mockImplementation(((h: never) => {
      released.push(h);
      realClear(h);
    }) as typeof clearInterval);
    try {
      const base = tmp();
      await runBenchmark({
        set,
        models: [{ runtime: 'claude-code', model: 'sonnet' }],
        samples: 1,
        out: join(base, 'out'),
        paths: runnerPaths(join(base, 'runner')),
        adapters: new Map([['claude-code', scriptedReviewer(() => ({ findings: [] }))]]),
        sandboxState: () => ({ state: 'enforced', reason: 'test' }),
        timeoutMs: 20_000,
        partial: true,
      });
    } finally {
      setSpy.mockRestore();
      clearSpy.mockRestore();
    }
    expect(held.length).toBeGreaterThan(0);
    expect((held[0] as { hasRef(): boolean }).hasRef()).toBe(true); // a referenced timer keeps Node alive
    expect(released).toContain(held[0]);
  }, 120_000);
});
