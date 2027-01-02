import { randomUUID } from 'node:crypto';
import {
  questionClockStep as clockStepOf,
  involvementOf,
  type OperatorOutcome,
  ownerOnlyOf,
  QUESTION_CLOCK,
  streamId,
} from '@aom/shared';
import { cardMessage, orgScope, projectScope, SYSTEM_ACTOR } from '../commands/common.ts';
import { isOwnerOnlyItem, nextRoute, triedAgents } from '../commands/escalation.ts';
import { startColleagueStep } from '../consultations/chain.ts';
import type { Ctx } from '../context.ts';
import { exec, one, type Row, rows } from '../db/sql.ts';
import { type Tx, withAppendTx } from '../db/tx.ts';
import { escalateStalled } from '../dispatcher/questions.ts';
import { ceoName, DEFAULT_CEO_NAME } from '../push/ceo-name.ts';
import { designHoldsKeptForAda } from './design-hold.ts';
import { releaseHeldEvents } from './held-release.ts';
import { activeCeoOrgs } from './operator.ts';
import { closeRow, openRowsOfKind, setDeadlineColumns } from './operator-log.ts';
import { ceoActive } from './state.ts';
import { enqueueWake } from './wakes.ts';

/**
 * The question clock (GWP-602): a question that stops a card gets a first action within 15 minutes of being asked, at
 * any hour. It runs on every sweep (60 s), outside the 5-minute operator pass, and spends no tokens. Quiet hours are
 * never read here: they only govern the owner's mail. T0 is when the question was asked.
 *
 * - First action (the earliest): answered, an agent's question shift started, passed on, Ada acted on it, or the item
 *   was the owner's from the start. Its time and kind are kept on the question's operator-log row and posted once on
 *   the card thread.
 * - T0+5 with no first action: an urgent deadline wake for Ada (it joins a pending batch; no second CEO shift).
 * - T0+12 with no first action: the system passes it on (an agent's question goes up the existing chain; one held for
 *   Ada is released to the owner's Desk with the reason), so the rule holds even when Ada cannot run.
 * - 60 minutes after the first action, still open and still blocking: one more wake for Ada.
 */

export const QUESTION_DUE_REASON = 'operator_question_due';

const BLOCKING_SQL = `
  SELECT d.* FROM desk_items d
   WHERE d.org_id=$1 AND d.status='open' AND d.kind IN ('question','escalation')
     AND (d.blocking OR EXISTS (SELECT 1 FROM card_blockers b WHERE b.desk_item_id = d.id))
   ORDER BY d.created_at, d.id LIMIT 200`;

export interface QuestionClockRun {
  opened: number;
  firstActions: number;
  nudged: number;
  passedOn: number;
  closed: number;
}

export async function questionClockStep(ctx: Ctx, now: Date): Promise<QuestionClockRun> {
  const run: QuestionClockRun = { opened: 0, firstActions: 0, nudged: 0, passedOn: 0, closed: 0 };
  for (const orgId of await activeCeoOrgs(ctx.pool)) {
    try {
      await orgClock(ctx, orgId, now, run);
    } catch (err) {
      ctx.log.error({ err, orgId }, 'question clock failed');
    }
  }
  return run;
}

