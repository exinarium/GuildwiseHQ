import { afterEach, describe, expect, it } from 'vitest';
import { devopsWriteProblem, resetDevopsWriteCheck } from '../src/box/devops-write-check.ts';
import { WriteCheckQueue } from '../src/sandbox/box-write-check.ts';
import type { WriteProbeResult } from '../src/sandbox/write-probe.ts';
import { type Harness, startHarness } from './harness.ts';
import { cleanupTmp, waitUntil } from './helpers.ts';

describe('runner: the box write checks', () => {
  let h: Harness | undefined;
  afterEach(async () => {
    await h?.stop();
    h = undefined;
    resetDevopsWriteCheck();
    cleanupTmp();
  });

  it('open with the first status report; a DevOps box finding then refuses the DevOps box', async () => {
    const queue = new WriteCheckQueue();
    const probed: string[] = [];
    h = await startHarness(
      {},
      {
        platform: 'linux',
        writeCheckQueue: queue,
        devopsBoxReady: () => '0.11.0',
        devopsWriteProbe: async (i): Promise<WriteProbeResult> => {
          probed.push(i.version);
          return {
            state: 'leaked',
            wrote: ['/opt'],
            runtime: 'DevOps jobs',
            version: i.version,
            mode: 'inner',
            checkedAt: 'x',
          };
        },
      },
    );
    expect(h.server.helloCount).toBeGreaterThan(0);
    await waitUntil(() => probed.length > 0, 10_000, 'the DevOps box check');
    expect(queue.isOpen()).toBe(true);
    expect(probed).toEqual(['0.11.0']);
    await waitUntil(() => devopsWriteProblem() !== null, 10_000, 'the DevOps finding');
    expect(devopsWriteProblem()).toContain('DevOps jobs (bubblewrap 0.11.0)');
  });

  it('no DevOps box here: no check runs', async () => {
    const queue = new WriteCheckQueue();
    let calls = 0;
    h = await startHarness(
      {},
      {
        platform: 'linux',
        writeCheckQueue: queue,
        devopsBoxReady: () => null,
        devopsWriteProbe: async () => {
          calls += 1;
          return { state: 'contained', checkedAt: 'x' };
        },
      },
    );
    await waitUntil(() => queue.isOpen(), 10_000, 'the queue opens');
    expect(calls).toBe(0);
    expect(devopsWriteProblem()).toBeNull();
  });
});
