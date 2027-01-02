import { randomUUID } from 'node:crypto';
import {
  ANSWER_UNDO_WINDOW_MS,
  WATCH_ANSWERS_PER_DAY,
  WATCH_ANSWERS_PER_HOUR,
  WATCH_REFUSALS_ALARM,
  WATCH_WORDS,
  type WatchAnswerRequest,
  type WatchAnswerResponse,
  type WatchChoice,
  type WatchRefusal,
  type WatchUndoResponse,
  watchRefusalText,
} from '@aom/shared';
import { signValue, verifySigned } from '../auth/secrets.ts';
import type { AuthSession } from '../auth/sessions.ts';
import type { Ctx } from '../context.ts';
import { sha256Hex } from '../crypto.ts';
import { exec, one, type Row } from '../db/sql.ts';
import { withAppendTx } from '../db/tx.ts';
import { answerSettingFor } from '../push/answer-setting.ts';
import { mayAct } from '../push/desk-actions.ts';
import { audit, type PendingRow, UNDO_PURPOSE, undoHeldAnswer } from '../push/direct-answers.ts';
import { sendToUser } from '../push/sender.ts';
import { type DeviceKeyRow, revokeWatchKey } from './keys.ts';
import { matchWords } from './match.ts';
import {
  itemVersion,
  loadWatchItem,
  makePrompt,
  waitingCount,
  watchChoicesOf,
  watchLevelOf,
} from './prompts.ts';

interface PromptRow extends Row {
  id: string;
  device_key_id: string;
  user_id: string;
  org_id: string;
  desk_item_id: string;
  item_version: string;
  level: 'routine' | 'passkey';
  shown_title: string;
  shown_body: string;
  choices: WatchChoice[];
  ask_back_of: string | null;
  expires_at: Date;
  used_at: Date | null;
  outcome: string | null;
  answer_hash: string | null;
  pending_id: string | null;
}

/** Refusals that count toward the alarm (five in a row turn the key off). */
const COUNTED: ReadonlySet<WatchRefusal> = new Set([
  'passkey_level',
  'not_allowed',
  'not_on_watch',
  'stale',
  'used',
]);

const refused = (reason: WatchRefusal): WatchAnswerResponse => ({
  kind: 'refused',
  reason,
  text: watchRefusalText(reason),
});

/** The read-back line: what was done, and what was heard. */
function doneLine(item: Row, action: string, label: string): string {
  const ref = item.card_ref ? `${item.card_ref} ` : '';
  if (item.subkind === 'approval_step')
    return action === 'approve' ? `Approved ${ref}design` : `Sent ${ref}design back`;
  if (action === 'approve') return `Approved ${ref}${item.kind === 'approval' ? '' : 'it'}`.trim();
  if (action === 'reject') return `Rejected ${ref}`.trim();
  return `Answered ${ref}"${label}"`.replace('  ', ' ');
}

/**
 * The alarm: the key is turned off at once and the person's devices are told why. Fired by going over the rate limit and
 * by five counted refusals in a row.
 */
export async function fireAlarm(ctx: Ctx, key: DeviceKeyRow, why: 'rate' | 'refusals'): Promise<void> {
  const words = why === 'rate' ? 'too many answers' : 'refused answers in a row';
  const done = await revokeWatchKey(ctx, key.id, 'alarm', { why: words });
  if (!done) return;
  await sendToUser(
    ctx,
    key.user_id,
    {
      title: 'Watch answers turned off',
      body: `${key.label.slice(0, 50)} was turned off for answers: ${words}. Turn it on again from your phone.`.slice(
        0,
        160,
      ),
      url: '/settings/devices',
      tag: `watch_key:${key.id}`,
      badge: 0,
    },
    { urgency: 'high' },
  ).catch(() => undefined);
}

