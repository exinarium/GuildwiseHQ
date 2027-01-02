import { randomUUID } from 'node:crypto';
import {
  byUrgency,
  type DeskActionKind,
  WATCH_NOT_NOW_SNOOZE_MS,
  WATCH_PROMPT_TTL_MS,
  WATCH_WORDS,
  type WatchChoice,
  type WatchNextResponse,
  type WatchPrompt,
} from '@aom/shared';
import type { AuthSession } from '../auth/sessions.ts';
import { factsOf, NOT_LISTED } from '../ceo/desk-chat.ts';
import { canonicalJson } from '../commands/desk-passkey.ts';
import type { Ctx } from '../context.ts';
import { sha256Hex } from '../crypto.ts';
import { exec, one, type Queryable, type Row, rows } from '../db/sql.ts';
import { deskDecisionOf } from '../desk/choices.ts';
import { CEO_NAME_SQL } from '../push/ceo-name.ts';
import { isRoutine, mayAct, needsStepUpToApprove, quickActionsOf } from '../push/desk-actions.ts';
import { approvalPushInput, deskNoticeText, fitNotice } from '../push/notifier.ts';
import { deskPushText } from '../push/watch-text.ts';
import { DESK_VISIBLE } from '../queries/desk.ts';
import { DESK_WAITING_SQL } from '../queries/desk-attention.ts';
import type { DeviceKeyRow } from './keys.ts';

/** The item with everything the watch reads: level, choices, words, version, the Desk order and who may act. */
export const WATCH_ITEM_SELECT = `
SELECT d.*, c.owner_user_id AS card_owner, c.decision_policy AS card_policy, c.ref AS card_ref, c.title AS card_title,
       c.base_branch AS card_base_branch, c.stage AS card_stage, c.head_sha AS card_head_sha,
       ${CEO_NAME_SQL} AS ceo_name,
       (SELECT count(*)::int FROM card_dependencies cd JOIN cards dc ON dc.id = cd.card_id
         WHERE d.card_id IS NOT NULL AND cd.depends_on_card_id = d.card_id
           AND dc.status NOT IN ('done','cancelled')) AS open_dependents
  FROM desk_items d LEFT JOIN cards c ON c.id = d.card_id`;

export const loadWatchItem = (db: Queryable, itemId: string, lock = false) =>
  one(db, `${WATCH_ITEM_SELECT} WHERE d.id=$1${lock ? ' FOR UPDATE OF d' : ''}`, [itemId]);

/** A card's design gate: the approval step is raised as a question (Approve / Send back) carrying `data.design`. */
const isDesignApproval = (row: Row): boolean =>
  row.subkind === 'approval_step' &&
  !!row.data &&
  typeof row.data === 'object' &&
  typeof (row.data as Record<string, unknown>).design === 'object' &&
  (row.data as Record<string, unknown>).design !== null;

/** What the item looks like now: a changed status, options, advice, card head or stage makes a prompt stale. */
export function itemVersion(row: Row): string {
  const data = (row.data ?? {}) as Record<string, unknown>;
  return sha256Hex(
    canonicalJson({
      status: row.status ?? null,
      title: row.title ?? null,
      body: row.body ?? null,
      options: row.options ?? null,
      recommendation: row.recommendation ?? null,
      ceoRecommendation: row.ceo_recommendation ?? null,
      cardHeadSha: row.card_head_sha ?? null,
      cardStage: row.card_stage ?? null,
      stageId: data.stageId ?? null,
      design: data.design ?? null,
    }),
  );
}

/** routine when the server's level table says so; anything else (or unreadable) is passkey. */
export const watchLevelOf = (row: Row): 'routine' | 'passkey' => (isRoutine(row) ? 'routine' : 'passkey');

/** A registry choice id as a watch choice id (`approved` → `approve`, `rejected`/`send_back` → `reject`, X → `option:X`). */
function watchIdOf(choiceId: string): string {
  if (choiceId === 'approved') return 'approve';
  if (choiceId === 'rejected' || choiceId === 'send_back') return 'reject';
  return `option:${choiceId}`;
}

/**
 * The choices the watch offers on an item: the notification's one-tap choices for questions and approvals, and Approve /
 * Send back for a design approval. Nothing else (the watch then shows text with Not now). A passkey-level item and a
 * step-up approve never get choices. The recommendation is Ada's or the asker's only.
 */
export function watchChoicesOf(row: Row): WatchChoice[] {
  if (row.status !== 'open' || watchLevelOf(row) !== 'routine') return [];
  const base: { id: DeskActionKind; label: string }[] = isDesignApproval(row)
    ? [
        { id: 'approve', label: 'Approve' },
        { id: 'reject', label: 'Send back' },
      ]
    : quickActionsOf(row).map((q) => ({ id: q.kind, label: q.label }));
  const allowed = base.filter((c) => !needsStepUpToApprove(row, c.id));
  let recommended: string | null = null;
  try {
    const rec = deskDecisionOf(row)?.recommended;
    if (rec && (rec.by === 'ada' || rec.by === 'asker')) recommended = watchIdOf(rec.choiceId);
  } catch {
    recommended = null;
  }
  return allowed
    .slice(0, 4)
    .map((c) => ({ id: c.id, label: c.label.slice(0, 40), recommended: c.id === recommended }));
}

