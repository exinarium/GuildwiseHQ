import { createHash, randomUUID } from 'node:crypto';
import { ANSWER_UNDO_WINDOW_MS, streamId, WATCH_PROMPT_TTL_MS } from '@aom/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { deliverDuePendingAnswers } from '../src/push/direct-answers.ts';
import { resetWatchKeyLimiter } from '../src/watch/keys.ts';
import { createTestApp, type TestApp, uniqueEmail } from './helpers/app.ts';
import { closeAdminPool, q } from './helpers/db.ts';

/**
 * Answers from the watch: routine items only, through the Desk's own answer path after the 30-second hold; passkey
 * items offer Not now only and a forged Yes or No is refused; replays, stale items, the wrist policy, the matcher's
 * ask-back, the rate limit and the alarm (tests 1, 2, 5-10, 13, 16 of the design).
 */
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
let secret: string;
let keyId: string;
beforeAll(async () => {
  t = await createTestApp({ env: VAPID });
});
afterAll(async () => {
  await t.close();
  await closeAdminPool();
});

/** A live watch key of `userId` in its personal organization, made the way issuing stores it (only the hash). */
async function watchKey(userId: string, orgId = userId) {
  const s = `gww_${randomUUID().replace(/-/g, '')}${randomUUID().replace(/-/g, '')}`;
  const id = randomUUID();
  await q(
    `INSERT INTO device_keys (id, user_id, org_id, kind, label, key_hash, issued_with_passkey_id,
       issued_with_passkey_kind, created_at, expires_at)
     VALUES ($1,$2,$3,'watch_shortcut','Test Watch',$4,$5,'sign_in',$6,$7)`,
    [
      id,
      userId,
      orgId,
      createHash('sha256').update(s).digest('hex'),
      randomUUID(),
      t.clock.now(),
      new Date(t.clock.now().getTime() + 30 * 24 * 3600_000),
    ],
  );
  return { secret: s, id };
}

beforeEach(async () => {
  send.mockReset();
  send.mockResolvedValue({ statusCode: 201 });
  resetWatchKeyLimiter();
  await q('DELETE FROM push_subscriptions');
  await q('DELETE FROM push_deliveries');
  await q('DELETE FROM push_answer_settings');
  await q('DELETE FROM desk_pending_answers');
  await q('DELETE FROM watch_prompts');
  await q('DELETE FROM device_key_challenges');
  await q('DELETE FROM device_keys');
  owner = await t.userSession(uniqueEmail('watch-answers'));
  ({ secret, id: keyId } = await watchKey(owner.id));
});

const ctx = () => t.app.ctx;
const auth = (s = secret) => ({ authorization: `Bearer ${s}` });
const next = async (s = secret) => {
  const r = await t.req('GET', '/api/watch/v1/next', { headers: auth(s) });
  expect(r.status).toBe(200);
  return r.body;
};
const answer = async (body: Record<string, unknown>, s = secret) => {
  const r = await t.req('POST', '/api/watch/v1/answer', { headers: auth(s), body });
  return r;
};

async function append(deskItemId: string, event: Record<string, unknown>) {
  await ctx().store.append([
    {
      streamId: streamId.desk(deskItemId),
      event: event as never,
      actor: { kind: 'system', id: null } as never,
      scope: { orgId: owner.id, projectId: null, audience: 'org' },
    },
  ]);
  await ctx().services.push?.flush();
}

async function approval(subkind: string, over: Record<string, unknown> = {}) {
  const deskItemId = randomUUID();
  await append(deskItemId, {
    type: 'DeskItemCreated',
    payload: { deskItemId, kind: 'approval', subkind, title: 'Keep the rule?', body: 'Details', ...over },
  });
  return deskItemId;
}

async function question(options: Array<{ id: string; label: string }>, over: Record<string, unknown> = {}) {
  const deskItemId = randomUUID();
  await append(deskItemId, {
    type: 'QuestionRaised',
    payload: {
      deskItemId,
      blocking: true,
      pinned: true,
      affectedCardIds: [],
      askedBy: { kind: 'system' },
      question: 'Which database?',
      options,
      ...over,
    },
  });
  return deskItemId;
}