async function countRefusal(ctx: Ctx, key: DeviceKeyRow, reason: WatchRefusal): Promise<void> {
  if (!COUNTED.has(reason)) return;
  const r = await one<{ refusals_in_row: number }>(
    ctx.pool,
    `UPDATE device_keys SET refusals_in_row = refusals_in_row + 1 WHERE id=$1 AND revoked_at IS NULL
      RETURNING refusals_in_row`,
    [key.id],
  );
  if (r && r.refusals_in_row >= WATCH_REFUSALS_ALARM) await fireAlarm(ctx, key, 'refusals');
}

/** How many answers this key gave in the last hour and day. */
async function answeredSince(ctx: Ctx, keyId: string, ms: number): Promise<number> {
  const r = await one<{ n: number }>(
    ctx.pool,
    `SELECT count(*)::int AS n FROM watch_prompts WHERE device_key_id=$1 AND outcome='answered' AND used_at > $2`,
    [keyId, new Date(ctx.clock.now().getTime() - ms)],
  );
  return r?.n ?? 0;
}

const requestHash = (req: WatchAnswerRequest): string =>
  sha256Hex('choiceId' in req ? `choice:${req.choiceId}` : 'words' in req ? `words:${req.words}` : 'not_now');

/**
 * `POST /api/watch/v1/answer`: one answer to one prompt. Everything is re-checked from the database row: the level, the
 * choices, the item version, who may act. A routine answer is held for the undo window (as a notification button's) and
 * delivered later as the person, with device `watch`. A passkey-level item can only be put away (Not now).
 */