async function orgClock(ctx: Ctx, orgId: string, now: Date, run: QuestionClockRun): Promise<void> {
  const db = ctx.pool;
  const ceo = await ceoActive(db, orgId);
  if (!ceo?.agentId) return;
  const level = involvementOf(ceo.policy).level;
  const items = await rows(db, BLOCKING_SQL, [orgId]);
  const byKey = new Map((await openRowsOfKind(db, orgId, 'question')).map((r) => [r.key, r]));
  const seen = new Set<string>();
  for (const item of items) {
    const key = `question:${item.id}`;
    seen.add(key);
    const asked = new Date(item.created_at);
    let row = byKey.get(key);
    if (!row) {
      row = await openQuestionRow(ctx, orgId, item, level, now);
      if (!row) continue;
      run.opened++;
    }
    let firstAt = row.first_action_at ? new Date(row.first_action_at) : null;
    if (!firstAt) {
      const first = await firstActionOf(ctx, item, ceo.agentId);
      if (first && first.at.getTime() <= now.getTime()) {
        await recordFirstAction(ctx, row.id, item, first, now);
        firstAt = first.at;
        run.firstActions++;
      }
    }
    const step = clockStepOf({
      askedAt: asked,
      now,
      firstActionAt: firstAt,
      nudged: row.wake_state === 'due:5' || row.wake_state === 'follow_up',
      followedUp: row.wake_state === 'follow_up',
    });
    if (step === 'nudge' || step === 'follow_up') {
      if (await wakeAda(ctx, orgId, item, step, asked, now)) {
        await setDeadlineColumns(db, row.id, {
          now,
          wakeState: step === 'nudge' ? 'due:5' : 'follow_up',
          wokeAt: now,
          ...(step === 'nudge'
            ? {
                outcome: 'woke_ada' as const,
                did: `Asked ${await ceoName(db, orgId)} to answer or pass it on: the 15-minute rule is running.`,
                why: `no first action after ${QUESTION_CLOCK.nudgeMinutes} minutes`,
              }
            : {}),
        });
        run.nudged++;
      }
    } else if (step === 'guard') {
      const passed = await passOn(ctx, orgId, item, ceo.agentId, now);
      if (passed) {
        await recordFirstAction(ctx, row.id, item, { at: now, label: 'passed_on:system', why: passed }, now);
        run.passedOn++;
      }
    }
  }
  // A question no longer open (or no longer blocking): its first action is the answer, if nothing came before.
  for (const r of byKey.values()) {
    if (seen.has(r.key)) continue;
    if (!r.first_action_at && r.subject_kind) {
      const id = r.key.slice('question:'.length);
      const item = await one(db, 'SELECT * FROM desk_items WHERE id=$1', [id]);
      if (item && item.status !== 'open') {
        const at = new Date(item.answered_at ?? item.updated_at ?? now);
        await recordFirstAction(ctx, r.id, item, { at: at > now ? now : at, label: 'answered' }, now);
      }
    }
    await closeRow(db, r.id, now);
    run.closed++;
  }
}

async function openQuestionRow(ctx: Ctx, orgId: string, item: Row, level: string, now: Date) {
  const id = randomUUID();
  const asked = new Date(item.created_at);
  const card = item.card_id ?? item.affected_card_ids?.[0] ?? null;
  const ref = card ? (await one(ctx.pool, 'SELECT ref FROM cards WHERE id=$1', [card]))?.ref : undefined;
  await exec(
    ctx.pool,
    `INSERT INTO ceo_operator_log (id, org_id, project_id, key, kind, status, verdict, outcome, saw, did,
       subject_kind, subject_id, link_label, level, first_seen_at, last_seen_at, due_at, why, desk_item_id)
     VALUES ($1,$2,$3,$4,'question','open','wake','reported',$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
     ON CONFLICT (org_id, key) WHERE status = 'open' DO NOTHING`,
    [
      id,
      orgId,
      item.project_id ?? null,
      `question:${item.id}`,
      `a question stops ${ref ?? 'a card'}`,
      'Watching it: a first action is due within 15 minutes.',
      card ? 'card' : 'desk',
      card ?? item.id,
      ref ?? 'question',
      level,
      asked,
      now,
      new Date(asked.getTime() + QUESTION_CLOCK.firstActionMinutes * 60_000),
      QUESTION_RULE_WHY,
      item.id,
    ],
  );
  return (await openRowsOfKind(ctx.pool, orgId, 'question')).find((r) => r.key === `question:${item.id}`);
}

interface FirstAction {
  at: Date;
  label: string;
  why?: string | undefined;
}

/** The earliest first action on a question (server data only). */
export async function firstActionOf(ctx: Ctx, item: Row, ceoAgentId: string): Promise<FirstAction | null> {
  const db = ctx.pool;
  const found: FirstAction[] = [];
  const asked = new Date(item.created_at);
  // The owner's from the start: on the owner's Desk at T0 (not held for Ada, not routed to an agent).
  if (item.routed_to === 'manager' && !item.held_for) found.push({ at: asked, label: 'with_owner' });
  const shift = await one(
    db,
    `SELECT s.started_at, a.name FROM shifts s LEFT JOIN agents a ON a.id = s.agent_id
      WHERE s.desk_item_id=$1 AND s.agent_id IS DISTINCT FROM $2 AND s.started_at IS NOT NULL ORDER BY s.started_at LIMIT 1`,
    [item.id, ceoAgentId],
  );
  if (shift) found.push({ at: new Date(shift.started_at), label: `taken_by:${shift.name ?? 'an agent'}` });
  const passed = await one(
    db,
    `SELECT type, payload, created_at FROM events WHERE stream_id=$1
        AND (type='QuestionEscalated' OR (type='DeskItemTriaged' AND payload->>'outcome' IN ('passed','released')))
      ORDER BY seq LIMIT 1`,
    [streamId.desk(item.id)],
  );
  if (passed)
    found.push({
      at: new Date(passed.created_at),
      label: passed.type === 'QuestionEscalated' ? 'passed_on:escalated' : 'passed_on:owner',
    });
  const acted = await one(
    db,
    `SELECT action, created_at FROM ceo_actions WHERE org_id=$1 AND subject_kind='desk' AND subject_id=$2
        AND mode IN ('decided','recommended') ORDER BY created_at LIMIT 1`,
    [item.org_id, item.id],
  );
  if (acted) found.push({ at: new Date(acted.created_at), label: `ada:${acted.action}` });
  if (!found.length) return null;
  return found.sort((a, b) => a.at.getTime() - b.at.getTime())[0] as FirstAction;
}

