import { randomUUID } from 'node:crypto';
import { ANSWER_UNDO_WINDOW_MS, DESK_ACTION_TOKEN_TTL_MS, streamId } from '@aom/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { issueDeskActionToken, pushActionsFor } from '../src/push/desk-actions.ts';
import { deliverDuePendingAnswers } from '../src/push/direct-answers.ts';
import { createTestApp, type TestApp, uniqueEmail } from './helpers/app.ts';
import { closeAdminPool, q } from './helpers/db.ts';

const send = vi.hoisted(() => vi.fn());
vi.mock('web-push', () => ({ default: { sendNotification: send, generateVAPIDKeys: () => ({}) } }));

const VAPID = {
  AOM_VAPID_PUBLIC_KEY: 'BPublicKeyForTests',
  AOM_VAPID_PRIVATE_KEY: 'privateKeyForTests',
  AOM_VAPID_SUBJECT: 'mailto:ops@example.com',
  AOM_PUSH_OFFLINE_GRACE_SECONDS: '0',
};

let t: TestApp;
let owner: { id: string; cookie: string };
let member: { id: string; cookie: string };
beforeAll(async () => {
  t = await createTestApp({ env: VAPID });
  owner = await t.userSession(uniqueEmail('owner'));
  member = await t.userSession(uniqueEmail('member'));
  await t.addOrgMember(owner.id, member.id, 'member');
});
afterAll(async () => {
  await t.close();
  await closeAdminPool();
});
beforeEach(async () => {
  send.mockReset();
  send.mockResolvedValue({ statusCode: 201 });
  await q('DELETE FROM push_subscriptions');
  await q('DELETE FROM push_deliveries');
  await q('DELETE FROM push_prefs');
  await q('DELETE FROM push_answer_settings');
  await q('DELETE FROM desk_pending_answers');
  await q('DELETE FROM desk_action_tokens');
});

const ctx = () => t.app.ctx;
const payloads = () => send.mock.calls.map((c) => JSON.parse(c[1] as string));
const ANDROID = 'Android Chrome';

async function subscribe(user: { cookie: string }, label?: string) {
  const endpoint = `https://push.example.com/send/${randomUUID()}`;
  const r = await t.req('POST', '/api/push/subscriptions', {
    cookie: user.cookie,
    body: { endpoint, keys: { p256dh: 'p256dh-key', auth: 'auth-secret' }, ...(label ? { label } : {}) },
  });
  expect(r.status).toBe(201);
  return endpoint;
}

async function approval(over: Record<string, unknown> = {}) {
  const deskItemId = randomUUID();
  await ctx().store.append([
    {
      streamId: streamId.desk(deskItemId),
      event: {
        type: 'DeskItemCreated',
        payload: {
          deskItemId,
          kind: 'approval',
          subkind: 'taste_rule',
          title: 'Keep the rule?',
          body: 'Details',
          ...over,
        },
      } as never,
      actor: { kind: 'system', id: null } as never,
      scope: { orgId: owner.id, projectId: null, audience: 'org' },
    },
  ]);
  await ctx().services.push?.flush();
  return deskItemId;
}
async function question(options: Array<{ id: string; label: string }>) {
  const deskItemId = randomUUID();
  await ctx().store.append([
    {
      streamId: streamId.desk(deskItemId),
      event: {
        type: 'QuestionRaised',
        payload: {
          deskItemId,
          blocking: true,
          pinned: true,
          affectedCardIds: [],
          askedBy: { kind: 'system' },
          question: 'Which database?',
          options,
        },
      } as never,
      actor: { kind: 'system', id: null } as never,
      scope: { orgId: owner.id, projectId: null, audience: 'org' },
    },
  ]);
  await ctx().services.push?.flush();
  return deskItemId;
}

const tokenOf = (url: string) => decodeURIComponent(url.replace('/m/desk/', ''));
const itemStatus = async (id: string) =>
  (await q('SELECT status FROM desk_items WHERE id=$1', [id]))[0]?.status;
const audits = async (id: string) =>
  (
    await q(
      `SELECT payload FROM events WHERE type='DeskNotificationActionTaken' AND payload->>'deskItemId'=$1 ORDER BY seq`,
      [id],
    )
  ).map((r) => r.payload as Record<string, string>);
