import { HELD_DENIED_REASON, HELD_EXPIRED_REASON } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import type { CommandHold } from '../src/commands/workstation-holds.ts';
import {
  COMPUTER_REMOVED,
  NOT_PICKED_UP,
  publishView,
  SAVE_EXPIRED,
  SAVE_REFUSED,
  type StoredPublish,
} from '../src/delivery/publish-wait.ts';

/** How a save of the guided setup reads on the page while its computer holds, cannot take or refused it. */
const T0 = Date.parse('2026-12-28T10:00:00.000Z');
const TTL = 3_600_000;
const lp = (over: Partial<StoredPublish> = {}): StoredPublish => ({
  setupHash: 'h',
  commandId: '0195f000-0000-7000-8000-000000000001',
  status: 'pending',
  error: null,
  at: new Date(T0).toISOString(),
  ...over,
});
const computer = {
  workstationId: '0195f000-0000-7000-8000-0000000000aa',
  name: 'Office PC',
  online: true,
  holdId: 'abc123def',
  reason: null,
  approveCommand: 'guildwise-runner approve abc123def',
  deskItemId: '0195f000-0000-7000-8000-0000000000bb',
  expiresAt: new Date(T0 + 86_400_000).toISOString(),
} as const;
const hold = (over: Partial<CommandHold> = {}): CommandHold => ({
  open: true,
  closeReason: null,
  closedAt: null,
  computer: { ...computer },
  ...over,
});
const view = (o: Partial<Parameters<typeof publishView>[0]> = {}) =>
  publishView({
    lp: lp(),
    command: { sentAt: new Date(T0), createdAt: new Date(T0) },
    hold: null,
    online: true,
    computer: null,
    now: T0 + 5_000,
    ttlMs: TTL,
    ...o,
  });

describe('publishView', () => {
  it('a written save has nothing to wait for', () => {
    expect(view({ lp: lp({ status: 'written' }) })).toEqual({ status: 'written', error: null, wait: null });
  });

  it('a held save stays pending and says held, with the owner details', () => {
    const v = view({ hold: hold() });
    expect(v.status).toBe('pending');
    expect(v.wait).toMatchObject({ state: 'held', computer: { name: 'Office PC', holdId: 'abc123def' } });
  });

  it('a held save older than the write deadline is not failed: the approval still writes it', () => {
    const v = view({ hold: hold(), now: T0 + TTL + 60_000 });
    expect(v.status).toBe('pending');
    expect(v.wait?.state).toBe('held');
  });

  it('a held save for someone who may not see the holds has no computer details', () => {
    expect(view({ hold: hold({ computer: null }) }).wait).toEqual({
      state: 'held',
      since: new Date(T0).toISOString(),
      computer: null,
    });
  });

  it('refused on the computer (its reason) or from the Desk is a failure with a plain reason', () => {
    const onComputer = view({ lp: lp({ status: 'failed', error: HELD_DENIED_REASON }) });
    expect(onComputer).toMatchObject({ status: 'failed', error: SAVE_REFUSED, wait: { state: 'refused' } });
    const fromDesk = view({
      lp: lp({ status: 'failed', error: 'whatever' }),
      hold: hold({ open: false, closeReason: 'denied_from_desk' }),
    });
    expect(fromDesk.wait?.state).toBe('refused');
    const pendingDenied = view({ hold: hold({ open: false, closeReason: 'denied_from_desk' }) });
    expect(pendingDenied).toMatchObject({ status: 'failed', wait: { state: 'refused' } });
  });

  it('an approval that ran out (runner reason or the server reaper) is expired', () => {
    expect(view({ lp: lp({ status: 'failed', error: HELD_EXPIRED_REASON }) })).toMatchObject({
      status: 'failed',
      error: SAVE_EXPIRED,
      wait: { state: 'expired' },
    });
    expect(view({ hold: hold({ open: false, closeReason: 'expired' }) })).toMatchObject({
      status: 'failed',
      wait: { state: 'expired' },
    });
  });

  it('another failure stays as it was', () => {
    expect(view({ lp: lp({ status: 'failed', error: 'disk full' }) })).toEqual({
      status: 'failed',
      error: 'disk full',
      wait: null,
    });
  });

  it('a hold that closed because it was approved is writing', () => {
    const closed = { open: false, closeReason: 'gone', closedAt: new Date(T0).toISOString() };
    expect(view({ hold: hold(closed) }).wait?.state).toBe('writing');
  });

  it('an approval late in the 24 hours still writes: the deadline counts from the close', () => {
    const closedAt = new Date(T0 + 5 * TTL).toISOString();
    const v = view({ hold: hold({ open: false, closeReason: 'gone', closedAt }), now: T0 + 5 * TTL + 5_000 });
    expect(v).toMatchObject({ status: 'pending', wait: { state: 'writing' } });
  });

  it('a closed hold with no answer is never writing for ever', () => {
    const closed = hold({ open: false, closeReason: 'gone', closedAt: new Date(T0).toISOString() });
    expect(view({ hold: closed, now: T0 + 61_000 }).wait).toMatchObject({
      state: 'no_answer',
      computer: { name: 'Office PC' },
    });
    expect(view({ hold: closed, online: false }).wait?.state).toBe('not_connected');
    expect(view({ hold: closed, now: T0 + TTL + 1 })).toEqual({
      status: 'failed',
      error: NOT_PICKED_UP,
      wait: null,
    });
  });

  it('a hold closed because its computer was removed fails at once', () => {
    const removed = hold({
      open: false,
      closeReason: 'workstation_removed',
      closedAt: new Date(T0).toISOString(),
    });
    expect(view({ hold: removed })).toEqual({ status: 'failed', error: COMPUTER_REMOVED, wait: null });
  });

  it('not connected, no answer after a minute, sending under a minute', () => {
    expect(view({ online: false, computer: { ...computer, holdId: null } }).wait).toMatchObject({
      state: 'not_connected',
      computer: { name: 'Office PC' },
    });
    expect(view({ now: T0 + 61_000 }).wait?.state).toBe('no_answer');
    expect(view({ now: T0 + 59_000 }).wait?.state).toBe('sending');
  });

  it('a save nobody picked up in time with no hold still fails as before', () => {
    expect(view({ online: false, now: T0 + TTL + 1 })).toEqual({
      status: 'failed',
      error: NOT_PICKED_UP,
      wait: null,
    });
  });
});
