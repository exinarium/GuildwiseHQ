import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  DeskDecisionDevice,
  DeskHistoryEntrySchema,
  DeskHistoryQuerySchema,
  deskDeviceLabel,
  deskEvents,
} from '../src/index.ts';

const Events = z.union(deskEvents);
const ok = (type: string, payload: unknown) => Events.safeParse({ type, payload }).success;

const ID = '00000000-0000-4000-8000-000000000001';

describe('Desk decision device', () => {
  it('accepts only the coarse classes', () => {
    for (const d of ['computer', 'phone', 'watch', 'one_tap_link', 'passkey', 'computer_itself'])
      expect(DeskDecisionDevice.safeParse(d).success).toBe(true);
    expect(DeskDecisionDevice.safeParse('Mozilla/5.0 (iPhone)').success).toBe(false);
    expect(DeskDecisionDevice.safeParse('127.0.0.1').success).toBe(false);
  });

  it('keeps older events without a device valid', () => {
    const resolved = { deskItemId: ID, resolution: 'approved', by: { kind: 'user', userId: ID } };
    expect(ok('DeskItemResolved', resolved)).toBe(true);
    expect(ok('DeskItemResolved', { ...resolved, device: 'phone' })).toBe(true);
    expect(ok('DeskItemResolved', { ...resolved, device: 'tablet' })).toBe(false);
    const answered = { deskItemId: ID, answer: 'yes', answeredBy: { kind: 'agent', agentId: ID } };
    expect(ok('QuestionAnswered', answered)).toBe(true);
    expect(ok('QuestionAnswered', { ...answered, device: 'one_tap_link' })).toBe(true);
  });

  it('names every device and the not-recorded case', () => {
    for (const d of DeskDecisionDevice.options) expect(deskDeviceLabel(d).length).toBeGreaterThan(0);
    expect(deskDeviceLabel('phone')).toBe('on your phone');
    expect(deskDeviceLabel(null)).toBe('device not recorded');
  });
});

describe('Desk history schemas', () => {
  it('pages with a bounded limit', () => {
    expect(DeskHistoryQuerySchema.parse({}).limit).toBe(25);
    expect(DeskHistoryQuerySchema.safeParse({ limit: '500' }).success).toBe(false);
  });

  it('parses an entry without a device', () => {
    const entry = {
      id: ID,
      kind: 'question',
      subkind: null,
      title: 'Which port?',
      askedBy: { kind: 'agent', agentId: ID, agentName: 'Barbara', role: 'builder', userName: null },
      project: { key: 'PAW' },
      card: null,
      decision: 'answered',
      answer: '8080',
      decidedBy: { kind: 'user', name: 'Owner', userId: ID, agentId: null, avatar: null },
      decidedAt: '2026-12-16T10:00:00.000Z',
      device: null,
      restorable: false,
    };
    expect(DeskHistoryEntrySchema.safeParse(entry).success).toBe(true);
  });
});
