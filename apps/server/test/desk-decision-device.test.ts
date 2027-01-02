import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  createDecisionDeviceInterceptor,
  currentDecisionDevice,
  deviceHint,
  withDecisionDevice,
} from '../src/desk/decision-device.ts';
import { withActingAgent } from '../src/eventstore/acting.ts';
import type { AppendInput } from '../src/eventstore/types.ts';
import { decisionOf, decodeHistoryCursor, encodeHistoryCursor } from '../src/queries/desk.ts';

const ID = '00000000-0000-4000-8000-000000000001';

const resolved = (by: 'user' | 'system', device?: string): AppendInput =>
  ({
    streamId: `desk-${ID}`,
    event: {
      type: 'DeskItemResolved',
      payload: {
        deskItemId: ID,
        resolution: 'approved',
        by: { kind: by, userId: ID },
        ...(device ? { device } : {}),
      },
    },
    actor: { kind: by, id: ID },
    scope: { orgId: ID },
  }) as unknown as AppendInput;

const answered = (kind: 'user' | 'agent'): AppendInput =>
  ({
    streamId: `desk-${ID}`,
    event: {
      type: 'QuestionAnswered',
      payload: { deskItemId: ID, answer: 'yes', answeredBy: { kind, userId: ID } },
    },
    actor: { kind, id: ID },
    scope: { orgId: ID },
  }) as unknown as AppendInput;

const payloadOf = (i: AppendInput | undefined) =>
  (i?.event as { payload: Record<string, unknown> } | undefined)?.payload ?? {};
const run = (inputs: AppendInput[]) => createDecisionDeviceInterceptor()(null as never, inputs);

describe('device hint', () => {
  it('keeps only phone or computer', () => {
    expect(deviceHint({ 'x-aom-device': 'phone' })).toBe('phone');
    expect(deviceHint({ 'x-aom-device': 'computer' })).toBe('computer');
    expect(deviceHint({})).toBe('computer');
    expect(deviceHint({ 'x-aom-device': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0)' })).toBe('computer');
    expect(deviceHint({ 'x-aom-device': 'passkey' })).toBe('computer');
    expect(deviceHint({ 'x-aom-device': ['phone', 'computer'] })).toBe('phone');
  });

  it('an inner path wins over the request', () => {
    withDecisionDevice('phone', () => {
      expect(currentDecisionDevice()).toBe('phone');
      withDecisionDevice('one_tap_link', () => expect(currentDecisionDevice()).toBe('one_tap_link'));
      expect(currentDecisionDevice()).toBe('phone');
    });
    expect(currentDecisionDevice()).toBeUndefined();
  });
});

describe('decision device interceptor', () => {
  it('stamps a person’s resolve and answer with the request device', async () => {
    const out = await withDecisionDevice('phone', () => run([resolved('user'), answered('user')]));
    expect(payloadOf(out[0]).device).toBe('phone');
    expect(payloadOf(out[1]).device).toBe('phone');
  });

  it('stamps the one-tap link over the phone header', async () => {
    const out = await withDecisionDevice('phone', () =>
      withDecisionDevice('one_tap_link', () => run([resolved('user')])),
    );
    expect(payloadOf(out[0]).device).toBe('one_tap_link');
  });

  it('keeps an explicit device', async () => {
    const out = await withDecisionDevice('phone', () => run([resolved('user', 'passkey')]));
    expect(payloadOf(out[0]).device).toBe('passkey');
  });

  it('leaves system closes and agent answers alone', async () => {
    const out = await withDecisionDevice('computer', () => run([resolved('system'), answered('agent')]));
    expect(payloadOf(out[0]).device).toBeUndefined();
    expect(payloadOf(out[1]).device).toBeUndefined();
  });

  it('stores nothing outside a request', async () => {
    const out = await run([resolved('user')]);
    expect(payloadOf(out[0]).device).toBeUndefined();
  });

  it('stores nothing for a CEO action taken as the user', async () => {
    const out = await withDecisionDevice('computer', () =>
      withActingAgent({ agentId: ID, actionId: ID }, () => run([resolved('user')])),
    );
    expect(payloadOf(out[0]).device).toBeUndefined();
  });

  it('adds only the device class to the payload', async () => {
    const before = payloadOf(resolved('user'));
    const out = await withDecisionDevice('phone', () => run([resolved('user')]));
    expect(Object.keys(payloadOf(out[0])).sort()).toEqual([...Object.keys(before), 'device'].sort());
  });
});

describe('migration', () => {
  it('adds only the enum-checked device columns', () => {
    const sql = readFileSync(join(import.meta.dirname, '../migrations/3050_desk_decision_device.sql'), 'utf8')
      .split('\n')
      .filter((l) => !l.startsWith('--'))
      .join('\n');
    const added = [...sql.matchAll(/ADD COLUMN IF NOT EXISTS (\w+)/g)].map((m) => m[1]);
    expect(added).toEqual(['decided_device', 'deny_device']);
    expect(sql).not.toMatch(/user_agent|ip_address|fingerprint/i);
    expect(
      sql.match(
        /CHECK \(\w+ IN \('computer','phone','watch','one_tap_link','passkey','computer_itself'\)\)/g,
      ),
    ).toHaveLength(2);
  });
});

describe('history helpers', () => {
  it('round-trips the cursor and refuses garbage', () => {
    const c = encodeHistoryCursor('2026-12-16T10:00:00.000Z', ID);
    expect(decodeHistoryCursor(c)).toEqual({ at: '2026-12-16T10:00:00.000Z', id: ID });
    expect(decodeHistoryCursor('not-a-cursor')).toBeNull();
    expect(decodeHistoryCursor(undefined)).toBeNull();
  });

  it('names the decision', () => {
    expect(decisionOf({ status: 'dismissed', kind: 'alert' })).toBe('dismissed');
    expect(decisionOf({ status: 'answered', kind: 'approval', answer_option: 'approved' })).toBe('approved');
    expect(decisionOf({ status: 'answered', kind: 'approval', answer_option: 'rejected' })).toBe('rejected');
    expect(decisionOf({ status: 'answered', kind: 'alert', answer_option: 'acknowledged' })).toBe(
      'acknowledged',
    );
    expect(decisionOf({ status: 'answered', kind: 'question', answer_option: 'approved' })).toBe('answered');
    expect(decisionOf({ status: 'answered', kind: 'question', answer_option: 'o1' })).toBe('answered');
  });
});
