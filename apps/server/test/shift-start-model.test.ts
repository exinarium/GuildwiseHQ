import { describe, expect, it, vi } from 'vitest';
import type { Ctx } from '../src/context.ts';
import { recordShiftModel, sendShiftStartMessage } from '../src/runner-gateway/shift-start.ts';

const SHIFT = '11111111-1111-4111-8111-111111111111';

function fakeCtx(opts: { sent?: boolean; shift?: object | null; appendFails?: boolean } = {}) {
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
    services: { runners: { send: vi.fn(() => opts.sent ?? true) } },
  } as unknown as Ctx;
  return { ctx, append, warn };
}

const payload = (agent: object) => ({ shiftId: SHIFT, agent: { agentId: 'a', ...agent } }) as never;
const events = (append: ReturnType<typeof vi.fn>) =>
  (append.mock.calls as unknown as Array<[Array<{ event: unknown; scope: unknown }>]>).map((c) => c[0][0]);

describe('sendShiftStartMessage records the start model', () => {
  it('records the model that was sent, after the effort', async () => {
    const { ctx, append } = fakeCtx();
    await sendShiftStartMessage(ctx, 'ws', payload({ model: 'claude-opus-4-1', effort: 'high' }), new Date());
    const e = events(append);
    expect(e.map((x) => (x as { event: { type: string } }).event.type)).toEqual([
      'ShiftEffortRecorded',
      'ShiftModelRecorded',
    ]);
    expect(e[1]?.event).toEqual({
      type: 'ShiftModelRecorded',
      payload: { shiftId: SHIFT, model: 'claude-opus-4-1' },
    });
    expect(e[1]?.scope).toMatchObject({ orgId: 'org-1', projectId: 'proj-1' });
  });

  it('records the model without an effort', async () => {
    const { ctx, append } = fakeCtx();
    await sendShiftStartMessage(ctx, 'ws', payload({ model: 'claude-sonnet-4-5' }), new Date());
    expect(events(append)).toHaveLength(1);
  });

  it('records nothing when the runner is offline or no model was sent', async () => {
    const off = fakeCtx({ sent: false });
    await sendShiftStartMessage(off.ctx, 'ws', payload({ model: 'm' }), new Date());
    expect(off.append).not.toHaveBeenCalled();
    const none = fakeCtx();
    await sendShiftStartMessage(none.ctx, 'ws', payload({}), new Date());
    expect(none.append).not.toHaveBeenCalled();
  });

  it('uses the org scope without a project, and never blocks the start when recording fails', async () => {
    const org = fakeCtx({ shift: { org_id: 'org-1', project_id: null } });
    await recordShiftModel(org.ctx, SHIFT, 'm');
    expect(events(org.append)[0]?.scope).toMatchObject({ orgId: 'org-1', projectId: null });
    const bad = fakeCtx({ appendFails: true });
    expect(await sendShiftStartMessage(bad.ctx, 'ws', payload({ model: 'm' }), new Date())).toBe(true);
    expect(bad.warn).toHaveBeenCalledTimes(1);
  });
});
