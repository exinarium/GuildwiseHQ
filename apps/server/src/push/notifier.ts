import {
  DESK_SUBKIND,
  maskText,
  PLATFORM_DESK_SUBKIND,
  type PushAction,
  type PushCategory,
  type PushPayload,
  parseBoardConfig,
  parseDiscoveryConfig,
} from '@aom/shared';
import { SETUP_QUESTION_SQL } from '../bootstrap/question-sql.ts';
import { ceoActive } from '../ceo/state.ts';
import { wakesCeoForDeskItem } from '../ceo/wakes.ts';
import type { Ctx } from '../context.ts';
import { exec, one, type Row, rows } from '../db/sql.ts';
import { isProjectPaused } from '../dispatcher/project-hold.ts';
import type { StoredEvent } from '../eventstore/types.ts';
import { levelOf as deskItemLevel } from '../queries/desk.ts';
import { DESK_WAITING_SQL } from '../queries/desk-attention.ts';
import {
  DESK_RECIPIENT_COLUMNS,
  type DeskRecipientRow,
  deskRecipients,
  orgManagerIds,
} from '../queries/desk-recipients.ts';
import { boardTime, discoveryTime } from '../sessions/time.ts';
import { CEO_NAME_SQL } from './ceo-name.ts';
import { isRoutine, loadDeskItemForPush, pushActionsFor } from './desk-actions.ts';
import { inQuietHours, loadPreferences } from './prefs.ts';
import { badgeCountFor, sendToUser, subscriptionsOf } from './sender.ts';
import { safeBody } from './text.ts';
import { type DeskPushInput, deskPushText, fitBody, fitTitle } from './watch-text.ts';

/** Same thing, same state, within this long: sent once. */
export const DEDUPE_WINDOW_MS = 24 * 3600_000;

export interface PushNotice {
  category: PushCategory;
  /** What it is about (a desk item, a card, a workstation): the dedupe key and the lock-screen `tag`. */
  subject: string;
  /** Changes when the subject's state changes: a different state is sent again within the window. */
  state?: string;
  title: string;
  body: string;
  url: string;
  /** `blocking` goes through quiet hours. */
  priority: 'blocking' | 'normal';
  /** Whose preferences apply (null: the person's default). */
  orgId: string | null;
  /** The person whose action caused it: never notified. */
  actorUserId?: string | null | undefined;
  /** S-B1: notification buttons for one person (a one-tap confirm link each); called only when the notice is really sent. */
  actionsFor?: ((userId: string) => Promise<PushAction[]>) | undefined;
  /** A desk notification: the item and its level (display only), for Not now and the answered notification. */
  desk?: { deskItemId: string; level: 'routine' | 'passkey' } | undefined;
  /** A routine Desk decision: in the person's quiet hours it is held (push_held) and pushed when they end. */
  holdItemId?: string | undefined;
  /** The title and body come from deskPushText: already clean and within the limits. */
  fitted?: boolean | undefined;
}

export { safeBody };

/**
 * Every notification reads in full on a watch: cleaned first, then fitted to the title and body limits. Words built by
 * deskPushText (`fitted`) are already clean; cleaning them again would mask their masks, so they are only fitted.
 */
export function fitNotice(n: { title: string; body: string; fitted?: boolean | undefined }): {
  title: string;
  body: string;
} {
  const title = n.fitted ? n.title : maskText(n.title);
  const body = n.fitted ? n.body : safeBody(n.body, 1000);
  return { title: fitTitle(title), body: fitBody(body) };
}

/**
 * Sends `notice` to each of `userIds` that wants it: category switched on, outside quiet hours (blocking items ignore
 * them), not already sent for this subject in this state within 24 hours, never the actor, and only people with a device.
 * Returns the people it was sent to.
 */