export async function answerWatchPrompt(
  ctx: Ctx,
  key: DeviceKeyRow,
  user: AuthSession['user'],
  req: WatchAnswerRequest,
): Promise<WatchAnswerResponse> {
  const now = ctx.clock.now();
  const prompt = await one<PromptRow>(ctx.pool, 'SELECT * FROM watch_prompts WHERE id=$1', [req.promptId]);
  const device = { deviceId: key.id, deviceLabel: key.label };
  const auditRefusal = async (reason: WatchRefusal, p: PromptRow | null, action = 'watch') => {
    if (p)
      await audit(
        ctx,
        {
          orgId: p.org_id,
          deskItemId: p.desk_item_id,
          userId: key.user_id,
          action,
          outcome: 'refused',
          reason,
          device,
          channel: 'watch',
          promptId: p.id,
          ...('words' in req ? { words: req.words } : {}),
        },
        key.user_id,
      ).catch((e) => ctx.log.warn({ err: e }, 'audit failed'));
  };
  const refuse = async (
    reason: WatchRefusal,
    p: PromptRow | null,
    action?: string,
  ): Promise<WatchAnswerResponse> => {
    await auditRefusal(reason, p, action);
    await countRefusal(ctx, key, reason);
    return refused(reason);
  };
  // 1. The prompt must be this key's own.
  if (!prompt || prompt.device_key_id !== key.id) return refuse('used', null);
  const hash = requestHash(req);
  // 2. A spent prompt: an identical retry gets the first read-back again.
  if (prompt.used_at) {
    if (prompt.answer_hash === hash && prompt.pending_id) {
      const p = await one<PendingRow>(ctx.pool, 'SELECT * FROM desk_pending_answers WHERE id=$1', [
        prompt.pending_id,
      ]);
      const item = await loadWatchItem(ctx.pool, prompt.desk_item_id);
      if (p && item)
        return {
          kind: 'done',
          readBack: WATCH_WORDS.readBack(
            doneLine(item, p.action, p.answer_label),
            p.words?.startsWith('[tapped]') ? null : (p.words ?? null),
          ),
          undoToken: await signValue(ctx, UNDO_PURPOSE, p.id),
          undoUntil: p.deadline.toISOString(),
          more: await waitingCount(ctx, key, user.id),
        };
    }
    if (prompt.answer_hash === hash && prompt.outcome === 'not_now')
      return { kind: 'not_now', text: WATCH_WORDS.notNow, more: await waitingCount(ctx, key, user.id) };
    return refuse('used', prompt);
  }
  if (prompt.expires_at.getTime() <= now.getTime()) return refuse('expired', prompt);

  // 3. Not now: always allowed, on any item, whatever the wrist policy.
  if ('notNow' in req) {
    const r = await ctx.pool.query(
      `UPDATE watch_prompts SET used_at=$2, outcome='not_now', answer_hash=$3 WHERE id=$1 AND used_at IS NULL`,
      [prompt.id, now, hash],
    );
    if (!r.rowCount) return refuse('used', prompt);
    await audit(
      ctx,
      {
        orgId: prompt.org_id,
        deskItemId: prompt.desk_item_id,
        userId: key.user_id,
        action: 'not_now',
        outcome: 'not_now',
        device,
        channel: 'watch',
        promptId: prompt.id,
      },
      key.user_id,
    );
    return { kind: 'not_now', text: WATCH_WORDS.notNow, more: await waitingCount(ctx, key, user.id) };
  }

  // 4. The wrist policy "Nothing: just tell me".
  if ((await answerSettingFor(ctx, user.id)).wristPolicy === 'nothing') {
    await auditRefusal('wrist_nothing', prompt);
    return refused('wrist_nothing');
  }

  // 5. Spoken words: matched against the prompt's own choices only.
  let choiceId: string;
  let words: string | null = null;
  if ('words' in req) {
    words = req.words;
    const item = await loadWatchItem(ctx.pool, prompt.desk_item_id);
    const m = matchWords(req.words, {
      choices: prompt.choices,
      cardRef: (item?.card_ref as string | null) ?? null,
      approval: item?.kind === 'approval',
    });
    if (m.kind === 'not_now') return answerWatchPrompt(ctx, key, user, { promptId: prompt.id, notNow: true });
    if (m.kind === 'ask_back') {
      const spent = await ctx.pool.query(
        `UPDATE watch_prompts SET used_at=$2, outcome=$3, answer_hash=$4 WHERE id=$1 AND used_at IS NULL`,
        [
          prompt.id,
          now,
          prompt.ask_back_of || prompt.choices.length < 2 || !item ? 'refused' : 'asked_back',
          hash,
        ],
      );
      if (!spent.rowCount) return refuse('used', prompt);
      // One ask-back per item: a second unclear answer changes nothing.
      if (prompt.ask_back_of || prompt.choices.length < 2 || !item) {
        await auditRefusal('unclear', prompt);
        return refused('unclear');
      }
      const [a, b] = prompt.choices;
      const ref = (item.card_ref as string | null) ?? 'this item';
      const askBack = await makePrompt(ctx, key, item, 0, {
        id: prompt.id,
        choices: prompt.choices,
        title: prompt.shown_title,
        body: WATCH_WORDS.askBack(ref, a!.label, b!.label),
      });
      return { kind: 'ask_back', prompt: askBack };
    }
    choiceId = m.choiceId;
  } else choiceId = req.choiceId;

  // 6. The rate limit: over it, refused and the alarm fires.
  if (
    (await answeredSince(ctx, key.id, 3600_000)) >= WATCH_ANSWERS_PER_HOUR ||
    (await answeredSince(ctx, key.id, 24 * 3600_000)) >= WATCH_ANSWERS_PER_DAY
  ) {
    await auditRefusal('rate_limited', prompt, choiceId);
    await fireAlarm(ctx, key, 'rate');
    return refused('rate_limited');
  }

  // 7. One transaction: re-check everything from the row, spend the prompt, hold the answer.
  const deadline = new Date(now.getTime() + ANSWER_UNDO_WINDOW_MS);
  const pendingId = randomUUID();
  const done = await withAppendTx(
    ctx.pool,
    async (tx): Promise<{ item: Row; label: string } | { refusal: WatchRefusal }> => {
      const item = await loadWatchItem(tx, prompt.desk_item_id, true);
      if (!item || item.status !== 'open') return { refusal: 'already_answered' };
      if (!(await mayAct(ctx, user.id, item))) return { refusal: 'not_allowed' };
      if (itemVersion(item) !== prompt.item_version) return { refusal: 'stale' };
      if (watchLevelOf(item) !== 'routine' || prompt.level !== 'routine') return { refusal: 'passkey_level' };
      const choice = watchChoicesOf(item).find((c) => c.id === choiceId);
      if (!choice || !prompt.choices.some((c) => c.id === choiceId)) return { refusal: 'not_on_watch' };
      const held = await one(
        tx,
        `SELECT 1 FROM desk_pending_answers WHERE desk_item_id=$1 AND state='pending'`,
        [item.id],
      );
      if (held) return { refusal: 'already_answered' };
      const spent = await tx.query(
        `UPDATE watch_prompts SET used_at=$2, outcome='answered', answer_hash=$3, pending_id=$4
          WHERE id=$1 AND used_at IS NULL AND expires_at > $2`,
        [prompt.id, now, hash, pendingId],
      );
      if (!spent.rowCount) return { refusal: 'used' };
      const label = choice.label;
      await tx.query(
        `INSERT INTO desk_pending_answers (id, org_id, desk_item_id, user_id, token_id, action, answer_label,
           subscription_id, device_label, created_at, deadline, state, device_key_id, prompt_id, words)
         VALUES ($1,$2,$3,$4,$5,$6,$7,NULL,$8,$9,$10,'pending',$11,$12,$13)`,
        [
          pendingId,
          key.org_id,
          item.id,
          user.id,
          prompt.id,
          choiceId,
          label,
          key.label,
          now,
          deadline,
          key.id,
          prompt.id,
          (words ?? `[tapped] ${label}`).slice(0, 500),
        ],
      );
      await exec(tx, 'UPDATE device_keys SET refusals_in_row=0 WHERE id=$1', [key.id]);
      await audit(
        ctx,
        {
          orgId: key.org_id,
          deskItemId: item.id,
          userId: user.id,
          action: choiceId,
          outcome: 'applied',
          device,
          channel: 'watch',
          promptId: prompt.id,
          words: words ?? `[tapped] ${label}`,
          pendingId,
          undoUntil: deadline,
        },
        user.id,
        tx,
      );
      return { item, label };
    },
  );
  if ('refusal' in done) return refuse(done.refusal, prompt, choiceId);

  const readBack = WATCH_WORDS.readBack(doneLine(done.item, choiceId, done.label), words);
  const undoToken = await signValue(ctx, UNDO_PURPOSE, pendingId);
  // 8. Every watch answer is pushed to the person's devices, with Undo.
  await sendToUser(ctx, user.id, {
    title: 'Answered from your watch',
    body: readBack.slice(0, 160),
    url: `/desk#desk-item-${done.item.id}`,
    tag: `watch_answer:${pendingId}`,
    badge: 0,
    deskItemId: done.item.id,
    undoToken,
    undoUntil: deadline.toISOString(),
    actions: [{ action: 'undo', title: 'Undo · 30 s', mode: 'undo', url: `/desk#desk-item-${done.item.id}` }],
  }).catch(() => undefined);
  return {
    kind: 'done',
    readBack,
    undoToken,
    undoUntil: deadline.toISOString(),
    more: await waitingCount(ctx, key, user.id),
  };
}

/** `POST /api/watch/v1/undo`: undoes a held answer this key gave, while its window is open. */
export async function undoWatchAnswer(
  ctx: Ctx,
  key: DeviceKeyRow,
  user: AuthSession['user'],
  undoToken: string,
): Promise<WatchUndoResponse> {
  const more = async () => waitingCount(ctx, key, user.id);
  const id = await verifySigned(ctx, UNDO_PURPOSE, undoToken);
  if (!id || !/^[0-9a-f-]{36}$/i.test(id)) return { text: WATCH_WORDS.tooLate, more: await more() };
  const p = await one<PendingRow>(ctx.pool, 'SELECT * FROM desk_pending_answers WHERE id=$1', [id]);
  if (!p || p.device_key_id !== key.id || p.user_id !== user.id)
    return { text: WATCH_WORDS.tooLate, more: await more() };
  const undone = await undoHeldAnswer(ctx, user.id, p);
  return { text: undone ? WATCH_WORDS.undone : WATCH_WORDS.tooLate, more: await more() };
}
