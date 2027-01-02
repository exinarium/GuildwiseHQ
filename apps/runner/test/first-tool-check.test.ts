import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FIRST_TOOL_CHECK_LIMIT_MS, FirstToolCheck } from '../src/box/first-tool-check.ts';
import { TreePins } from '../src/box/tool-box.ts';
import { ensurePolicyKey } from '../src/policy/integrity.ts';
import { cleanupTmp, tmp } from './helpers.ts';

afterEach(() => {
  vi.useRealTimers();
  cleanupTmp();
});

describe('FirstToolCheck', () => {
  beforeEach(() => vi.useFakeTimers());

  it('holds until the check finishes (slow check), then passes with no reason', async () => {
    let release!: () => void;
    const check = vi.fn(() => new Promise<void>((r) => (release = r)));
    const gate = new FirstToolCheck(check, { log: () => {} });
    let out: unknown = null;
    void gate.wait().then((o) => (out = o));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(out).toBeNull();
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(out).toEqual({ kind: 'done' });
    expect(gate.reason()).toBeNull();
  });

  it('eight waiters share one check and one result; a settled wait is immediate', async () => {
    const check = vi.fn(async () => {});
    const gate = new FirstToolCheck(check, { log: () => {} });
    const all = await Promise.all(Array.from({ length: 8 }, () => gate.wait()));
    expect(check).toHaveBeenCalledTimes(1);
    expect(new Set(all).size).toBe(1);
    await expect(gate.wait()).resolves.toEqual({ kind: 'done' });
  });

  it('releases at the limit, not before, with the timeout reason and one log line', async () => {
    const log = vi.fn();
    let release!: () => void;
    const gate = new FirstToolCheck(() => new Promise<void>((r) => (release = r)), { log });
    let out: unknown = null;
    void gate.wait().then((o) => (out = o));
    await vi.advanceTimersByTimeAsync(FIRST_TOOL_CHECK_LIMIT_MS - 1);
    expect(out).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(out).toEqual({ kind: 'timeout' });
    expect(gate.reason()).toBe('first tool-folder check timed out after 60 s');
    expect(log).toHaveBeenCalledTimes(1);
    // the check finishes late: later sessions follow today's rules
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(gate.reason()).toBeNull();
    expect(log).toHaveBeenCalledTimes(1);
  });

  it('a check that fails after the timeout replaces the timeout reason with the failure', async () => {
    let fail!: (e: Error) => void;
    const gate = new FirstToolCheck(() => new Promise<void>((_, rej) => (fail = rej)), { log: () => {} });
    await vi.advanceTimersByTimeAsync(FIRST_TOOL_CHECK_LIMIT_MS);
    expect(gate.reason()).toContain('timed out');
    fail(new Error('late'));
    await vi.advanceTimersByTimeAsync(0);
    expect(gate.reason()).toBe('first tool-folder check failed: late');
  });

  it('a failing check releases at once with the failure reason', async () => {
    const log = vi.fn();
    const gate = new FirstToolCheck(() => Promise.reject(new Error('disk gone')), { log });
    await expect(gate.wait()).resolves.toEqual({ kind: 'failed', reason: 'disk gone' });
    expect(gate.reason()).toBe('first tool-folder check failed: disk gone');
    expect(log).toHaveBeenCalledTimes(1);
  });

  it('a check that throws synchronously counts as failed', async () => {
    const gate = new FirstToolCheck(
      () => {
        throw new Error('boom');
      },
      { log: () => {} },
    );
    await expect(gate.wait()).resolves.toMatchObject({ kind: 'failed' });
  });

  it('a later verdict clears the reason, but not before the gate settled', async () => {
    const gate = new FirstToolCheck(() => Promise.reject(new Error('x')), { log: () => {} });
    await gate.wait();
    expect(gate.reason()).not.toBeNull();
    gate.noteVerdict();
    expect(gate.reason()).toBeNull();
  });
});