export async function notifyUsers(ctx: Ctx, userIds: string[], notice: PushNotice): Promise<string[]> {
  const sentTo: string[] = [];
  for (const userId of new Set(userIds)) {
    if (notice.actorUserId && notice.actorUserId === userId) continue;
    try {
      if ((await subscriptionsOf(ctx, userId)).length === 0) continue;
      const prefs = await loadPreferences(ctx, userId, notice.orgId);
      if (!prefs.categories[notice.category]) continue;
      if (notice.priority !== 'blocking' || notice.holdItemId) {
        const u = await one<{ timezone: string | null }>(ctx.pool, 'SELECT timezone FROM users WHERE id=$1', [
          userId,
        ]);
        if (inQuietHours(prefs.quietHours, ctx.clock.now(), u?.timezone)) {
          // A routine decision waits for the end of the quiet hours; other normal notices are dropped, as before.
          if (notice.holdItemId && notice.orgId)
            await exec(
              ctx.pool,
              `INSERT INTO push_held (user_id, org_id, desk_item_id, held_at) VALUES ($1,$2,$3,$4)
               ON CONFLICT (user_id, desk_item_id) DO NOTHING`,
              [userId, notice.orgId, notice.holdItemId, ctx.clock.now()],
            );
          continue;
        }
      }
      const now = ctx.clock.now();
      // Claim the (person, category, subject) in one statement: a second event of the same state inside the window
      // updates nothing and returns no row.
      const claimed = await one(
        ctx.pool,
        `INSERT INTO push_deliveries (user_id, category, subject, state, sent_at) VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (user_id, category, subject) DO UPDATE SET state=EXCLUDED.state, sent_at=EXCLUDED.sent_at
           WHERE push_deliveries.state IS DISTINCT FROM EXCLUDED.state OR push_deliveries.sent_at <= $6
         RETURNING user_id`,
        [
          userId,
          notice.category,
          notice.subject,
          notice.state ?? '',
          now,
          new Date(now.getTime() - DEDUPE_WINDOW_MS),
        ],
      );
      if (!claimed) continue;
      const actions = notice.actionsFor ? await notice.actionsFor(userId).catch(() => []) : [];
      const payload: PushPayload = {
        ...fitNotice(notice),
        url: notice.url,
        tag: `${notice.category}:${notice.subject}`.slice(0, 120),
        badge: await badgeCountFor(ctx, userId),
        ...(actions.length ? { actions } : {}),
        ...(notice.desk ?? {}),
      };
      const r = await sendToUser(ctx, userId, payload, {
        urgency: notice.priority === 'blocking' ? 'high' : 'normal',
      });
      if (r.sent > 0) sentTo.push(userId);
    } catch (err) {
      ctx.log.warn({ err, userId }, 'push notification failed');
    }
  }
  return sentTo;
}

/** Forget what was sent for a subject (its state changed in a way the next notice must not be suppressed by). */
export async function resetSubject(ctx: Ctx, category: PushCategory, subject: string): Promise<void> {
  await exec(ctx.pool, 'DELETE FROM push_deliveries WHERE category=$1 AND subject=$2', [category, subject]);
}

const orgManagers = (ctx: Ctx, orgId: string): Promise<string[]> => orgManagerIds(ctx.pool, orgId);

const RUNNER_SUBKINDS = new Set([
  'claude_auth_expired',
  'claude_usage_limit',
  'claude_account_login',
  'provider_account_login',
  'provider_account_usage',
  'role_smoke_failed',
  // a deploy server the computer can no longer sign in to
  'deploy_unreachable',
]);
/** Desk items that have their own event, their own category or are only reports: not a "decision for me". */
const NOT_A_DECISION = new Set<string>([
  'approval_step',
  PLATFORM_DESK_SUBKIND.pause,
  PLATFORM_DESK_SUBKIND.deployReport,
  PLATFORM_DESK_SUBKIND.runnerPin,
  'digest',
  'ceo_notice',
  'ceo_decision',
  'ba_report',
  'floor_report',
]);

const DECISION_SQL = `SELECT d.id, d.org_id, d.project_id, d.kind, d.subkind, d.blocking, d.title, d.body,
            d.addressee_user_id, d.subject_key, d.status, d.triage, d.data, d.routed_to, d.options,
            d.ceo_recommendation, d.asked_by_agent_id, d.held_for, c.ref AS card_ref, c.title AS card_title, c.owner_user_id AS card_owner,
            ${CEO_NAME_SQL} AS ceo_name, ${DESK_WAITING_SQL} AS waiting, ${DESK_RECIPIENT_COLUMNS}
       FROM desk_items d LEFT JOIN cards c ON c.id = d.card_id`;

/**
 * A Desk item was created, escalated, or waits on the person again. Only items Waiting on you (DESK_WAITING_SQL, the one
 * classification) raise a decision push; For your information items never do. Runner alerts and filed platform bugs are
 * categories the person opted into: they keep their normal-priority notice. `again` marks a re-armed item (its own
 * notification state, so the 24-hour dedupe does not swallow it).
 */