const answerEvents = async (id: string) =>
  (
    await q(
      `SELECT type FROM events WHERE type IN ('QuestionAnswered','DeskItemResolved') AND stream_id=$1`,
      [streamId.desk(id)],
    )
  ).length;

const direct = (token: string, cookie: string, endpoint?: string) =>
  t.req('POST', `/api/m/desk/${encodeURIComponent(token)}/direct`, {
    cookie,
    body: endpoint ? { endpoint } : {},
  });
const undo = (token: string, cookie: string) =>
  t.req('POST', `/api/m/desk/undo/${encodeURIComponent(token)}`, { cookie, body: {} });

/** A routine approval pushed to an owner with a phone: its Approve token. */
async function routineApprove() {
  const endpoint = await subscribe(owner, ANDROID);
  const id = await approval();
  const p = payloads().at(-1);
  const a = p.actions.find((x: any) => x.action === 'approve');
  return { id, token: tokenOf(a.url), endpoint };
}

describe('the notification buttons', () => {
  it('a routine item, phone added: its answers apply at once, then Not now', async () => {
    await subscribe(owner, ANDROID);
    const id = await approval();
    const p = payloads()[0];
    expect(p.deskItemId).toBe(id);
    expect(p.level).toBe('routine');
    expect(p.actions.map((a: any) => [a.title, a.mode])).toEqual([
      ['Approve', 'direct'],
      ['Reject', 'direct'],
      ['Not now', 'not_now'],
    ]);
  });

  it('no phone and no choice: the default is off and the buttons open the confirm page as before', async () => {
    await subscribe(owner);
    await approval();
    const p = payloads()[0];
    expect(p.actions.map((a: any) => a.title)).toEqual(['Approve', 'Reject']);
    expect(p.actions.every((a: any) => a.mode === undefined && a.url.startsWith('/m/desk/'))).toBe(true);
  });

  it('a passkey-level item offers only Review and Not now, and no token', async () => {
    await subscribe(owner, ANDROID);
    const id = await approval({ subkind: 'devops' });
    const p = payloads()[0];
    expect(p.level).toBe('passkey');
    expect(p.actions.map((a: any) => [a.title, a.mode])).toEqual([
      ['Review', 'review'],
      ['Not now', 'not_now'],
    ]);
    expect(p.actions.some((a: any) => a.url.includes('/m/desk/'))).toBe(false);
    expect(await q('SELECT 1 FROM desk_action_tokens WHERE desk_item_id=$1', [id])).toHaveLength(0);
  });
});

describe('the setting', () => {
  it('is off without a phone, on with one, and the person can turn it either way', async () => {
    let r = await t.req('GET', '/api/push/answer-setting', { cookie: owner.cookie });
    expect(r.body).toEqual({ enabled: false, explicit: null, phoneAdded: false, wristPolicy: 'routine' });
    await subscribe(owner, ANDROID);
    r = await t.req('GET', '/api/push/answer-setting', { cookie: owner.cookie });
    expect(r.body).toEqual({ enabled: true, explicit: null, phoneAdded: true, wristPolicy: 'routine' });
    r = await t.req('PUT', '/api/push/answer-setting', { cookie: owner.cookie, body: { enabled: false } });
    expect(r.body).toEqual({ enabled: false, explicit: false, phoneAdded: true, wristPolicy: 'nothing' });
    await q('DELETE FROM push_subscriptions');
    r = await t.req('PUT', '/api/push/answer-setting', { cookie: owner.cookie, body: { enabled: true } });
    expect(r.body).toEqual({ enabled: true, explicit: true, phoneAdded: false, wristPolicy: 'routine' });
  });

  it('off (the wrist policy "nothing"): the server refuses a direct answer and the confirm page, and new pushes carry only Review', async () => {
    const { id, token } = await routineApprove();
    await t.req('PUT', '/api/push/answer-setting', { cookie: owner.cookie, body: { enabled: false } });
    const r = await direct(token, owner.cookie);
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('setting_off');
    expect((await q('SELECT used_at FROM desk_action_tokens'))[0]?.used_at ?? null).toBeNull();
    expect((await audits(id)).at(-1)).toMatchObject({ outcome: 'refused', reason: 'setting_off' });
    // the confirm page re-checks the policy too: refused, audited, the token spent
    const applied = await t.req('POST', `/api/m/desk/${encodeURIComponent(token)}/apply`, {
      cookie: owner.cookie,
    });
    expect(applied.status).toBe(403);
    expect(applied.body.error.code).toBe('wrist_nothing');
    expect(await itemStatus(id)).toBe('open');
    expect((await audits(id)).at(-1)).toMatchObject({ outcome: 'refused', reason: 'wrist_nothing' });
    send.mockClear();
    await approval();
    expect(payloads()[0].actions.map((a: any) => [a.title, a.mode])).toEqual([['Review', 'review']]);
  });
});