/** The words of the item's own notification (the watch shows exactly what the push said). */
export function promptWords(row: Row): { title: string; body: string } {
  if (row.subkind === 'approval_step' && row.card_ref)
    return fitNotice({
      ...deskPushText(
        approvalPushInput({ ref: row.card_ref, title: row.card_title ?? row.title }, null, row),
      ),
      fitted: true,
    });
  return fitNotice(deskNoticeText(row));
}

/** The push this item raises: card approvals under owner_approvals, everything else under desk_blocking. */
export function pushRefOf(row: Row): { category: string; subject: string } {
  if (row.subkind === 'approval_step' && row.card_id)
    return { category: 'owner_approvals', subject: `approval:${row.card_id}` };
  return { category: 'desk_blocking', subject: row.id };
}

/** The items waiting for the key's person in the key's organization that the watch may show, most urgent first. */
async function waitingFor(ctx: Ctx, key: DeviceKeyRow, userId: string): Promise<Row[]> {
  const list = await rows(
    ctx.pool,
    `${WATCH_ITEM_SELECT}
      WHERE d.org_id = $2 AND ${DESK_VISIBLE} AND ${DESK_WAITING_SQL}
        AND COALESCE(d.subkind, '') <> ALL($3::text[])
        AND NOT EXISTS (SELECT 1 FROM desk_pending_answers p WHERE p.desk_item_id = d.id AND p.state = 'pending')`,
    [userId, key.org_id, NOT_LISTED],
  );
  const since = new Date(ctx.clock.now().getTime() - WATCH_NOT_NOW_SNOOZE_MS);
  const snoozed = await rows<{ desk_item_id: string; item_version: string }>(
    ctx.pool,
    `SELECT desk_item_id, item_version FROM watch_prompts
      WHERE device_key_id=$1 AND outcome='not_now' AND used_at > $2`,
    [key.id, since],
  );
  const out: Row[] = [];
  for (const r of list) {
    if (snoozed.some((s) => s.desk_item_id === r.id && s.item_version === itemVersion(r))) continue;
    if (!(await mayAct(ctx, userId, r))) continue;
    out.push(r);
  }
  return out
    .map((r) => ({ r, f: factsOf(r) }))
    .sort((a, b) => byUrgency(a.f, b.f))
    .map((x) => x.r);
}

/** Writes one prompt row for an item and returns what the watch shows. */
export async function makePrompt(
  ctx: Ctx,
  key: DeviceKeyRow,
  row: Row,
  more: number,
  askBackOf: { id: string; choices: WatchChoice[]; title: string; body: string } | null = null,
): Promise<WatchPrompt> {
  const level = watchLevelOf(row);
  const choices = askBackOf ? askBackOf.choices : level === 'routine' ? watchChoicesOf(row) : [];
  const words = askBackOf ? { title: askBackOf.title, body: askBackOf.body } : promptWords(row);
  const ref = pushRefOf(row);
  const sent = await one<{ sent_at: Date | null }>(
    ctx.pool,
    `SELECT sent_at FROM push_deliveries WHERE user_id=$1 AND category=$2 AND subject=$3`,
    [key.user_id, ref.category, ref.subject],
  ).catch(() => null);
  const id = randomUUID();
  const now = ctx.clock.now();
  await exec(
    ctx.pool,
    `INSERT INTO watch_prompts (id, device_key_id, user_id, org_id, desk_item_id, item_version, level, shown_title,
       shown_body, choices, push_category, push_subject, push_sent_at, ask_back_of, created_at, expires_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
    [
      id,
      key.id,
      key.user_id,
      key.org_id,
      row.id,
      itemVersion(row),
      level,
      words.title,
      words.body,
      JSON.stringify(choices),
      ref.category,
      ref.subject,
      sent?.sent_at ?? null,
      askBackOf?.id ?? null,
      now,
      new Date(now.getTime() + WATCH_PROMPT_TTL_MS),
    ],
  );
  return {
    promptId: id,
    title: words.title,
    body: words.body,
    level,
    choices,
    spoken: level === 'routine' && choices.length > 0 && !askBackOf,
    more,
  };
}

/** How many items wait for the key's person (after the watch's own skips). */
export async function waitingCount(ctx: Ctx, key: DeviceKeyRow, userId: string): Promise<number> {
  return (await waitingFor(ctx, key, userId)).length;
}

/** `GET /api/watch/v1/next`: the most urgent waiting item as one prompt, or all clear. */
export async function nextPrompt(
  ctx: Ctx,
  key: DeviceKeyRow,
  user: AuthSession['user'],
): Promise<WatchNextResponse> {
  const list = await waitingFor(ctx, key, user.id);
  const first = list[0];
  if (!first) return { prompt: null, allClear: true, text: WATCH_WORDS.allClear };
  return { prompt: await makePrompt(ctx, key, first, list.length - 1), allClear: false };
}