async function onDeskItem(ctx: Ctx, e: StoredEvent, deskItemId: string, again = false): Promise<void> {
  const d = await one(ctx.pool, `${DECISION_SQL} WHERE d.id=$1`, [deskItemId]);
  if (!d || d.status !== 'open' || d.triage === 'pending') return;
  const openState = again ? `waiting:${e.seq}` : 'open';
  const actorUserId = e.actor.kind === 'user' ? e.actor.id : null;
  const url = `/desk#desk-item-${d.id}`;
  const base = {
    url,
    orgId: d.org_id as string,
    actorUserId,
    ...deskNoticeText(d, 'alert'),
  };
  const sub: string | null = d.subkind;
  if (sub === PLATFORM_DESK_SUBKIND.bugFiled) {
    await notifyUsers(ctx, await orgManagers(ctx, d.org_id), {
      ...base,
      category: 'platform_bugs',
      subject: d.subject_key ?? d.id,
      state: 'open',
      priority: 'normal',
    });
    return;
  }
  if (sub === PLATFORM_DESK_SUBKIND.deployApproval || sub === PLATFORM_DESK_SUBKIND.downtimeApproval) {
    if (!d.waiting) return;
    await notifyUsers(ctx, await orgManagers(ctx, d.org_id), {
      ...base,
      category: 'platform_deploys',
      subject: d.subject_key ?? d.id,
      state: 'open',
      priority: 'blocking',
    });
    return;
  }
  if (sub === DESK_SUBKIND.workstationHold) {
    if (!d.waiting) return;
    // A24: one push per new hold (the item is created once; an update emits no DeskItemCreated). No action buttons.
    const holdRowId = (d.data as { holdRowId?: string } | null)?.holdRowId ?? d.id;
    const to = await quietForSetupPage(
      ctx,
      d.id as string,
      d.addressee_user_id ? [d.addressee_user_id as string] : [],
    );
    await notifyUsers(ctx, to, {
      ...base,
      category: 'workstation_approvals',
      subject: `workstation_hold:${holdRowId}`,
      state: 'open',
      priority: 'normal',
    });
    return;
  }
  if (sub && RUNNER_SUBKINDS.has(sub)) {
    const who = d.addressee_user_id ? [d.addressee_user_id as string] : await orgManagers(ctx, d.org_id);
    const key = (d.data as { key?: string } | null)?.key;
    await notifyUsers(ctx, who, {
      ...base,
      category: 'runner_alerts',
      subject: `${sub}:${key ?? d.subject_key ?? d.id}`,
      state: 'open',
      priority: 'normal',
    });
    return;
  }
  if (sub && NOT_A_DECISION.has(sub)) return;
  // A question still with an agent (peer, BA, CEO) is not on the manager's desk yet: the person hears of it when it is
  // escalated to the desk (QuestionEscalated), not now. Approvals and other kinds are always the manager's.
  if (d.kind === 'question' && d.routed_to !== 'manager') return;
  // A decision for me: only an item Waiting on you.
  if (!d.waiting) return;
  const who = await quietForSetupPage(
    ctx,
    d.id as string,
    await deskRecipients(ctx.pool, d as DeskRecipientRow, ctx.log),
  );
  if (who.length === 0) return;
  // The first push of a new item waits briefly for the CEO's advice, so one notification carries it (a re-armed item
  // wakes no one: it is pushed at once).
  if (!again && (await waitForAdvice(ctx, e, d, { kind: 'decision', state: openState, actorUserId }))) return;
  await pushDecision(ctx, d, who, openState, actorUserId);
}

/**
 * Of `userIds`, the ones to push to now: a person who has open the setup page of a job that waits on this item answers
 * it there, so the push is held back (and sent by `setupAttentionPass` if the page closes while the item still waits).
 */
async function quietForSetupPage(ctx: Ctx, itemId: string, userIds: string[]): Promise<string[]> {
  if (!userIds.length) return userIds;
  const now = ctx.clock.now();
  const quiet = await rows<{ user_id: string; job_id: string }>(
    ctx.pool,
    `SELECT po.user_id, po.job_id FROM bootstrap_page_open po JOIN bootstrap_jobs j ON j.id = po.job_id
       JOIN desk_items d ON d.id = $1
      WHERE po.user_id = ANY($2::uuid[]) AND po.expires_at > $3 AND ${SETUP_QUESTION_SQL('j')}`,
    [itemId, userIds, now],
  );
  for (const q of quiet)
    await exec(
      ctx.pool,
      `INSERT INTO bootstrap_push_quieted (desk_item_id, user_id, job_id, quieted_at) VALUES ($1, $2, $3, $4)
       ON CONFLICT (desk_item_id, user_id) DO NOTHING`,
      [itemId, q.user_id, q.job_id, now],
    );
  const held = new Set(quiet.map((q) => q.user_id));
  return userIds.filter((u) => !held.has(u));
}

/**
 * The pushes held back while a setup page was open: once its mark is gone (closed, or run out) and the item still waits,
 * the person gets the push they would have had, pointing at the setup page. Marks that ran out are removed.
 */