describe('TreePins.checked', () => {
  // pinning is refused inside an agent session: run these without the shift variables
  beforeEach(() => {
    vi.stubEnv('AOM_SHIFT_TOKEN', '');
    vi.stubEnv('AOM_SHIFT_ID', '');
  });
  afterEach(() => vi.unstubAllEnvs());

  function pins(over: { budgetBytes?: number } = {}): { pins: TreePins; root: string } {
    const root = join(tmp('aom-ftc-'), 'toolchains');
    mkdirSync(join(root, 'bin'), { recursive: true });
    writeFileSync(join(root, 'bin', 'tool'), 'x', { mode: 0o755 });
    symlinkSync('tool', join(root, 'bin', 'alias'));
    const dir = tmp('aom-ftc-policy-');
    ensurePolicyKey(dir);
    return { pins: new TreePins(dir, () => {}, { racyMs: 0, memoryCache: true, ...over }), root };
  }

  it('reads a cold folder to a verdict instead of pending', async () => {
    const { pins: p, root } = pins();
    writeFileSync(join(root, 'big.bin'), Buffer.alloc(64 * 1024, 1));
    p.pin([root]);
    const cold = new TreePins(p.policyDir, () => {}, { racyMs: 0, memoryCache: true, budgetBytes: 1024 });
    expect(cold.status(root).state).toBe('pending');
    cold.clearMemo();
    await expect(cold.checked(root)).resolves.toMatchObject({ state: 'ok' });
  });

  it('a changed folder is a verdict (changed), not a failure of the check', async () => {
    const { pins: p, root } = pins();
    p.pin([root]);
    writeFileSync(join(root, 'bin', 'tool'), 'y', { mode: 0o755 });
    p.clearMemo();
    await expect(p.checked(root)).resolves.toMatchObject({ state: 'changed' });
  });

  it('an absent folder answers at once', async () => {
    const { pins: p } = pins();
    await expect(p.checked(join(tmp('aom-ftc-none-'), 'nope'))).resolves.toEqual({ state: 'absent' });
  });
});

