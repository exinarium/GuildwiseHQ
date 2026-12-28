import { PROTOCOL_VERSION, PreflightReportMsgSchema } from '@aom/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PREFLIGHT_FIRST_DELAY_MS,
  PREFLIGHT_INTERVAL_MS,
  PreflightReporter,
  RECHECK_SETTLE_MS,
  replaceRecord,
} from '../src/doctor/reporter.ts';
import { buildReport, type RecheckPart, renderJson } from '../src/doctor/run.ts';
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

describe('re-check after a sign-in or access change', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  type State = 'ok' | 'needs_you';
  const rec = (id: string, state: State, detail = 'Before.') => ({ id, title: id, detail, state });
  const full = {
    version: 1 as const,
    checks: [
      rec('sandbox', 'ok'),
      rec('git-host-sign-in', 'needs_you'),
      rec('ai-runtime-sign-in', 'needs_you'),
      rec('free-disk', 'ok'),
    ],
  };
  const fresh: Record<RecheckPart, ReturnType<typeof rec>> = {
    'ai-sign-in': rec('ai-runtime-sign-in', 'ok', 'Signed in.'),
    'git-host': rec('git-host-sign-in', 'ok', 'Connected.'),
  };

  /** A reporter that already sent its first full report. */
  async function primed(
    over: { evaluatePart?: (part: RecheckPart) => Promise<ReturnType<typeof rec>> } = {},
  ) {
    const send = vi.fn();
    const evaluate = vi.fn(async () => full);
    const evaluatePart = vi.fn(over.evaluatePart ?? (async (part: RecheckPart) => fresh[part]));
    const r = new PreflightReporter({
      evaluate,
      evaluatePart,
      send,
      now: () => new Date('2026-12-28T10:00:00Z'),
    });
    await r.runOnce();
    send.mockClear();
    evaluate.mockClear();
    return { r, send, evaluate, evaluatePart };
  }

  for (const [part, id] of [
    ['ai-sign-in', 'ai-runtime-sign-in'],
    ['git-host', 'git-host-sign-in'],
  ] as const) {
    it(`${part}: runs that check alone after the settle window and sends the full report with only it replaced`, async () => {
      const { r, send, evaluate, evaluatePart } = await primed();
      r.recheck(part);
      await vi.advanceTimersByTimeAsync(RECHECK_SETTLE_MS - 1);
      expect(evaluatePart).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(evaluatePart).toHaveBeenCalledTimes(1);
      expect(evaluatePart).toHaveBeenCalledWith(part);
      expect(evaluate).not.toHaveBeenCalled();
      expect(send).toHaveBeenCalledTimes(1);
      const sent = send.mock.calls[0]?.[0];
      expect(sent.rechecked).toEqual([id]);
      expect(sent.requestId).toBeUndefined();
      expect(sent.checkedAt).toBe('2026-12-28T10:00:00.000Z');
      // the other records are the last full run's, in their place; the stored report stays complete
      expect(sent.checks).toEqual(full.checks.map((c) => (c.id === id ? fresh[part] : c)));
      expect(
        PreflightReportMsgSchema.safeParse({
          v: PROTOCOL_VERSION,
          id: 'm',
          ts: sent.checkedAt,
          type: 'preflight.report',
          ...sent,
        }).success,
      ).toBe(true);
    });
  }

  it("a second partial re-check keeps the first one's record", async () => {
    const { r, send } = await primed();
    r.recheck('ai-sign-in');
    await vi.advanceTimersByTimeAsync(RECHECK_SETTLE_MS);
    r.recheck('git-host');
    await vi.advanceTimersByTimeAsync(RECHECK_SETTLE_MS);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1]?.[0].checks).toEqual([
      full.checks[0],
      fresh['git-host'],
      fresh['ai-sign-in'],
      full.checks[3],
    ]);
  });

  it('a burst of changes makes one run, and a change during a run makes exactly one more, never two at once', async () => {
    let active = 0;
    let most = 0;
    const { r, send, evaluatePart } = await primed({
      evaluatePart: async (part) => {
        active += 1;
        most = Math.max(most, active);
        await new Promise((res) => setTimeout(res, 5_000));
        active -= 1;
        return fresh[part];
      },
    });
    for (let i = 0; i < 5; i += 1) r.recheck('git-host');
    await vi.advanceTimersByTimeAsync(RECHECK_SETTLE_MS);
    expect(evaluatePart).toHaveBeenCalledTimes(1);
    // during the run: three more changes give one follow-up run
    r.recheck('git-host');
    r.recheck('git-host');
    r.recheck('git-host');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(send).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(RECHECK_SETTLE_MS + 5_000);
    expect(evaluatePart).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(evaluatePart).toHaveBeenCalledTimes(2);
    expect(most).toBe(1);
  });

  it('a re-check waits for a full run in progress, and its newer record wins', async () => {
    let finish!: () => void;
    const send = vi.fn();
    const order: string[] = [];
    const evaluate = vi.fn(
      () =>
        new Promise<typeof full>((res) => {
          order.push('full start');
          finish = () => {
            order.push('full end');
            res(full);
          };
        }),
    );
    const evaluatePart = vi.fn(async (part: RecheckPart) => {
      order.push('part');
      return fresh[part];
    });
    const r = new PreflightReporter({ evaluate, evaluatePart, send });
    evaluate.mockImplementationOnce(async () => full);
    await r.runOnce();
    send.mockClear();
    const fullRun = r.runOnce();
    await vi.advanceTimersByTimeAsync(0);
    r.recheck('ai-sign-in');
    await vi.advanceTimersByTimeAsync(RECHECK_SETTLE_MS);
    expect(evaluatePart).not.toHaveBeenCalled();
    finish();
    await fullRun;
    await vi.advanceTimersByTimeAsync(0);
    expect(order).toEqual(['full start', 'full end', 'part']);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1]?.[0].checks).toContainEqual(fresh['ai-sign-in']);
  });

  it('with no full report yet, a re-check runs every check', async () => {
    const send = vi.fn();
    const evaluate = vi.fn(async () => full);
    const evaluatePart = vi.fn(async (part: RecheckPart) => fresh[part]);
    const r = new PreflightReporter({ evaluate, evaluatePart, send });
    r.recheck('ai-sign-in');
    await vi.advanceTimersByTimeAsync(RECHECK_SETTLE_MS);
    expect(evaluate).toHaveBeenCalledTimes(1);
    expect(evaluatePart).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]?.[0].rechecked).toBeUndefined();
  });

  it('a failed re-check sends nothing, warns, and the next change runs again', async () => {
    const warn = vi.fn();
    let fail = true;
    const send = vi.fn();
    const r = new PreflightReporter({
      evaluate: async () => full,
      evaluatePart: async (part) => {
        if (fail) throw new Error('boom');
        return fresh[part];
      },
      send,
      log: { warn },
    });
    await r.runOnce();
    send.mockClear();
    r.recheck('git-host');
    await vi.advanceTimersByTimeAsync(RECHECK_SETTLE_MS);
    expect(send).not.toHaveBeenCalled();
    expect(warn.mock.calls[0]?.[0]).toContain('git-host');
    fail = false;
    r.recheck('git-host');
    await vi.advanceTimersByTimeAsync(RECHECK_SETTLE_MS);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('the 60 s first report and the 6 h schedule still fire with re-checks in between', async () => {
    const send = vi.fn();
    const evaluate = vi.fn(async () => full);
    const evaluatePart = vi.fn(async (part: RecheckPart) => fresh[part]);
    const r = new PreflightReporter({ evaluate, evaluatePart, send });
    r.schedule();
    await vi.advanceTimersByTimeAsync(10_000);
    r.recheck('git-host'); // before the first report: a full run
    await vi.advanceTimersByTimeAsync(RECHECK_SETTLE_MS);
    expect(evaluate).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(PREFLIGHT_FIRST_DELAY_MS - 10_000 - RECHECK_SETTLE_MS);
    expect(evaluate).toHaveBeenCalledTimes(2);
    r.recheck('ai-sign-in');
    await vi.advanceTimersByTimeAsync(PREFLIGHT_INTERVAL_MS - 1);
    expect(evaluate).toHaveBeenCalledTimes(2);
    expect(evaluatePart).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(evaluate).toHaveBeenCalledTimes(3);
    r.stop();
  });

  it('stop() drops a re-check still in its settle window', async () => {
    const { r, send, evaluatePart } = await primed();
    r.recheck('ai-sign-in');
    r.stop();
    await vi.advanceTimersByTimeAsync(RECHECK_SETTLE_MS * 2);
    expect(evaluatePart).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });
});