export async function setupAttentionPass(ctx: Ctx): Promise<number> {
  const now = ctx.clock.now();
  await exec(ctx.pool, 'DELETE FROM bootstrap_page_open WHERE expires_at <= $1', [now]);
  await exec(
    ctx.pool,
    `DELETE FROM bootstrap_push_quieted q USING desk_items d WHERE d.id = q.desk_item_id AND d.status <> 'open'`,
  );
  const due = await rows<{ desk_item_id: string; user_id: string; job_id: string }>(
    ctx.pool,
    `SELECT q.desk_item_id, q.user_id, q.job_id FROM bootstrap_push_quieted q
      WHERE NOT EXISTS (SELECT 1 FROM bootstrap_page_open po WHERE po.job_id = q.job_id AND po.user_id = q.user_id)`,
  );
  let sent = 0;
  for (const q of due) {
    // only the pass that removes the row sends it: two passes at once push once
    const claimed = await exec(
      ctx.pool,
      'DELETE FROM bootstrap_push_quieted WHERE desk_item_id=$1 AND user_id=$2',
      [q.desk_item_id, q.user_id],
    );
    if (claimed === 0) continue;
    const d = await one(ctx.pool, `${DECISION_SQL} WHERE d.id=$1`, [q.desk_item_id]);
    if (!d || d.status !== 'open' || !d.waiting) continue;
    const url = `/new/${q.job_id}`;
    if (d.subkind === DESK_SUBKIND.workstationHold) {
      const holdRowId = (d.data as { holdRowId?: string } | null)?.holdRowId ?? d.id;
      await notifyUsers(ctx, [q.user_id], {
        url,
        orgId: d.org_id as string,
        actorUserId: null,
        ...deskNoticeText(d, 'alert'),
        category: 'workstation_approvals',
        subject: `workstation_hold:${holdRowId}`,
        state: 'open',
        priority: 'normal',
      });
    } else await pushDecision(ctx, d, [q.user_id], 'open', null, url);
    sent++;
  }
  return sent;
}

/** The decision push of a waiting item to `who`. */
async function pushDecision(
  ctx: Ctx,
  d: Row,
  who: string[],
  state: string,
  actorUserId: string | null,
  /** Where the push opens instead of the Desk (a setup question: its setup page). */
  url?: string,
): Promise<void> {
  const level = deskItemLevel(d).level;
  const leveled = await loadDeskItemForPush(ctx, d.id);
  await notifyUsers(ctx, who, {
    ...decisionNotice(ctx, d, level),
    ...(url ? { url } : {}),
    actorUserId,
    state,
    // W7: routine decisions are held in quiet hours; passkey-level ones still come through.
    ...(leveled && isRoutine(leveled) ? { holdItemId: d.id } : {}),
  });
}

interface ApprovalRequest {
  cardId: string;
  approverUserId: string;
  sha?: string | undefined;
  deskItemId: string;
  stageId?: string | undefined;
}

/**
 * The words input of a card approval push (the design gate included): the same input the watch shows for that approval.
 * `d` is the approval's Desk item (its advice, its adviser and its stage), when there is one.
 */
export function approvalPushInput(
  card: { ref: string; title: string },
  stageId: string | null,
  d: Row | null | undefined,
): DeskPushInput {
  return {
    kind: 'approval',
    subkind: 'approval_step',
    title: card.title,
    cardRef: card.ref,
    cardTitle: card.title,
    stageId: stageId ?? (d?.data as { stageId?: string } | null)?.stageId ?? null,
    advice: (d?.ceo_recommendation as DeskPushInput['advice']) ?? null,
    adviserName: (d?.ceo_name as string | null) ?? null,
  };
}

async function pushApproval(ctx: Ctx, p: ApprovalRequest, actorUserId: string | null): Promise<void> {
  const c = await one(ctx.pool, 'SELECT ref, title, org_id FROM cards WHERE id=$1', [p.cardId]);
  if (!c) return;
  const d = p.deskItemId
    ? await one(
        ctx.pool,
        `SELECT d.ceo_recommendation, d.data, ${CEO_NAME_SQL} AS ceo_name FROM desk_items d WHERE d.id=$1`,
        [p.deskItemId],
      )
    : null;
  const words = deskPushText(approvalPushInput(c as { ref: string; title: string }, p.stageId ?? null, d));
  await notifyUsers(ctx, [p.approverUserId], {
    category: 'owner_approvals',
    subject: `approval:${p.cardId}`,
    state: p.sha ?? p.deskItemId,
    ...words,
    fitted: true,
    url: `/cards/${c.ref}`,
    priority: 'blocking',
    orgId: c.org_id,
    actorUserId,
  });
}

/**
 * Whether the CEO will advise on this item soon: she is active, the project is not paused, the event is not hers and the
 * item wakes her (the same rule as her wake, wakesCeoForDeskItem; a question reaches her when it is routed to the
 * manager, as here).
 */