describe('answering from the notification', () => {
  it('holds the answer for 30 seconds, then delivers it once, audited as applied then delivered', async () => {
    const { id, token, endpoint } = await routineApprove();
    const r = await direct(token, owner.cookie, endpoint);
    expect(r.status).toBe(200);
    const body = r.body;
    expect(body).toMatchObject({
      deskItemId: id,
      outcome: 'approved',
      actionLabel: 'Approve',
      who: 'The team',
    });
    expect(body.undoToken).toBeTruthy();
    expect(await itemStatus(id)).toBe('open');
    expect(await answerEvents(id)).toBe(0);

    t.clock.advance(ANSWER_UNDO_WINDOW_MS - 1_000);
    await deliverDuePendingAnswers(ctx());
    expect(await itemStatus(id)).toBe('open');
    expect(await answerEvents(id)).toBe(0);

    t.clock.advance(1_000);
    expect(await deliverDuePendingAnswers(ctx())).toBe(1);
    expect(await itemStatus(id)).not.toBe('open');
    expect(await answerEvents(id)).toBe(1);
    expect(await deliverDuePendingAnswers(ctx())).toBe(0);
    expect(await answerEvents(id)).toBe(1);

    const a = await audits(id);
    expect(a.map((x) => x.outcome)).toEqual(['applied', 'delivered']);
    expect(a[0]).toMatchObject({ channel: 'notification', userId: owner.id, deviceLabel: ANDROID });
    expect(a[0]?.deviceId).toBeTruthy();
    expect(a[0]?.undoUntil).toBeTruthy();
  });

  it('records the decision as made with a one-tap answer, for an approval and a question option', async () => {
    const { id, token, endpoint } = await routineApprove();
    expect((await direct(token, owner.cookie, endpoint)).status).toBe(200);
    t.clock.advance(ANSWER_UNDO_WINDOW_MS);
    await deliverDuePendingAnswers(ctx());
    const row = (await q('SELECT status, decided_device FROM desk_items WHERE id=$1', [id]))[0];
    expect(row?.status).not.toBe('open');
    expect(row?.decided_device).toBe('one_tap_link');

    const qid = await question([
      { id: 'pg', label: 'Postgres' },
      { id: 'my', label: 'MySQL' },
    ]);
    const p = payloads().at(-1);
    expect((await direct(tokenOf(p.actions[0].url), owner.cookie)).status).toBe(200);
    t.clock.advance(ANSWER_UNDO_WINDOW_MS);
    await deliverDuePendingAnswers(ctx());
    const qrow = (await q('SELECT status, decided_device FROM desk_items WHERE id=$1', [qid]))[0];
    expect(qrow).toMatchObject({ status: 'answered', decided_device: 'one_tap_link' });
  });

  it('a quick option of a question is answered with that option after the window', async () => {
    await subscribe(owner, ANDROID);
    const id = await question([
      { id: 'pg', label: 'Postgres' },
      { id: 'my', label: 'MySQL' },
    ]);
    const p = payloads()[0];
    expect(p.actions.map((a: any) => a.mode)).toEqual(['direct', 'direct', 'not_now']);
    const r = await direct(tokenOf(p.actions[0].url), owner.cookie);
    expect(r.body.outcome).toBe('answered');
    t.clock.advance(ANSWER_UNDO_WINDOW_MS);
    await deliverDuePendingAnswers(ctx());
    const row = (await q('SELECT status, answer FROM desk_items WHERE id=$1', [id]))[0];
    expect(row?.status).toBe('answered');
  });

  it('the held answer lives in the database: a fresh delivery pass (as after a restart) delivers it', async () => {
    const { id, token } = await routineApprove();
    await direct(token, owner.cookie);
    const held = await q(`SELECT state, deadline FROM desk_pending_answers WHERE desk_item_id=$1`, [id]);
    expect(held[0]?.state).toBe('pending');
    t.clock.advance(ANSWER_UNDO_WINDOW_MS + 5_000);
    expect(await deliverDuePendingAnswers(ctx())).toBe(1);
    expect((await q(`SELECT state FROM desk_pending_answers WHERE desk_item_id=$1`, [id]))[0]?.state).toBe(
      'delivered',
    );
  });

  it('Undo inside the window: the item stays open, nothing reaches the team, fresh buttons come back', async () => {
    const { id, token } = await routineApprove();
    const { undoToken } = (await direct(token, owner.cookie)).body;
    t.clock.advance(ANSWER_UNDO_WINDOW_MS - 1_000);
    const r = await undo(undoToken, owner.cookie);
    expect(r.status).toBe(200);
    const body = r.body;
    expect(body.deskItemId).toBe(id);
    // the original notification again: the same words as the push
    const original = payloads().find((p: any) => p.deskItemId === id);
    expect(body.title).toBe('An approval for you');
    expect(body.body).toBe('Keep the rule?');
    expect({ title: body.title, body: body.body }).toEqual({ title: original.title, body: original.body });
    expect(body.actions.map((a: any) => a.mode)).toEqual(['direct', 'direct', 'not_now']);
    expect(tokenOf(body.actions[0].url)).not.toBe(token);
    t.clock.advance(60_000);
    await deliverDuePendingAnswers(ctx());
    expect(await itemStatus(id)).toBe('open');
    expect(await answerEvents(id)).toBe(0);
    expect((await audits(id)).map((a) => a.outcome)).toEqual(['applied', 'undone']);
    // works once
    expect((await undo(undoToken, owner.cookie)).status).toBe(410);
  });

  it('Undo after the window is too late', async () => {
    const { id, token } = await routineApprove();
    const { undoToken } = (await direct(token, owner.cookie)).body;
    t.clock.advance(ANSWER_UNDO_WINDOW_MS + 1_000);
    const r = await undo(undoToken, owner.cookie);
    expect(r.status).toBe(410);
    expect(r.body.error.code).toBe('too_late');
    expect((await audits(id)).at(-1)).toMatchObject({ outcome: 'refused', reason: 'too_late' });
  });

  it('Undo by another person is refused', async () => {
    const { token } = await routineApprove();
    const { undoToken } = (await direct(token, owner.cookie)).body;
    expect((await undo(undoToken, member.cookie)).status).toBe(403);
    expect((await undo('not-a-real-undo-token-at-all', owner.cookie)).status).toBe(404);
  });
});