describe('FirstToolCheck.waitWhileReading (GWP-928)', () => {
  beforeEach(() => vi.useFakeTimers());

  /** A check the test releases, and a reader the test moves on (entries and bytes). */
  function slow() {
    let release!: () => void;
    let fail!: (e: Error) => void;
    const read = { entries: 0, bytes: 0 };
    const logs: string[] = [];
    const gate = new FirstToolCheck(
      () =>
        new Promise<void>((r, j) => {
          release = r;
          fail = j;
        }),
      { log: (m) => logs.push(m), progress: () => read },
    );
    return { gate, read, logs, release: () => release(), fail: (e: Error) => fail(e) };
  }

  /** Advances `ms` in steps of `step`, moving the reader after each step. */
  async function reading(read: { entries: number }, ms: number, step = 10_000): Promise<void> {
    for (let t = 0; t < ms; t += step) {
      await vi.advanceTimersByTimeAsync(step);
      read.entries += 100;
    }
  }

  it('keeps waiting past the limit while the check reads, then ends with its verdict', async () => {
    const s = slow();
    const onWaiting = vi.fn();
    const onProgress = vi.fn();
    let out: unknown = null;
    void s.gate.waitWhileReading({ onWaiting, onProgress }).then((o) => (out = o));
    await reading(s.read, 150_000);
    expect(out).toBeNull(); // not at 60 s, not at 120 s
    s.release();
    await vi.advanceTimersByTimeAsync(0);
    expect(out).toEqual({ kind: 'done' });
    expect(onWaiting).toHaveBeenCalledTimes(1);
    expect(onProgress).toHaveBeenCalled();
    expect(onProgress.mock.calls.at(-1)?.[0].entries).toBeGreaterThan(0);
    expect(s.gate.reason()).toBeNull();
  });

  it('ends with the timeout and the same reason once the check read nothing for the limit', async () => {
    const s = slow();
    let out: unknown = null;
    let at = 0;
    void s.gate.waitWhileReading().then((o) => {
      out = o;
      at = Date.now();
    });
    const t0 = Date.now();
    await reading(s.read, 30_000); // reads for 30 s, then stalls
    await vi.advanceTimersByTimeAsync(59_000);
    expect(out).toBeNull(); // 30 s + 59 s: not yet 60 s without progress
    await vi.advanceTimersByTimeAsync(2_000);
    expect(out).toEqual({ kind: 'timeout' });
    expect(at - t0).toBeGreaterThanOrEqual(90_000);
    expect(s.gate.reason()).toBe('first tool-folder check timed out after 60 s');
    expect(s.logs.filter((l) => l.includes('made no progress'))).toHaveLength(1);
  });

  it('a reader that never moves ends the wait at the limit, with toolchains off', async () => {
    const s = slow();
    let out: unknown = null;
    void s.gate.waitWhileReading().then((o) => (out = o));
    await vi.advanceTimersByTimeAsync(FIRST_TOOL_CHECK_LIMIT_MS - 2_000);
    expect(out).toBeNull();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(out).toEqual({ kind: 'timeout' });
    expect(s.gate.reason()).toContain('timed out after 60 s');
  });

  it('wait() (chats, Ada) still ends at the fixed limit while the check reads', async () => {
    const s = slow();
    let fixed: unknown = null;
    let reading2: unknown = null;
    void s.gate.wait().then((o) => (fixed = o));
    void s.gate.waitWhileReading().then((o) => (reading2 = o));
    await reading(s.read, 60_000);
    expect(fixed).toEqual({ kind: 'timeout' });
    expect(reading2).toBeNull();
    s.release();
    await vi.advanceTimersByTimeAsync(0);
    expect(reading2).toEqual({ kind: 'done' });
    expect(s.gate.reason()).toBeNull(); // the late verdict clears the reason, as today
  });

  it('an abort ends the wait at once, sets no reason and leaves no timer', async () => {
    const s = slow();
    const before = vi.getTimerCount();
    const ac = new AbortController();
    let out: unknown = null;
    const p = s.gate.waitWhileReading({ signal: ac.signal }).then((o) => (out = o));
    await reading(s.read, 20_000);
    expect(out).toBeNull();
    ac.abort();
    await p;
    expect(out).toEqual({ kind: 'cancelled' });
    expect(s.gate.reason()).toBeNull();
    expect(vi.getTimerCount()).toBe(before);
  });

  it('an aborted signal answers cancelled at once; a finished check answers its outcome at once', async () => {
    const s = slow();
    const ac = new AbortController();
    ac.abort();
    const onWaiting = vi.fn();
    await expect(s.gate.waitWhileReading({ signal: ac.signal, onWaiting })).resolves.toEqual({
      kind: 'cancelled',
    });
    s.release();
    await vi.advanceTimersByTimeAsync(0);
    await expect(s.gate.waitWhileReading({ onWaiting })).resolves.toEqual({ kind: 'done' });
    expect(onWaiting).not.toHaveBeenCalled();
  });

  it('a failing check ends the wait with the failure', async () => {
    const s = slow();
    let out: unknown = null;
    void s.gate.waitWhileReading().then((o) => (out = o));
    await reading(s.read, 70_000);
    s.fail(new Error('disk gone'));
    await vi.advanceTimersByTimeAsync(0);
    expect(out).toEqual({ kind: 'failed', reason: 'disk gone' });
    expect(s.gate.reason()).toBe('first tool-folder check failed: disk gone');
  });

  it('a waiter that joins after the limit without progress ends at once', async () => {
    const s = slow();
    await vi.advanceTimersByTimeAsync(FIRST_TOOL_CHECK_LIMIT_MS + 1_000);
    const onWaiting = vi.fn();
    await expect(s.gate.waitWhileReading({ onWaiting })).resolves.toEqual({ kind: 'timeout' });
    expect(onWaiting).not.toHaveBeenCalled();
  });

  it('bytes alone count as progress (one very large file)', async () => {
    const s = slow();
    let out: unknown = null;
    void s.gate.waitWhileReading().then((o) => (out = o));
    for (let t = 0; t < 180_000; t += 10_000) {
      await vi.advanceTimersByTimeAsync(10_000);
      s.read.bytes += 64 * 1024;
    }
    expect(out).toBeNull();
    s.release();
    await vi.advanceTimersByTimeAsync(0);
    expect(out).toEqual({ kind: 'done' });
  });

  it('without a progress source the idle limit is the fixed limit', async () => {
    const gate = new FirstToolCheck(() => new Promise<void>(() => {}), { log: () => {} });
    let out: unknown = null;
    void gate.waitWhileReading().then((o) => (out = o));
    await vi.advanceTimersByTimeAsync(FIRST_TOOL_CHECK_LIMIT_MS + 1_500);
    expect(out).toEqual({ kind: 'timeout' });
  });
});
