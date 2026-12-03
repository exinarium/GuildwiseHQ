import { describe, expect, it } from 'vitest';
import { realExecutor } from '../src/toolchain/exec.ts';

describe('realExecutor timeout', () => {
  it('reports timedOut when the command is killed at its timeout', async () => {
    const r = await realExecutor.run('sh', ['-c', 'exec sleep 30'], { timeoutMs: 300 });
    expect(r.timedOut).toBe(true);
    expect(r.exitCode).not.toBe(0);
  }, 15_000);
});
