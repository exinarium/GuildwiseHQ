import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { whileAlive } from '../src/review/benchmark/keep-alive.ts';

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