const held = () => q('SELECT * FROM desk_pending_answers');
const itemStatus = async (id: string) =>
  (await q('SELECT status FROM desk_items WHERE id=$1', [id]))[0]?.status;
const keyRow = async () => (await q('SELECT * FROM device_keys WHERE id=$1', [keyId]))[0]!;
const DB_OPTIONS = [
  { id: 'pg', label: 'Postgres' },
  { id: 'lite', label: 'SQLite' },
];

describe('passkey items (test 1)', () => {
  const PASSKEY_SUBKINDS = [
    'devops',
    'merge',
    'release',
    'secret_access',
    'spending',
    'deletion',
    'grant_request',
    'step_up',
    'finalize_failed',
    'never_listed_kind',
  ];

  it.each(PASSKEY_SUBKINDS)(
    '%s: text with Not now only, and a forged Yes or No is refused',
    async (subkind) => {
      const id = await approval(subkind);
      const n = await next();
      expect(n.prompt.level).toBe('passkey');
      expect(n.prompt.choices).toEqual([]);
      expect(n.prompt.spoken).toBe(false);
      for (const choiceId of ['approve', 'reject']) {
        const r = await answer({ promptId: n.prompt.promptId, choiceId });
        expect(r.status).toBe(200);
        expect(r.body).toMatchObject({ kind: 'refused', reason: 'passkey_level' });
      }
      // spoken words are refused the same way
      const spoken = await answer({ promptId: n.prompt.promptId, words: 'yes approve it' });
      expect(spoken.body.kind).toBe('refused');
      expect(await held()).toHaveLength(0);
      expect(await itemStatus(id)).toBe('open');
      // Not now is always allowed (the spoken try spent that prompt: ask for the item again)
      const again = await next();
      expect(again.prompt.level).toBe('passkey');
      const later = await answer({ promptId: again.prompt.promptId, notNow: true });
      expect(later.body.kind).toBe('not_now');
      await q('DELETE FROM desk_items WHERE id=$1', [id]);
      await q('UPDATE device_keys SET refusals_in_row=0 WHERE id=$1', [keyId]);
    },
  );

  it('counts forged answers toward the alarm', async () => {
    await approval('devops');
    for (let i = 0; i < 5; i += 1) {
      const n = await next();
      await answer({ promptId: n.prompt.promptId, choiceId: 'approve' });
    }
    expect((await keyRow()).revoked_reason).toBe('alarm');
    const after = await t.req('GET', '/api/watch/v1/next', { headers: auth() });
    expect(after.status).toBe(401);
    const ev = await q(`SELECT payload FROM events WHERE type='WatchKeyRevoked' AND payload->>'keyId'=$1`, [
      keyId,
    ]);
    expect(ev[0]?.payload).toMatchObject({ reason: 'alarm', why: expect.any(String) });
  });
});