async function adviceExpected(ctx: Ctx, e: StoredEvent, d: Row): Promise<boolean> {
  const ceo = await ceoActive(ctx.pool, d.org_id as string);
  if (!ceo) return false;
  if (d.project_id && (await isProjectPaused(ctx.pool, d.project_id as string))) return false;
  if (e.actor.kind === 'agent' && e.actor.id === ceo.agentId) return false;
  if (e.causationId && (await one(ctx.pool, 'SELECT 1 FROM ceo_actions WHERE id=$1', [e.causationId])))
    return false;
  if (d.kind === 'question') return d.routed_to === 'manager';
  return wakesCeoForDeskItem(
    {
      kind: d.kind as string,
      subkind: d.subkind as string | null,
      askedByAgentId: d.asked_by_agent_id as string | null,
      involvement: d.held_for as string | null,
    },
    ceo.agentId,
  );
}

/**
 * Holds the push of a new item until the CEO's advice is recorded or the advice wait (AOM_PUSH_ADVICE_WAIT_SECONDS) runs
 * out, whichever comes first (released by onAdvice and releaseAdviceWaits). True when the push waits.
 */
async function waitForAdvice(
  ctx: Ctx,
  e: StoredEvent,
  d: Row,
  hold: { kind: 'decision' | 'approval'; state: string; actorUserId: string | null; data?: ApprovalRequest },
): Promise<boolean> {
  const seconds = ctx.config.push.adviceWaitSeconds;
  if (seconds <= 0 || d.ceo_recommendation) return false;
  if (!(await adviceExpected(ctx, e, d))) return false;
  await exec(
    ctx.pool,
    `INSERT INTO push_advice_wait (desk_item_id, org_id, kind, state, actor_user_id, data, until_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (desk_item_id) DO NOTHING`,
    [
      d.id,
      d.org_id,
      hold.kind,
      hold.state,
      hold.actorUserId,
      hold.data ? JSON.stringify(hold.data) : null,
      new Date(ctx.clock.now().getTime() + seconds * 1000),
    ],
  );
  return true;
}

interface AdviceWaitRow {
  desk_item_id: string;
  kind: string;
  state: string;
  actor_user_id: string | null;
  data: ApprovalRequest | null;
}

/**
 * Sends the push that waited for advice. The item is read again: answered, dismissed or no longer waiting (the CEO
 * decided it, or the owner answered on the Desk) sends nothing.
 */
async function releaseAdviceWait(ctx: Ctx, w: AdviceWaitRow): Promise<void> {
  if (w.kind === 'approval') {
    if (!w.data) return;
    const open = await one(
      ctx.pool,
      `SELECT 1 FROM cards c JOIN desk_items d ON d.id = $2
        WHERE c.id=$1 AND c.status='waiting' AND c.approval->>'state' = 'open'
          AND c.approval->>'deskItemId' = $2::text AND d.status='open'`,
      [w.data.cardId, w.desk_item_id],
    );
    if (open) await pushApproval(ctx, w.data, w.actor_user_id);
    return;
  }
  const d = await one(ctx.pool, `${DECISION_SQL} WHERE d.id=$1`, [w.desk_item_id]);
  if (!d || d.status !== 'open' || d.triage === 'pending' || !d.waiting) return;
  if (d.kind === 'question' && d.routed_to !== 'manager') return;
  const who = await deskRecipients(ctx.pool, d as DeskRecipientRow, ctx.log);
  if (who.length === 0) return;
  await pushDecision(ctx, d, who, w.state, w.actor_user_id);
}

/** The CEO advised on an item whose push waits for it: push it now, with the advice. */
async function onAdvice(ctx: Ctx, deskItemId: string): Promise<void> {
  const w = await one<AdviceWaitRow>(
    ctx.pool,
    'DELETE FROM push_advice_wait WHERE desk_item_id=$1 RETURNING desk_item_id, kind, state, actor_user_id, data',
    [deskItemId],
  );
  if (w) await releaseAdviceWait(ctx, w);
}

/**
 * Pushes the items whose advice wait ran out, with or without advice (called from the scheduler tick). Every due item is
 * pushed: the quiet-hours cap (MAX_RELEASED_PER_USER) does not apply. Returns the items released.
 */
export async function releaseAdviceWaits(ctx: Ctx): Promise<number> {
  const due = await rows<AdviceWaitRow>(
    ctx.pool,
    `DELETE FROM push_advice_wait WHERE until_at <= $1
     RETURNING desk_item_id, kind, state, actor_user_id, data`,
    [ctx.clock.now()],
  );
  for (const w of due) {
    try {
      await releaseAdviceWait(ctx, w);
    } catch (err) {
      ctx.log.warn({ err, deskItemId: w.desk_item_id }, 'advice wait release failed');
    }
  }
  return due.length;
}

