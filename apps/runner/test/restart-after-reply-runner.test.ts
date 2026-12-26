import { rmSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type Harness, startHarness } from './harness.ts';
import { cleanupTmp } from './helpers.ts';

cleanupTmp();

describe('runner stop ends the restart after the reply', () => {
  let h: Harness | undefined;
  afterEach(async () => {
    await h?.stop();
    h = undefined;
  });

  it('a restart asked for before Runner.stop() is never carried out after it, also when the data folder is removed', async () => {
    const queue: Array<() => void> = [];
    let t = 0;
    const requestRestart = vi.fn();
    const harness = await startHarness(
      {},
      {
        requestRestart,
        restartTiming: { later: (fn) => void queue.push(fn), now: () => t, pollMs: 1000 },
      },
    );
    harness.runner.restartAfterReply.request('chat-1', 'new tools');
    harness.runner.restartAfterReply.turnFinished('chat-1', 'frame-1');
    expect(queue.length).toBeGreaterThan(0); // the first poll is queued, not run
    await harness.stop();
    rmSync(harness.dataDir, { recursive: true, force: true });
    t = 15 * 60_000; // past the longest wait
    expect(() => {
      for (let i = 0; i < 20 && queue.length > 0; i++) queue.shift()?.();
    }).not.toThrow();
    expect(requestRestart).not.toHaveBeenCalled();
    expect(queue).toHaveLength(0); // no poll re-armed itself
  });

  it('the normal path: a restart asked for in a turn runs once the reply is out and the runner is idle', async () => {
    const queue: Array<() => void> = [];
    const requestRestart = vi.fn();
    h = await startHarness(
      {},
      { requestRestart, restartTiming: { later: (fn) => void queue.push(fn), pollMs: 1000 } },
    );
    h.runner.restartAfterReply.request('chat-1');
    // no frame: nothing to wait for in the outbox
    h.runner.restartAfterReply.turnFinished('chat-1');
    for (let i = 0; i < 20 && queue.length > 0 && requestRestart.mock.calls.length === 0; i++)
      queue.shift()?.();
    expect(requestRestart).toHaveBeenCalledTimes(1);
  });
});