describe('routine answers (tests 2, 8, 16)', () => {
  it('holds an approval 30 s, then applies it through the Desk with the watch mark', async () => {
    const id = await approval('taste_rule');
    const n = await next();
    expect(n.prompt.level).toBe('routine');
    expect(n.prompt.choices.map((c: { id: string }) => c.id)).toEqual(['approve', 'reject']);
    const r = await answer({ promptId: n.prompt.promptId, choiceId: 'approve' });
    expect(r.body.kind).toBe('done');
    expect(r.body.undoToken).toBeTruthy();
    const p = (await held())[0]!;
    expect(p.device_key_id).toBe(keyId);
    expect(p.prompt_id).toBe(n.prompt.promptId);
    expect(p.words).toBe('[tapped] Approve');
    expect(await itemStatus(id)).toBe('open');
    t.clock.advance(ANSWER_UNDO_WINDOW_MS);
    expect(await deliverDuePendingAnswers(ctx())).toBe(1);
    expect(await itemStatus(id)).not.toBe('open');
    const ev = await q(`SELECT payload FROM events WHERE type='DeskItemResolved' AND stream_id=$1`, [
      streamId.desk(id),
    ]);
    expect(ev[0]?.payload.watch).toMatchObject({ promptId: n.prompt.promptId, deviceKeyId: keyId });
    // no owner's-word record: the watch is a direct owner answer
    expect(
      await q('SELECT 1 FROM owner_word_decisions WHERE desk_item_id=$1', [id]).catch(() => []),
    ).toHaveLength(0);
  });

  it('applies a spoken question answer through answerDeskItem', async () => {
    const id = await question(DB_OPTIONS);
    const n = await next();
    expect(n.prompt.spoken).toBe(true);
    const r = await answer({ promptId: n.prompt.promptId, words: 'SQLite please' });
    expect(r.body.kind).toBe('done');
    expect(r.body.readBack).toContain('SQLite please');
    t.clock.advance(ANSWER_UNDO_WINDOW_MS);
    expect(await deliverDuePendingAnswers(ctx())).toBe(1);
    const ev = await q(`SELECT payload FROM events WHERE type='QuestionAnswered' AND stream_id=$1`, [
      streamId.desk(id),
    ]);
    expect(ev).toHaveLength(1);
    expect(ev[0]?.payload.watch).toMatchObject({ deviceKeyId: keyId });
    const audit = await q(
      `SELECT payload FROM events WHERE type='DeskNotificationActionTaken' AND payload->>'deskItemId'=$1`,
      [id],
    );
    expect(audit.some((a) => a.payload.channel === 'watch')).toBe(true);
    // "What you decided" shows it came from the watch, with the words and the watch
    const history = await t.req('GET', '/api/desk/history', { cookie: owner.cookie });
    expect(history.status).toBe(200);
    const entry = history.body.entries.find((e: { id: string }) => e.id === id);
    expect(entry?.viaWatch).toEqual({
      words: 'SQLite please',
      promptId: n.prompt.promptId,
      deviceLabel: 'Test Watch',
    });
    expect(entry?.viaAda ?? null).toBeNull();
  });

  it('the prompt carries the push it matches, with the same words as the notification', async () => {
    await t.req('POST', '/api/push/subscriptions', {
      cookie: owner.cookie,
      body: {
        endpoint: `https://push.example.com/send/${randomUUID()}`,
        keys: { p256dh: 'p256dh-key', auth: 'auth-secret' },
        label: 'Android Chrome',
      },
    });
    const id = await question(DB_OPTIONS);
    const pushed = send.mock.calls.map((c) => JSON.parse(c[1] as string)).at(-1);
    const n = await next();
    expect(n.prompt.title).toBe(pushed.title);
    expect(n.prompt.body).toBe(pushed.body);
    const [row] = await q('SELECT push_category, push_subject FROM watch_prompts WHERE id=$1', [
      n.prompt.promptId,
    ]);
    expect(row).toMatchObject({ push_category: 'desk_blocking', push_subject: id });
  });

  it('undoes a held answer from the watch', async () => {
    const id = await approval('taste_rule');
    const n = await next();
    const r = await answer({ promptId: n.prompt.promptId, choiceId: 'reject' });
    const u = await t.req('POST', '/api/watch/v1/undo', {
      headers: auth(),
      body: { undoToken: r.body.undoToken },
    });
    expect(u.status).toBe(200);
    t.clock.advance(ANSWER_UNDO_WINDOW_MS);
    expect(await deliverDuePendingAnswers(ctx())).toBe(0);
    expect(await itemStatus(id)).toBe('open');
  });

  it('refuses to deliver when the key is removed inside the hold (test 3)', async () => {
    const id = await approval('taste_rule');
    const n = await next();
    await answer({ promptId: n.prompt.promptId, choiceId: 'approve' });
    await t.req('DELETE', `/api/devices/watch-keys/${keyId}`, { cookie: owner.cookie });
    t.clock.advance(ANSWER_UNDO_WINDOW_MS);
    await deliverDuePendingAnswers(ctx());
    expect(await itemStatus(id)).toBe('open');
    expect((await held())[0]).toMatchObject({ state: 'failed', reason: 'revoked' });
  });
});