const decisionNotice = (ctx: Ctx, d: Row, level: 'routine' | 'passkey'): PushNotice => ({
  url: `/desk#desk-item-${d.id}`,
  orgId: d.org_id as string,
  ...deskNoticeText(d),
  desk: { deskItemId: d.id, level },
  category: 'desk_blocking',
  subject: d.id,
  priority: 'blocking',
  // S-B1: Approve / Reject (or the quick options of a question) on the notification itself
  actionsFor: (userId) => pushActionsFor(ctx, userId, d.id),
});

/** At most this many held decisions are pushed to one person when their quiet hours end; the rest wait on the Desk. */
export const MAX_RELEASED_PER_USER = 5;
const HELD_MAX_AGE_MS = 24 * 3600_000;

/**
 * Pushes the routine decisions held in quiet hours once the person's quiet hours are over (called from the scheduler
 * tick). Fresh buttons and tokens; an item no longer open or no longer waiting is dropped. Returns the pushes sent.
 */
export async function releaseHeldPushes(ctx: Ctx): Promise<number> {
  const now = ctx.clock.now();
  await exec(ctx.pool, 'DELETE FROM push_held WHERE held_at < $1', [
    new Date(now.getTime() - HELD_MAX_AGE_MS),
  ]);
  const held = await rows<{ user_id: string; org_id: string; desk_item_id: string; held_at: Date }>(
    ctx.pool,
    'SELECT user_id, org_id, desk_item_id, held_at FROM push_held ORDER BY user_id, held_at, desk_item_id',
  );
  const pushed = new Map<string, number>();
  let sent = 0;
  for (const h of held) {
    try {
      const prefs = await loadPreferences(ctx, h.user_id, h.org_id);
      const u = await one<{ timezone: string | null }>(ctx.pool, 'SELECT timezone FROM users WHERE id=$1', [
        h.user_id,
      ]);
      if (inQuietHours(prefs.quietHours, now, u?.timezone)) continue;
      await exec(ctx.pool, 'DELETE FROM push_held WHERE user_id=$1 AND desk_item_id=$2', [
        h.user_id,
        h.desk_item_id,
      ]);
      const n = pushed.get(h.user_id) ?? 0;
      if (n >= MAX_RELEASED_PER_USER) continue;
      const d = await one(ctx.pool, `${DECISION_SQL} WHERE d.id=$1`, [h.desk_item_id]);
      if (!d || d.status !== 'open' || !d.waiting) continue;
      const to = await notifyUsers(ctx, [h.user_id], {
        ...decisionNotice(ctx, d, deskItemLevel(d).level),
        state: `held:${new Date(h.held_at).toISOString()}`,
      });
      if (to.length > 0) {
        pushed.set(h.user_id, n + 1);
        sent++;
      }
    } catch (err) {
      ctx.log.warn({ err, userId: h.user_id }, 'held push release failed');
    }
  }
  return sent;
}

/** The input of the notification words for a Desk item row (DECISION_SQL or the push row of desk-actions). */
export function deskPushInputOf(d: Row, kind?: string): DeskPushInput {
  return {
    kind: kind ?? (d.kind as string),
    subkind: (d.subkind as string | null) ?? null,
    title: (d.title as string | null) ?? '',
    body: (d.body as string | null) ?? null,
    cardRef: (d.card_ref as string | null) ?? null,
    options: Array.isArray(d.options) ? (d.options as { id: string; label: string }[]) : null,
    advice: (d.ceo_recommendation as DeskPushInput['advice']) ?? null,
    adviserName: (d.ceo_name as string | null) ?? null,
  };
}

/**
 * The words of a Desk notification: what is needed and, once the CEO advised, the advice (deskPushText). Also used to
 * show the notification again after an Undo, so both read the same. `kind` overrides the item kind (`alert` for runner
 * alerts, holds and platform items, whose title is the item title).
 */
export function deskNoticeText(d: Row, kind?: string): { title: string; body: string; fitted: true } {
  return { ...deskPushText(deskPushInputOf(d, kind)), fitted: true };
}

/** A merged question re-armed its released survivor (a `waiting_again` trail entry of this event): push it once. */
async function onMergedQuestion(ctx: Ctx, e: StoredEvent, intoId: string): Promise<void> {
  const rearmed = await one(
    ctx.pool,
    `SELECT 1 FROM desk_items d, jsonb_array_elements(d.attention_trail) t
      WHERE d.id = $1 AND t->>'kind' = 'waiting_again' AND t->>'eventSeq' = $2`,
    [intoId, e.seq.toString()],
  );
  if (rearmed) await onDeskItem(ctx, e, intoId, true);
}

/**
 * Q54: the creator of a Discovery or Boardroom session is told at the time-limit warning (a third of the limit, at most 5
 * minutes before the end) and at time-up, on their devices. The sweeps write `timeWarned` / `timeUp` in the session's config;
 * this is the one place that turns those writes into a notification.
 */