describe('"Check again" request id', () => {
  it('the full report answering preflight.check carries its request id; later and partial reports do not', async () => {
    vi.useFakeTimers();
    try {
      const send = vi.fn();
      const r = new PreflightReporter({
        evaluate: async () => report,
        evaluatePart: async () => ({ id: 'ai-runtime-sign-in', title: 'AI', detail: 'ok', state: 'ok' }),
        send,
      });
      await r.runOnce('11111111-1111-4111-8111-111111111111');
      expect(send.mock.calls[0]?.[0].requestId).toBe('11111111-1111-4111-8111-111111111111');
      r.recheck('ai-sign-in');
      await vi.advanceTimersByTimeAsync(RECHECK_SETTLE_MS);
      expect(send.mock.calls[1]?.[0].requestId).toBeUndefined();
      await r.runOnce();
      expect(send.mock.calls[2]?.[0].requestId).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('a request that joins a run in progress is answered by that run', async () => {
    let resolve!: (r: typeof report) => void;
    const send = vi.fn();
    const r = new PreflightReporter({ evaluate: () => new Promise((res) => (resolve = res)), send });
    const scheduled = r.runOnce();
    await new Promise((res) => setImmediate(res));
    const asked = r.runOnce('22222222-2222-4222-8222-222222222222');
    resolve(report);
    await Promise.all([scheduled, asked]);
    // the first report sent after the ask answers it
    expect(send.mock.calls[0]?.[0].requestId).toBe('22222222-2222-4222-8222-222222222222');
    expect(send.mock.calls[1]?.[0].requestId).toBeUndefined();
  });
});

describe('replaceRecord', () => {
  const r = { version: 1 as const, checks: [{ id: 'a', title: 'A', detail: '', state: 'ok' as const }] };
  it('replaces by id in place, or appends', () => {
    const b = { id: 'b', title: 'B', detail: '', state: 'ok' as const };
    expect(replaceRecord(r, b).checks.map((c) => c.id)).toEqual(['a', 'b']);
    const a2 = { ...r.checks[0]!, detail: 'new' };
    expect(replaceRecord(r, a2).checks).toEqual([a2]);
    expect(r.checks[0]?.detail).toBe('');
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