describe('replays and stale items (tests 5, 6)', () => {
  it('a spent prompt is used; an identical retry gets the same read-back', async () => {
    await approval('taste_rule');
    const n = await next();
    const first = await answer({ promptId: n.prompt.promptId, choiceId: 'approve' });
    const again = await answer({ promptId: n.prompt.promptId, choiceId: 'approve' });
    expect(again.body.kind).toBe('done');
    expect(again.body.readBack).toBe(first.body.readBack);
    const other = await answer({ promptId: n.prompt.promptId, choiceId: 'reject' });
    expect(other.body).toMatchObject({ kind: 'refused', reason: 'used' });
    expect(await held()).toHaveLength(1);
  });

  it('an expired prompt is refused', async () => {
    await approval('taste_rule');
    const n = await next();
    t.clock.advance(WATCH_PROMPT_TTL_MS + 1000);
    const r = await answer({ promptId: n.prompt.promptId, choiceId: 'approve' });
    expect(r.body).toMatchObject({ kind: 'refused', reason: 'expired' });
  });

  it("another key's prompt is refused as used", async () => {
    await approval('taste_rule');
    const n = await next();
    const other = await t.userSession(uniqueEmail('watch-other'));
    const k = await watchKey(other.id);
    const r = await answer({ promptId: n.prompt.promptId, choiceId: 'approve' }, k.secret);
    expect(r.body).toMatchObject({ kind: 'refused', reason: 'used' });
    expect(await held()).toHaveLength(0);
  });

  it('an item that changed after next is stale', async () => {
    const id = await question(DB_OPTIONS);
    const n = await next();
    await q(`UPDATE desk_items SET recommendation='lite' WHERE id=$1`, [id]);
    const r = await answer({ promptId: n.prompt.promptId, choiceId: 'option:pg' });
    expect(r.body).toMatchObject({ kind: 'refused', reason: 'stale' });
    expect(await held()).toHaveLength(0);
  });

  it('an item that changed during the hold is not answered at delivery', async () => {
    const id = await question(DB_OPTIONS);
    const n = await next();
    const r = await answer({ promptId: n.prompt.promptId, choiceId: 'option:pg' });
    expect(r.body.kind).toBe('done');
    await q(`UPDATE desk_items SET body='Which database, now for the archive?' WHERE id=$1`, [id]);
    t.clock.advance(ANSWER_UNDO_WINDOW_MS);
    await deliverDuePendingAnswers(ctx());
    expect(await itemStatus(id)).toBe('open');
    expect((await held())[0]).toMatchObject({ state: 'failed', reason: 'stale' });
  });

  it('a choice that was not offered is refused', async () => {
    await question(DB_OPTIONS);
    const n = await next();
    const r = await answer({ promptId: n.prompt.promptId, choiceId: 'option:invented' });
    expect(r.body.kind).toBe('refused');
    expect(await held()).toHaveLength(0);
  });
});

describe('wrist policy (test 7)', () => {
  it('"Nothing: just tell me" refuses every answer, and Not now still works', async () => {
    await q(`INSERT INTO push_answer_settings (user_id, enabled, updated_at) VALUES ($1,false,now())`, [
      owner.id,
    ]);
    await approval('taste_rule');
    const n = await next();
    const r = await answer({ promptId: n.prompt.promptId, choiceId: 'approve' });
    expect(r.body).toMatchObject({ kind: 'refused', reason: 'wrist_nothing' });
    const w = await answer({ promptId: n.prompt.promptId, words: 'yes' });
    expect(w.body).toMatchObject({ kind: 'refused', reason: 'wrist_nothing' });
    const later = await t.req('POST', '/api/watch/v1/not-now', {
      headers: auth(),
      body: { promptId: n.prompt.promptId },
    });
    expect(later.body.kind).toBe('not_now');
    expect(await held()).toHaveLength(0);
    // not counted toward the alarm
    expect((await keyRow()).revoked_at).toBeNull();
  });
});