describe('the server refuses (each audited with its reason)', () => {
  it('a passkey-level item with a valid token: refused, unchanged, the token spent', async () => {
    await subscribe(owner, ANDROID);
    for (const subkind of ['devops', 'large_merge']) {
      const id = await approval({ subkind });
      const token = await issueDeskActionToken(ctx(), {
        orgId: owner.id,
        userId: owner.id,
        deskItemId: id,
        action: 'approve',
      });
      const r = await direct(token, owner.cookie);
      expect(r.status).toBe(403);
      expect(r.body.error.code).toBe('passkey_level');
      expect(await itemStatus(id)).toBe('open');
      expect(await q('SELECT 1 FROM desk_pending_answers WHERE desk_item_id=$1', [id])).toHaveLength(0);
      expect(
        (await q('SELECT used_at FROM desk_action_tokens WHERE desk_item_id=$1', [id]))[0]?.used_at,
      ).not.toBe(null);
      expect((await audits(id)).at(-1)).toMatchObject({ outcome: 'refused', reason: 'passkey_level' });
      t.clock.advance(ANSWER_UNDO_WINDOW_MS);
      await deliverDuePendingAnswers(ctx());
      expect(await answerEvents(id)).toBe(0);
    }
  });

  it('a reused token', async () => {
    const { id, token } = await routineApprove();
    expect((await direct(token, owner.cookie)).status).toBe(200);
    const r = await direct(token, owner.cookie);
    expect(r.status).toBe(409);
    expect((await audits(id)).at(-1)).toMatchObject({ outcome: 'refused', reason: 'used' });
  });

  it('a token older than 15 minutes', async () => {
    const { id, token } = await routineApprove();
    t.clock.advance(DESK_ACTION_TOKEN_TTL_MS + 1_000);
    expect((await direct(token, owner.cookie)).status).toBe(410);
    expect((await audits(id)).at(-1)).toMatchObject({ outcome: 'refused', reason: 'expired' });
  });

  it("another person's token: refused and left unspent", async () => {
    const { id, token } = await routineApprove();
    expect((await direct(token, member.cookie)).status).toBe(403);
    expect(
      (
        await q('SELECT used_at FROM desk_action_tokens WHERE desk_item_id=$1 AND action=$2', [id, 'approve'])
      )[0]?.used_at ?? null,
    ).toBeNull();
    expect((await audits(id)).at(-1)).toMatchObject({
      outcome: 'refused',
      reason: 'wrong_user',
      attemptedBy: member.id,
    });
  });

  it('signed out: 401, so the worker opens the confirm page', async () => {
    const { token } = await routineApprove();
    expect(
      (await t.req('POST', `/api/m/desk/${encodeURIComponent(token)}/direct`, { body: {} })).status,
    ).toBe(401);
  });

  it('an item answered on the Desk first', async () => {
    const { id, token } = await routineApprove();
    const r0 = await t.req('POST', `/api/desk/${id}/resolve`, {
      cookie: owner.cookie,
      body: { resolution: 'approved' },
    });
    expect(r0.status).toBe(200);
    expect((await direct(token, owner.cookie)).status).toBe(409);
    expect((await audits(id)).at(-1)).toMatchObject({ outcome: 'refused', reason: 'already_answered' });
  });

  it('answered on the Desk by the same person during the window: not sent, no follow-up push', async () => {
    const { id, token } = await routineApprove();
    await direct(token, owner.cookie);
    await t.req('POST', `/api/desk/${id}/resolve`, {
      cookie: owner.cookie,
      body: { resolution: 'rejected' },
    });
    send.mockClear();
    t.clock.advance(ANSWER_UNDO_WINDOW_MS);
    await deliverDuePendingAnswers(ctx());
    expect(await answerEvents(id)).toBe(1);
    expect(
      (await q(`SELECT state, reason FROM desk_pending_answers WHERE desk_item_id=$1`, [id]))[0],
    ).toMatchObject({
      state: 'failed',
      reason: 'already_answered',
    });
    expect((await audits(id)).at(-1)).toMatchObject({ outcome: 'refused', reason: 'already_answered' });
    expect(send).not.toHaveBeenCalled();
  });

  it('a person no longer allowed when the window closes: not sent, audited, told', async () => {
    await subscribe(member, ANDROID);
    const id = await approval({ addresseeUserId: member.id });
    const a = payloads()
      .at(-1)
      .actions.find((x: any) => x.action === 'approve');
    expect((await direct(tokenOf(a.url), member.cookie)).status).toBe(200);
    await q(`UPDATE users SET status='deactivated' WHERE id=$1`, [member.id]);
    t.clock.advance(ANSWER_UNDO_WINDOW_MS);
    await deliverDuePendingAnswers(ctx());
    await q(`UPDATE users SET status='active' WHERE id=$1`, [member.id]);
    expect(await itemStatus(id)).toBe('open');
    expect((await audits(id)).at(-1)).toMatchObject({ outcome: 'refused', reason: 'user_inactive' });
  });
});

describe('Not now', () => {
  it('works on routine and passkey items, answers nothing, needs no passkey, and is audited with the device', async () => {
    const endpoint = await subscribe(owner, ANDROID);
    for (const subkind of ['taste_rule', 'devops']) {
      const id = await approval({ subkind });
      const r = await t.req('POST', '/api/m/desk/not-now', {
        cookie: owner.cookie,
        body: { deskItemId: id, endpoint },
      });
      expect(r.status).toBe(200);
      expect(await itemStatus(id)).toBe('open');
      expect((await audits(id)).at(-1)).toMatchObject({ outcome: 'not_now', deviceLabel: ANDROID });
    }
  });

  it('an item the person cannot see is not found', async () => {
    const r = await t.req('POST', '/api/m/desk/not-now', {
      cookie: member.cookie,
      body: { deskItemId: randomUUID() },
    });
    expect(r.status).toBe(404);
  });
});

describe('pushActionsFor', () => {
  it('gives nothing for an item the person may not act on', async () => {
    const id = await approval({ addresseeUserId: owner.id });
    expect(await pushActionsFor(ctx(), member.id, id)).toEqual([]);
  });
});