async function onSessionTime(ctx: Ctx, e: StoredEvent): Promise<void> {
  const p = e.event.payload as { threadId?: string; config?: Record<string, unknown> };
  const cfg = p.config;
  if (!p.threadId || !cfg) return;
  const up = cfg.timeUp === true;
  const warn = !up && cfg.timeWarned === true;
  if (!up && !warn) return;
  const t = await one(
    ctx.pool,
    `SELECT id, kind, org_id, title, created_by, session_config FROM threads
      WHERE id=$1 AND kind IN ('discovery','boardroom') AND deleted_at IS NULL`,
    [p.threadId],
  );
  if (!t?.created_by) return;
  const sc = (t.session_config ?? {}) as Record<string, unknown>;
  if (sc.archived === true) return;
  const now = ctx.clock.now();
  const time =
    t.kind === 'boardroom'
      ? boardTime(parseBoardConfig(sc), now)
      : discoveryTime(parseDiscoveryConfig(sc), now);
  const left = Math.max(
    1,
    Math.ceil((time.limitMinutes ? time.limitMinutes * 60_000 - time.elapsedMs : 0) / 60_000),
  );
  const what = t.kind === 'boardroom' ? 'Boardroom' : 'Discovery';
  const name = (t.title as string | null)?.trim() || `${what} session`;
  await notifyUsers(ctx, [t.created_by as string], {
    category: 'session_time',
    subject: `session-time:${t.id}`,
    // the event id: an extended session warns (and runs out) again, and each is told once
    state: `${up ? 'up' : 'warn'}:${e.id}`,
    title: up ? `${what} time is up` : `${what}: about ${left} minute${left === 1 ? '' : 's'} left`,
    body: up
      ? `${name}: nothing new starts until you extend the session or wrap it up.`
      : `${name} is close to its time limit. Extend it or let it wrap up.`,
    url: `/${t.kind === 'boardroom' ? 'boardroom' : 'discovery'}/${t.id}`,
    // time is up waits for the person, so it goes through quiet hours; the warning does not
    priority: up ? 'blocking' : 'normal',
    orgId: t.org_id as string,
  });
}

export interface PushService {
  /** Resolves when everything queued so far has been handled (tests). */
  flush(): Promise<void>;
  stop(): void;
}