const outcomeOf = (label: string): OperatorOutcome =>
  label === 'answered' || label.startsWith('ada:') || label.startsWith('taken_by:')
    ? 'acted'
    : 'left_for_owner';

/** The reason of an open question row, before its first action. */
const QUESTION_RULE_WHY = `a question that stops a card gets a first action within ${QUESTION_CLOCK.firstActionMinutes} minutes, at any hour`;

/** Why the first action counts, for the report: every entry carries a reason. */
export const firstActionWhy = (label: string, ceoName = DEFAULT_CEO_NAME): string => {
  if (label === 'with_owner') return 'the question was asked on your Desk: it is yours to answer';
  if (label === 'answered') return 'the question was answered';
  if (label.startsWith('taken_by:')) return `${label.slice('taken_by:'.length)} took the question`;
  if (label === 'passed_on:escalated') return 'the question went up the chain';
  if (label === 'passed_on:owner') return 'the question was passed to you';
  if (label.startsWith('ada:')) return `${ceoName} acted on the question (${label.slice('ada:'.length)})`;
  return 'the question was passed on';
};

async function recordFirstAction(ctx: Ctx, rowId: string, item: Row, first: FirstAction, now: Date) {
  const asked = new Date(item.created_at);
  const minutes = Math.max(0, Math.round((first.at.getTime() - asked.getTime()) / 60_000));
  const line = `First action on the question after ${minutes} min: ${first.label}.`;
  await setDeadlineColumns(ctx.pool, rowId, {
    now,
    firstActionAt: first.at,
    firstAction: first.label,
    outcome: outcomeOf(first.label),
    did: line,
    why: first.why ?? firstActionWhy(first.label, await ceoName(ctx.pool, item.org_id)),
  });
  const cardId = item.card_id ?? item.affected_card_ids?.[0];
  if (!cardId) return;
  const card = await one(ctx.pool, 'SELECT * FROM cards WHERE id=$1', [cardId]);
  if (!card) return;
  await withAppendTx(ctx.pool, async (tx) => {
    await ctx.store.append(
      [
        cardMessage(card, { kind: 'system' }, 'system', line, {
          deskItemId: item.id,
          firstAction: first.label,
        }),
      ],
      { tx },
    );
  });
}

/** The deadline wake (T0+5) or the follow-up: urgent, with the question as untrusted data. */
async function wakeAda(
  ctx: Ctx,
  orgId: string,
  item: Row,
  step: 'nudge' | 'follow_up',
  asked: Date,
  now: Date,
): Promise<boolean> {
  // An owner-only question is the owner's: Ada is never asked to take it.
  if (
    ownerOnlyOf({
      cls: 'desk.answer_question',
      item: { kind: item.kind, subkind: item.subkind, data: item.data },
    })
  )
    return false;
  const due = new Date(asked.getTime() + QUESTION_CLOCK.firstActionMinutes * 60_000);
  return enqueueWake(
    ctx.pool,
    orgId,
    {
      reason: QUESTION_DUE_REASON,
      urgency: 'urgent',
      subjectKind: 'desk',
      subjectId: item.id,
      subjectLabel: String(item.title ?? '').slice(0, 120),
      detail: {
        title: item.title,
        routedTo: item.routed_to,
        cardIds: item.card_id ? [item.card_id] : (item.affected_card_ids ?? []),
        dueAt: due.toISOString(),
        minutesLeft: Math.max(0, Math.round((due.getTime() - now.getTime()) / 60_000)),
        step,
      },
      untrusted: true,
      dedupe: { key: `operator:question:${item.id}`, state: step === 'nudge' ? 'due:5' : 'follow_up' },
    },
    now,
  );
}