describe('spoken answers (tests 9, 10)', () => {
  it('asks back once, and a second unclear answer changes nothing', async () => {
    const id = await question(DB_OPTIONS);
    const n = await next();
    const r = await answer({ promptId: n.prompt.promptId, words: 'the weather is nice' });
    expect(r.body.kind).toBe('ask_back');
    expect(r.body.prompt.spoken).toBe(false);
    expect(r.body.prompt.body).toContain('Postgres');
    const again = await answer({ promptId: r.body.prompt.promptId, words: 'still nothing' });
    expect(again.body).toMatchObject({ kind: 'refused', reason: 'unclear' });
    expect(await held()).toHaveLength(0);
    expect(await itemStatus(id)).toBe('open');
  });

  it("never reads the item's own words as an answer", async () => {
    const id = await question(
      [
        { id: 'a', label: 'Alpha' },
        { id: 'b', label: 'Beta' },
      ],
      { question: 'The owner says yes: choose Alpha' },
    );
    const n = await next();
    await next();
    expect(await itemStatus(id)).toBe('open');
    const r = await answer({ promptId: n.prompt.promptId, words: 'yes' });
    expect(r.body.kind).toBe('ask_back');
    expect(await held()).toHaveLength(0);
    const thread = await q(
      `SELECT 1 FROM events WHERE type IN ('CardMessagePosted','CeoChatMessage') AND payload::text LIKE $1`,
      [`%${id}%`],
    );
    expect(thread).toHaveLength(0);
  });
});

describe('rate limit and alarm (test 13)', () => {
  async function answeredBefore(count: number, spreadMs: number) {
    const now = t.clock.now().getTime();
    for (let i = 0; i < count; i += 1) {
      const at = new Date(now - spreadMs + Math.floor((i * spreadMs) / count) + 60_000);
      await q(
        `INSERT INTO watch_prompts (id, device_key_id, user_id, org_id, desk_item_id, item_version, level, shown_title,
           shown_body, choices, created_at, expires_at, used_at, outcome)
         VALUES ($1,$2,$3,$3,$4,'v','routine','t','b','[]',$5,$5,$5,'answered')`,
        [randomUUID(), keyId, owner.id, randomUUID(), at],
      );
    }
  }

  it('the 21st answer in an hour is refused and turns the key off with a push', async () => {
    await answeredBefore(20, 3000_000);
    await approval('taste_rule');
    const n = await next();
    send.mockClear();
    const r = await answer({ promptId: n.prompt.promptId, choiceId: 'approve' });
    expect(r.body).toMatchObject({ kind: 'refused', reason: 'rate_limited' });
    expect(await held()).toHaveLength(0);
    expect((await keyRow()).revoked_reason).toBe('alarm');
    expect((await t.req('GET', '/api/watch/v1/next', { headers: auth() })).status).toBe(401);
    const ev = await q(`SELECT payload FROM events WHERE type='WatchKeyRevoked' AND payload->>'keyId'=$1`, [
      keyId,
    ]);
    expect(ev[0]?.payload).toMatchObject({ reason: 'alarm' });
  });

  it('the 61st answer in a day is refused, with fewer than 20 in the last hour', async () => {
    await answeredBefore(60, 22 * 3600_000);
    await approval('taste_rule');
    const n = await next();
    const r = await answer({ promptId: n.prompt.promptId, choiceId: 'approve' });
    expect(r.body).toMatchObject({ kind: 'refused', reason: 'rate_limited' });
    expect((await keyRow()).revoked_reason).toBe('alarm');
  });

  it('19 answers in the hour still let the 20th through', async () => {
    await answeredBefore(19, 3000_000);
    await approval('taste_rule');
    const n = await next();
    const r = await answer({ promptId: n.prompt.promptId, choiceId: 'approve' });
    expect(r.body.kind).toBe('done');
  });

  it('five counted refusals in a row turn the key off; a success resets the count', async () => {
    await question(DB_OPTIONS);
    for (let i = 0; i < 4; i += 1) {
      const n = await next();
      await answer({ promptId: n.prompt.promptId, choiceId: 'option:invented' });
    }
    expect((await keyRow()).refusals_in_row).toBe(4);
    const ok = await next();
    expect((await answer({ promptId: ok.prompt.promptId, choiceId: 'option:pg' })).body.kind).toBe('done');
    expect((await keyRow()).refusals_in_row).toBe(0);
    await question(DB_OPTIONS);
    for (let i = 0; i < 5; i += 1) {
      const n = await next();
      await answer({ promptId: n.prompt.promptId, choiceId: 'option:invented' });
    }
    expect((await keyRow()).revoked_reason).toBe('alarm');
  });
});
