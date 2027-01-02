import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CONFLICT_SUBMIT_WAIT_MS, type SettleOutcome, settleWithin } from '../src/shifts/supervisor.ts';

/** The bounded, abortable wait of a conflict shift's end for the report still in its checks before the move. */
describe('settleWithin', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const track = (p: Promise<SettleOutcome>) => {
    const box: { v?: SettleOutcome } = {};
    void p.then((v) => {
      box.v = v;
    });
    return box;
  };

  it('the bound is the checks before a move: submodules 2 + install 5 + safe fixes 2 + checks 6 = 15 minutes', () => {
    expect(CONFLICT_SUBMIT_WAIT_MS).toBe(15 * 60_000);
  });

  it('a promise that settles in time: settled', async () => {
    let resolve!: () => void;
    const p = new Promise<void>((r) => {
      resolve = r;
    });
    const out = track(settleWithin(p, CONFLICT_SUBMIT_WAIT_MS));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(out.v).toBeUndefined();
    resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(out.v).toEqual({ kind: 'settled' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a rejection is caught and returned, never thrown', async () => {
    const err = new Error('boom');
    const out = await settleWithin(Promise.reject(err), 1_000);
    expect(out).toEqual({ kind: 'rejected', error: err });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a promise that never settles: still waiting 1 ms before the bound, timeout at the bound', async () => {
    const out = track(settleWithin(new Promise(() => {}), CONFLICT_SUBMIT_WAIT_MS));
    await vi.advanceTimersByTimeAsync(CONFLICT_SUBMIT_WAIT_MS - 1);
    expect(out.v).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(out.v).toEqual({ kind: 'timeout' });
  });

  it('an abort while waiting ends the wait at once, without any time passing', async () => {
    const ac = new AbortController();
    const remove = vi.spyOn(ac.signal, 'removeEventListener');
    const out = track(settleWithin(new Promise(() => {}), CONFLICT_SUBMIT_WAIT_MS, ac.signal));
    await vi.advanceTimersByTimeAsync(0);
    expect(out.v).toBeUndefined();
    ac.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(out.v).toEqual({ kind: 'aborted' });
    expect(vi.getTimerCount()).toBe(0);
    expect(remove).toHaveBeenCalledWith('abort', expect.any(Function));
  });

  it('a signal already aborted returns at once', async () => {
    const ac = new AbortController();
    ac.abort();
    const out = await settleWithin(new Promise(() => {}), CONFLICT_SUBMIT_WAIT_MS, ac.signal);
    expect(out).toEqual({ kind: 'aborted' });
    expect(vi.getTimerCount()).toBe(0);
  });
});
