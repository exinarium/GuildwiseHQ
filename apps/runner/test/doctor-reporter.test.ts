import { PROTOCOL_VERSION, PreflightReportMsgSchema } from '@aom/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PREFLIGHT_FIRST_DELAY_MS,
  PREFLIGHT_INTERVAL_MS,
  PreflightReporter,
} from '../src/doctor/reporter.ts';
import { buildReport, renderJson } from '../src/doctor/run.ts';
import type { Evaluated } from '../src/doctor/types.ts';

const report = {
  version: 1 as const,
  checks: [{ id: 'sandbox', title: 'Sandbox', detail: 'Ready.', state: 'ok' as const }],
};

describe('preflight reporter', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('sends the first report a minute after welcome, then every six hours', async () => {
    const send = vi.fn();
    const r = new PreflightReporter({
      evaluate: async () => report,
      send,
      now: () => new Date('2026-12-16T10:00:00Z'),
    });
    r.schedule();
    await vi.advanceTimersByTimeAsync(PREFLIGHT_FIRST_DELAY_MS - 1);
    expect(send).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]?.[0]).toMatchObject({ version: 1, checkedAt: '2026-12-16T10:00:00.000Z' });
    await vi.advanceTimersByTimeAsync(PREFLIGHT_INTERVAL_MS);
    expect(send).toHaveBeenCalledTimes(2);
    r.stop();
    await vi.advanceTimersByTimeAsync(PREFLIGHT_INTERVAL_MS * 2);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('a second ask on the same pairing joins the running evaluation', async () => {
    let resolve!: (r: typeof report) => void;
    const evaluate = vi.fn(() => new Promise<typeof report>((res) => (resolve = res)));
    const send = vi.fn();
    const a = new PreflightReporter({ evaluate, send });
    const both = Promise.all([a.runOnce(), a.runOnce()]);
    await vi.advanceTimersByTimeAsync(0);
    resolve(report);
    expect(await both).toEqual([true, true]);
    expect(evaluate).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('two pairings each send their own report, one evaluation at a time', async () => {
    const reportOf = (detail: string) => ({ ...report, checks: [{ ...report.checks[0]!, detail }] });
    let active = 0;
    let most = 0;
    const evaluateFor = (detail: string) =>
      vi.fn(async () => {
        active += 1;
        most = Math.max(most, active);
        await new Promise((res) => setTimeout(res, 10));
        active -= 1;
        return reportOf(detail);
      });
    const evalA = evaluateFor('Pairing A.');
    const evalB = evaluateFor('Pairing B.');
    const sendA = vi.fn();
    const sendB = vi.fn();
    const a = new PreflightReporter({ evaluate: evalA, send: sendA });
    const b = new PreflightReporter({ evaluate: evalB, send: sendB });
    const both = Promise.all([a.runOnce(), b.runOnce()]);
    await vi.advanceTimersByTimeAsync(50);
    expect(await both).toEqual([true, true]);
    expect(evalA).toHaveBeenCalledTimes(1);
    expect(evalB).toHaveBeenCalledTimes(1);
    expect(most).toBe(1);
    expect(sendA.mock.calls[0]?.[0].checks[0].detail).toBe('Pairing A.');
    expect(sendB.mock.calls[0]?.[0].checks[0].detail).toBe('Pairing B.');
  });

  it('a failed evaluation does not block the next pairing', async () => {
    const a = new PreflightReporter({
      evaluate: async () => Promise.reject(new Error('boom')),
      send: vi.fn(),
    });
    const sendB = vi.fn();
    const b = new PreflightReporter({ evaluate: async () => report, send: sendB });
    expect(await Promise.all([a.runOnce(), b.runOnce()])).toEqual([false, true]);
    expect(sendB).toHaveBeenCalledTimes(1);
  });

  it('never throws when the checks fail', async () => {
    const warn = vi.fn();
    const r = new PreflightReporter({
      evaluate: async () => Promise.reject(new Error('boom')),
      send: vi.fn(),
      log: { warn },
    });
    expect(await r.runOnce()).toBe(false);
    expect(warn).toHaveBeenCalled();
  });
});

describe('the report sent to the server', () => {
  const evals = [
    {
      record: {
        id: 'git-host-sign-in',
        title: 'Code hosting',
        detail: 'token ghp_abcdefghijklmnopqrstuvwxyz0123456789 refused',
        state: 'needs_you',
      },
      lines: [],
    },
  ] as unknown as Evaluated[];

  it('is the doctor --json document, redacted, and parses as a protocol message', () => {
    const built = buildReport(evals);
    expect(renderJson(evals)).toBe(`${JSON.stringify(built, null, 2)}\n`);
    expect(built.checks[0]?.detail).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz0123456789');
    const msg = {
      v: PROTOCOL_VERSION,
      id: 'm',
      ts: '2026-12-16T10:00:00.000Z',
      type: 'preflight.report',
      ...built,
      checkedAt: '2026-12-16T10:00:00.000Z',
    };
    expect(PreflightReportMsgSchema.safeParse(msg).success).toBe(true);
  });
});
