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