/** The guard (T0+12): the system passes the question on. Returns the reason, or null when nothing could be done. */
async function passOn(
  ctx: Ctx,
  orgId: string,
  item: Row,
  ceoAgentId: string,
  now: Date,
): Promise<string | null> {
  if (item.routed_to === 'agent') {
    const why = `no one took it within ${QUESTION_CLOCK.guardMinutes} minutes`;
    return (await escalateStalled(ctx, item.id, why)) ? why : null;
  }
  if (item.held_for && item.triage === 'pending') {
    // A design approval kept for Ada at Hands-off is not a question and never goes to the owner this way.
    if ((await designHoldsKeptForAda(ctx.pool, [item.id])).size > 0) return null;
    const why = `${await ceoName(ctx.pool, orgId)} could not take it within ${QUESTION_CLOCK.firstActionMinutes} minutes: ${await ceoBusyReason(ctx, orgId, ceoAgentId, now)}`;
    return withAppendTx(ctx.pool, async (tx) => {
      // GWP-615 (4.10, the owner's note): the colleague who knows most is asked before the owner. Owner-only questions
      // and questions nobody can take are released to the Desk as before.
      const rerouted = await rerouteHeldToColleague(ctx, tx, item, ceoAgentId, why, now);
      if (rerouted) return rerouted;
      const events = await releaseHeldEvents(
        tx,
        [item.id],
        isOwnerOnlyItem(item) ? why : `${why}; no colleague could take it`,
      );
      await ctx.store.append(events, { tx });
      return events.length > 0 ? why : null;
    });
  }
  return null;
}

/**
 * A question held for Ada that she missed goes to a colleague (4.10): the hold ends (`released`) and the question is
 * passed on to the colleague in the same transaction, marked `adaMissed` so a colleague's failure goes straight to the
 * owner's Desk. Returns the reason, or null when it stays for the Desk (owner-only, or no colleague).
 */
async function rerouteHeldToColleague(
  ctx: Ctx,
  tx: Tx,
  item: Row,
  ceoAgentId: string,
  why: string,
  now: Date,
): Promise<string | null> {
  if (isOwnerOnlyItem(item)) return null;
  const route = await nextRoute(ctx, tx, {
    orgId: item.org_id,
    projectId: item.project_id ?? null,
    cardId: item.card_id ?? null,
    askerAgentId: item.asked_by_agent_id ?? null,
    askerRole: item.asked_by_role ?? null,
    from: 'raise',
    tried: [ceoAgentId, ...triedAgents(item)],
    topic: item.topic ?? null,
    subkind: item.subkind ?? null,
  });
  if (route.level !== 'peer' || !route.routedAgentId) return null;
  const released = await releaseHeldEvents(tx, [item.id], why);
  if (!released.length) return null;
  const reason = route.reason ? ` (${route.reason.text})` : '';
  const note = `${why}; asked ${route.agentName} (${route.agentRole}) at ${now.toISOString().slice(11, 16)}${reason}`;
  const card = item.card_id ? await one(tx, 'SELECT * FROM cards WHERE id=$1', [item.card_id]) : undefined;
  await ctx.store.append(
    [
      ...released,
      {
        streamId: streamId.desk(item.id),
        event: {
          type: 'QuestionEscalated',
          payload: {
            deskItemId: item.id,
            routedTo: 'agent',
            routedAgentId: route.routedAgentId,
            note,
            chainLevel: 'peer',
            adaMissed: {
              at: now.toISOString(),
              colleagueAgentId: route.routedAgentId,
              ...(route.agentName ? { colleagueName: route.agentName } : {}),
            },
          },
        },
        actor: SYSTEM_ACTOR,
        scope: item.project_id ? projectScope(item.org_id, item.project_id) : orgScope(item.org_id),
      },
      ...(card
        ? [
            cardMessage(card, { kind: 'system' }, 'system', `The question went to a colleague: ${note}`, {
              deskItemId: item.id,
            }),
          ]
        : []),
    ],
    { tx },
  );
  if (item.asked_by_agent_id)
    await startColleagueStep(ctx, tx, {
      orgId: item.org_id,
      projectId: item.project_id ?? null,
      cardId: item.card_id ?? null,
      deskItemId: item.id,
      askerAgentId: item.asked_by_agent_id,
      colleagueAgentId: route.routedAgentId,
      question: String(item.body || item.title),
      options: ((item.options ?? []) as Array<{ label?: string }>).flatMap((o) => (o.label ? [o.label] : [])),
      routing: route.reason ?? null,
    });
  return note;
}

async function ceoBusyReason(ctx: Ctx, orgId: string, ceoAgentId: string, now: Date): Promise<string> {
  const running = await one(
    ctx.pool,
    `SELECT 1 FROM shifts WHERE agent_id=$1 AND status IN ('starting','running') LIMIT 1`,
    [ceoAgentId],
  );
  if (running) return 'a CEO shift was running';
  const hour = await one<{ n: string }>(
    ctx.pool,
    `SELECT count(*) AS n FROM ceo_wakes WHERE org_id=$1 AND status IN ('taken','done') AND created_at > $2`,
    [orgId, new Date(now.getTime() - 3_600_000)],
  );
  if (Number(hour?.n ?? 0) > 0) return 'her wakes this hour did not reach it';
  return 'she did not run in time';
}
