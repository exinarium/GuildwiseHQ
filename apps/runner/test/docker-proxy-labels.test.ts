import { describe, expect, it } from 'vitest';
import {
  CARD_LABEL,
  CREATED_LABEL,
  DEVOPS_KEEP_MAX_MS,
  DockerGate,
  KEEP_REASON_LABEL,
  KEEP_REJECTED_LABEL,
  KEEP_UNTIL_LABEL,
  LABEL,
  REQUEST_LABEL,
  SHIFT_LABEL,
} from '../src/box/docker-proxy.ts';

const NOW = Date.parse('2026-12-09T10:00:00Z');
const gate = (owner = true): DockerGate =>
  new DockerGate({
    instance: 'inst-1',
    bindRoots: [],
    containerEgress: false,
    ...(owner ? { owner: { requestId: 'req-1', shiftId: 'shift-1', cardRef: 'GWP-9' } } : {}),
    now: () => NOW,
  });
const labelsOf = (g: DockerGate, labels: Record<string, string>): Record<string, string> => {
  const v = g.createContainer({ Image: 'redis', Labels: labels });
  if (!v.ok) throw new Error(v.reason);
  return (v.body as { Labels: Record<string, string> }).Labels;
};

describe('GWP-183: the gate labels every container of a DevOps request', () => {
  it('sets the request, shift, card and created-at labels', () => {
    expect(labelsOf(gate(), { a: 'b' })).toEqual({
      a: 'b',
      [LABEL]: 'inst-1',
      [REQUEST_LABEL]: 'req-1',
      [SHIFT_LABEL]: 'shift-1',
      [CARD_LABEL]: 'GWP-9',
      [CREATED_LABEL]: '2026-12-09T10:00:00.000Z',
    });
  });

  it('refuses a create when the session has no request to label it with', () => {
    const v = gate(false).createContainer({ Image: 'redis' });
    expect(v.ok).toBe(false);
    if (!v.ok) {
      expect(v.status).toBe(403);
      expect(v.reason).toMatch(/request labels/);
    }
  });

  it('a shift cannot override or strip the runner labels', () => {
    const l = labelsOf(gate(), {
      [REQUEST_LABEL]: 'other-request',
      [SHIFT_LABEL]: 'other-shift',
      [LABEL]: 'other-runner',
      [CREATED_LABEL]: '1999-01-01T00:00:00Z',
      'guildwise.project': 'x',
    });
    expect(l[REQUEST_LABEL]).toBe('req-1');
    expect(l[SHIFT_LABEL]).toBe('shift-1');
    expect(l[LABEL]).toBe('inst-1');
    expect(l[CREATED_LABEL]).toBe('2026-12-09T10:00:00.000Z');
    expect(l['guildwise.project']).toBeUndefined();
  });

  it('a valid keep stays as labels', () => {
    const until = new Date(NOW + 24 * 3_600_000).toISOString();
    const l = labelsOf(gate(), { [KEEP_UNTIL_LABEL]: until, [KEEP_REASON_LABEL]: ' test site ' });
    expect(l[KEEP_UNTIL_LABEL]).toBe(until);
    expect(l[KEEP_REASON_LABEL]).toBe('test site');
    expect(l[KEEP_REJECTED_LABEL]).toBeUndefined();
  });

  it.each([
    ['no reason', { [KEEP_UNTIL_LABEL]: new Date(NOW + 1000).toISOString() }, 'no reason'],
    ['no expiry', { [KEEP_REASON_LABEL]: 'why' }, 'no expiry'],
    [
      'a past expiry',
      { [KEEP_UNTIL_LABEL]: new Date(NOW - 1).toISOString(), [KEEP_REASON_LABEL]: 'why' },
      'expiry in the past',
    ],
    [
      'forever',
      {
        [KEEP_UNTIL_LABEL]: new Date(NOW + DEVOPS_KEEP_MAX_MS + 1000).toISOString(),
        [KEEP_REASON_LABEL]: 'why',
      },
      'expiry more than 14 days away',
    ],
    ['a bad date', { [KEEP_UNTIL_LABEL]: 'soon', [KEEP_REASON_LABEL]: 'why' }, 'expiry is not a date'],
  ])('a keep with %s is rejected: both keep labels go, the create still goes ahead', (_n, given, why) => {
    const l = labelsOf(gate(), given);
    expect(l[KEEP_UNTIL_LABEL]).toBeUndefined();
    expect(l[KEEP_REASON_LABEL]).toBeUndefined();
    expect(l[KEEP_REJECTED_LABEL]).toBe(why);
    expect(l[REQUEST_LABEL]).toBe('req-1');
  });
});
