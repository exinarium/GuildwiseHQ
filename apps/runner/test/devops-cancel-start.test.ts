import { describe, expect, it, vi } from 'vitest';
import { Runner } from '../src/runner.ts';

const REQ = '0190a000-0000-7000-8000-0000000000a1';

function fake(cancelled?: { attempt: number; by: string }) {
  const refuseStart = vi.fn();
  const drop = vi.fn();
  const self = {
    cancelledRequests: new Map(cancelled ? [[REQ, cancelled]] : []),
    refusedRequests: new Map<string, number>(),
    refusedAttempts: new Map<string, number>(),
    startedAttempts: new Map<string, number>(),
    supervisor: { refuseStart },
    approved: () => ({ drop }),
  };
  const start = (attempt?: number) =>
    (
      Runner.prototype as unknown as {
        refuseCancelledStart: (this: unknown, msg: unknown, id: string) => boolean;
      }
    ).refuseCancelledStart.call(
      self,
      { shiftId: 's1', devops: { requestId: REQ, ...(attempt ? { attempt } : {}) } },
      REQ,
    );
  return { self, refuseStart, drop, start };
}

describe('refuseCancelledStart', () => {
  it('refuses a late start of the cancelled attempt', () => {
    const t = fake({ attempt: 1, by: 'Pieter' });
    expect(t.start(1)).toBe(true);
    expect(t.refuseStart).toHaveBeenCalledWith('s1', 'cancelled by Pieter');
  });

  it('lets a retry (higher attempt) through, forgets the cancel and the remembered yes', () => {
    const t = fake({ attempt: 1, by: 'Pieter' });
    expect(t.start(2)).toBe(false);
    expect(t.refuseStart).not.toHaveBeenCalled();
    expect(t.self.cancelledRequests.has(REQ)).toBe(false);
    expect(t.drop).toHaveBeenCalledWith(REQ);
  });
});

describe('cancelDevopsRequest attempt guard', () => {
  function runner(started?: number) {
    const handleStop = vi.fn(async () => undefined);
    const withdrawRequest = vi.fn(() => 1);
    const drop = vi.fn();
    const self = {
      cancelledRequests: new Map<string, { attempt: number; by: string }>(),
      startedAttempts: new Map<string, number>(started ? [[REQ, started]] : []),
      approvals: { withdrawRequest, clearStep: vi.fn() },
      blocked: new Map(),
      approved: () => ({ drop }),
      supervisor: { devopsShiftOfRequest: () => 's2', hasShift: () => true, handleStop },
      log: { info: vi.fn() },
    };
    const cancel = (attempt: number) =>
      (
        Runner.prototype as unknown as {
          cancelDevopsRequest: (this: unknown, p: unknown) => { dropped: number; stopped: boolean };
        }
      ).cancelDevopsRequest.call(self, { requestId: REQ, attempt, by: 'Pieter' });
    return { self, handleStop, withdrawRequest, drop, cancel };
  }

  it('ignores a late cancel of an older attempt once a retry started here', () => {
    const t = runner(2);
    expect(t.cancel(1)).toEqual({ dropped: 0, stopped: false });
    expect(t.handleStop).not.toHaveBeenCalled();
    expect(t.withdrawRequest).not.toHaveBeenCalled();
    expect(t.drop).not.toHaveBeenCalled();
    expect(t.self.cancelledRequests.has(REQ)).toBe(false);
  });

  it('cancels the attempt that runs: drops the hold, the yes and stops the shift', () => {
    const t = runner(2);
    expect(t.cancel(2)).toEqual({ dropped: 1, stopped: true });
    expect(t.withdrawRequest).toHaveBeenCalledWith(REQ, 'cancelled by Pieter');
    expect(t.drop).toHaveBeenCalledWith(REQ);
    expect(t.handleStop).toHaveBeenCalledWith('s2', 'manager');
    expect(t.self.cancelledRequests.get(REQ)).toEqual({ attempt: 2, by: 'Pieter' });
  });

  it('a start records its attempt for the guard', () => {
    const t = fake();
    t.start(3);
    expect(t.self.startedAttempts.get(REQ)).toBe(3);
  });
});
