import { describe, expect, it, vi } from 'vitest';
import type { Ctx } from '../src/context.ts';
import { recordShiftEffort, sendShiftStartMessage } from '../src/runner-gateway/shift-start.ts';

const SHIFT = '11111111-1111-4111-8111-111111111111';

function fakeCtx(opts: { sent?: boolean; shift?: object | null; appendFails?: boolean } = {}) {
  const sentPayloads: unknown[] = [];
  const append = vi.fn(async () => {
    if (opts.appendFails) throw new Error('db down');
    return [];
  });
  const warn = vi.fn();
  const shift = opts.shift === undefined ? { org_id: 'org-1', project_id: 'proj-1' } : opts.shift;
  const ctx = {
    pool: { query: vi.fn(async () => ({ rows: shift ? [shift] : [] })) },
    store: { append },
    log: { warn },
    services: {
      runners: {
        send: vi.fn((_ws: string, _type: string, payload: unknown) => {
          sentPayloads.push(payload);
          return opts.sent ?? true;
        }),
      },
    },
  } as unknown as Ctx;
  return { ctx, append, warn, sentPayloads };
}

const payload = (effort: string | undefined) =>
  ({ shiftId: SHIFT, agent: { agentId: 'a', ...(effort ? { effort } : {}) } }) as never;

const appended = (append: ReturnType<typeof vi.fn>) =>
  (append.mock.calls as unknown as Array<[Array<{ event: unknown; scope: unknown }>]>)[0]?.[0][0];

describe('sendShiftStartMessage', () => {
  it.each(['low', 'medium', 'high', 'xhigh', 'max'])(
    'records exactly the effort it sent (%s)',
    async (effort) => {
      const { ctx, append, sentPayloads } = fakeCtx();
      const p = payload(effort);
      expect(await sendShiftStartMessage(ctx, 'ws', p, new Date())).toBe(true);
      expect(sentPayloads[0]).toBe(p);
      expect(append).toHaveBeenCalledTimes(1);
      expect(appended(append)?.event).toEqual({
        type: 'ShiftEffortRecorded',
        payload: { shiftId: SHIFT, effort },
      });
      expect(appended(append)?.scope).toMatchObject({ orgId: 'org-1', projectId: 'proj-1' });
    },
  );

  it('records nothing when the runner is offline', async () => {
    const { ctx, append } = fakeCtx({ sent: false });
    expect(await sendShiftStartMessage(ctx, 'ws', payload('high'), new Date())).toBe(false);
    expect(append).not.toHaveBeenCalled();
  });

  it('records nothing when the start carried no effort (the shift stays not recorded)', async () => {
    const { ctx, append } = fakeCtx();
    expect(await sendShiftStartMessage(ctx, 'ws', payload(undefined), new Date())).toBe(true);
    expect(append).not.toHaveBeenCalled();
  });

  it('uses the org scope for a shift without a project', async () => {
    const { ctx, append } = fakeCtx({ shift: { org_id: 'org-1', project_id: null } });
    await recordShiftEffort(ctx, SHIFT, 'medium');
    expect(appended(append)?.scope).toMatchObject({ orgId: 'org-1', projectId: null });
  });

  it('never blocks the start when recording fails, and logs it', async () => {
    const { ctx, warn } = fakeCtx({ appendFails: true });
    expect(await sendShiftStartMessage(ctx, 'ws', payload('high'), new Date())).toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('does nothing for a shift that has no row', async () => {
    const { ctx, append } = fakeCtx({ shift: null });
    await recordShiftEffort(ctx, SHIFT, 'high');
    expect(append).not.toHaveBeenCalled();
  });
});