/** Hooks the event store: the person is told after the commit, off the command's path (a queue of its own). */
export function registerPushNotifier(ctx: Ctx): PushService {
  let queue: Promise<void> = Promise.resolve();
  const timers = new Set<NodeJS.Timeout>();
  const offlineGraceMs = ctx.config.push.offlineGraceSeconds * 1000;

  const offline = async (workstationId: string) => {
    const w = await one(ctx.pool, `SELECT user_id, name, connected, status FROM workstations WHERE id=$1`, [
      workstationId,
    ]);
    if (!w || w.connected || w.status !== 'active') return;
    await notifyUsers(ctx, [w.user_id], {
      category: 'runner_alerts',
      subject: `ws-offline:${workstationId}`,
      state: 'offline',
      title: 'Computer offline',
      body: `${w.name} is not connected, so agents cannot start work there.`,
      url: '/settings/computers',
      priority: 'normal',
      orgId: null,
    });
  };

  const handle = async (e: StoredEvent): Promise<void> => {
    const ev = e.event;
    const actorUserId = e.actor.kind === 'user' ? e.actor.id : null;
    // Event types of streams that are not merged yet are matched by name.
    switch (ev.type as string) {
      case 'DeskItemCreated':
      case 'QuestionRaised':
      case 'QuestionEscalated':
        return onDeskItem(ctx, e, (ev.payload as { deskItemId: string }).deskItemId);
      // A waiting question ran out of time or only the owner can answer it: it parks its card and waits on you now.
      // Its own notification state, so the push for the earlier (non-blocking) question does not swallow it.
      case 'QuestionMadeBlocking':
        return onDeskItem(ctx, e, (ev.payload as { deskItemId: string }).deskItemId, true);
      case 'QuestionMerged':
        return onMergedQuestion(ctx, e, (ev.payload as { intoDeskItemId: string }).intoDeskItemId);
      case 'ApprovalRequested': {
        const p = ev.payload as ApprovalRequest;
        // The approval waits for the CEO's advice like a decision, when its desk item wakes her.
        const d = p.deskItemId
          ? await one(
              ctx.pool,
              `SELECT id, org_id, project_id, kind, subkind, routed_to, asked_by_agent_id, held_for, ceo_recommendation
                 FROM desk_items WHERE id=$1`,
              [p.deskItemId],
            )
          : null;
        if (
          d &&
          (await waitForAdvice(ctx, e, d, {
            kind: 'approval',
            state: p.sha ?? p.deskItemId,
            actorUserId,
            data: {
              cardId: p.cardId,
              approverUserId: p.approverUserId,
              deskItemId: p.deskItemId,
              ...(p.sha ? { sha: p.sha } : {}),
              ...(p.stageId ? { stageId: p.stageId } : {}),
            },
          }))
        )
          return;
        return pushApproval(ctx, p, actorUserId);
      }
      case 'CeoRecommendationMade': {
        const id = (ev.payload as { deskItemId?: string }).deskItemId;
        return id ? onAdvice(ctx, id) : undefined;
      }
      case 'ProjectBudgetThresholdReached': {
        const p = ev.payload as { projectId: string; month: string; level: string };
        if (p.level !== 'paused') return;
        const pr = await one(ctx.pool, 'SELECT org_id, key, name FROM projects WHERE id=$1', [p.projectId]);
        if (!pr) return;
        await notifyUsers(ctx, await orgManagers(ctx, pr.org_id), {
          category: 'budget_paused',
          subject: `budget:${p.projectId}:${p.month}`,
          state: 'paused',
          title: 'Budget used up',
          body: `${pr.name} reached its monthly budget and stopped picking up work.`,
          url: `/p/${pr.key}/board`,
          priority: 'normal',
          orgId: pr.org_id,
          actorUserId,
        });
        return;
      }
      case 'ProjectPaused':
      case 'ProjectResumed': {
        const p = ev.payload as { projectId: string; by?: string };
        const pr = await one(ctx.pool, 'SELECT org_id, key, name FROM projects WHERE id=$1', [p.projectId]);
        if (!pr) return;
        const paused = ev.type === ('ProjectPaused' as string);
        await notifyUsers(ctx, await orgManagers(ctx, pr.org_id), {
          category: 'project_pause',
          subject: `pause:${p.projectId}`,
          state: paused ? 'paused' : 'resumed',
          title: paused ? 'Project paused' : 'Project resumed',
          body: paused ? `${pr.name} was paused.` : `${pr.name} is running again.`,
          url: `/p/${pr.key}/board`,
          priority: 'normal',
          orgId: pr.org_id,
          actorUserId: p.by ?? actorUserId,
        });
        return;
      }
      case 'WorkstationDisconnected': {
        const id = (ev.payload as { workstationId: string }).workstationId;
        if (offlineGraceMs <= 0) return offline(id);
        const t = setTimeout(() => {
          timers.delete(t);
          queue = queue
            .then(() => offline(id))
            .catch((err) => ctx.log.warn({ err }, 'push offline check failed'));
        }, offlineGraceMs);
        t.unref();
        timers.add(t);
        return;
      }
      case 'WorkstationConnected':
        return resetSubject(
          ctx,
          'runner_alerts',
          `ws-offline:${(ev.payload as { workstationId: string }).workstationId}`,
        );
      case 'SessionThreadUpdated':
        return onSessionTime(ctx, e);
      case 'ThreadMessagePosted': {
        const p = ev.payload as {
          threadId: string;
          messageId: string;
          authorKind: string;
          kind: string;
          body: string;
          data?: { segments?: Array<{ type: string; text?: string }> };
        };
        if (p.authorKind !== 'agent' || p.kind !== 'chat') return;
        // the body holds the whole turn: the notification shows the final answer (the last text block)
        const finalText = p.data?.segments?.findLast((x) => x.type === 'text' && x.text?.trim())?.text;
        const t = await one(
          ctx.pool,
          `SELECT t.created_by, t.org_id, t.title, a.name AS agent FROM threads t LEFT JOIN agents a ON a.id = t.agent_id WHERE t.id=$1 AND t.kind='chat'`,
          [p.threadId],
        );
        if (!t?.created_by) return;
        await notifyUsers(ctx, [t.created_by], {
          category: 'chat_replies',
          subject: `chat:${p.threadId}`,
          state: p.messageId,
          title: t.agent ? `${t.agent} replied` : 'New chat reply',
          body: finalText?.trim() || p.body,
          url: `/chat/${p.threadId}`,
          priority: 'normal',
          orgId: t.org_id,
          actorUserId,
        });
        return;
      }
      default:
        return;
    }
  };

  const unsubscribe = ctx.store.subscribe((e) => {
    queue = queue
      .then(() => handle(e))
      .catch((err) => ctx.log.warn({ err, type: e.event.type }, 'push notifier failed'));
  });
  return {
    flush: async () => {
      await ctx.notifier.flush();
      await queue;
    },
    stop: () => {
      unsubscribe();
      for (const t of timers) clearTimeout(t);
    },
  };
}
