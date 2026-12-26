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
