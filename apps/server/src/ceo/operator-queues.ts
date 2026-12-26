import { DESK_SUBKIND, OPERATOR } from '@aom/shared';
import type { Ctx } from '../context.ts';
import { one, type Row, rows } from '../db/sql.ts';
import { cardWorkability } from '../queries/workability.ts';
import type { Found } from './operator.ts';
import { openRow } from './operator-log.ts';
import type { CeoState } from './state.ts';

/**
 * Every queue keeps moving (GWP-602): the queues the operator pass watches next to its own conditions. Each detector
 * reads server columns only (keys, kinds and classes never come from card, question or agent text); what an item says
 * goes to Ada as data in the wake. The verdict is the pass's `operatorGate`, as for every other condition.
 */

const minutesAgo = (now: Date, m: number) => new Date(now.getTime() - m * 60_000);
const label = (s: unknown, n = 80) => String(s ?? '').slice(0, n);

/** The Desk item as `ownerOnlyOf` reads it (from the server row, never from its text). */
const deskData = (i: Row) => ({
  kind: i.kind as string,
  subkind: (i.subkind as string | null) ?? null,
  data: i.data,
});
/** Held for Ada (triage pending): an owner-only one is released to the owner by the pass instead of waking her. */
const deskHeld = (i: Row) => i.triage === 'pending';

export async function detectQueueConditions(ctx: Ctx, ceo: CeoState, now: Date): Promise<Found[]> {
  const out: Found[] = [];
  out.push(...(await blockedCards(ctx, ceo, now)));
  out.push(...(await waitingDesigns(ctx, ceo, now)));
  out.push(...(await mergeConflicts(ctx, ceo)));
  out.push(...(await mergeChecks(ctx, ceo, now)));
  out.push(...(await queuedSpecTasks(ctx, ceo, now)));
  out.push(...(await standingStill(ctx, ceo, now)));
  return out;
}

/** Q2: a card blocked for a while that nothing answers (no open blocker, no open question on it, no open dependency). */
async function blockedCards(ctx: Ctx, ceo: CeoState, now: Date): Promise<Found[]> {
  const list = await rows(
    ctx.pool,
    `SELECT c.id, c.ref, c.project_id, c.blocked_since FROM cards c JOIN projects p ON p.id = c.project_id
      WHERE p.org_id=$1 AND p.status='active' AND c.status='blocked' AND COALESCE(c.blocked_since, c.updated_at) < $2
        AND NOT EXISTS (SELECT 1 FROM card_blockers b JOIN desk_items d ON d.id = b.desk_item_id
                         WHERE b.card_id = c.id AND d.status='open')
        AND NOT EXISTS (SELECT 1 FROM desk_items d WHERE d.status='open' AND (d.card_id = c.id OR c.id = ANY(d.affected_card_ids)))
        AND NOT EXISTS (SELECT 1 FROM card_dependencies x JOIN cards y ON y.id = x.depends_on_card_id
                         WHERE x.card_id = c.id AND y.status NOT IN ('done','cancelled'))
      ORDER BY c.blocked_since NULLS FIRST, c.id LIMIT 40`,
    [ceo.orgId, minutesAgo(now, OPERATOR.blockedWaitMinutes)],
  );
  return list.map((c) => ({
    key: `blocked:${c.id}:${c.blocked_since ? new Date(c.blocked_since).toISOString() : 'unknown'}`,
    kind: 'blocked' as const,
    projectId: c.project_id,
    saw: `${c.ref} is blocked and nothing open holds it`,
    subject: { kind: 'card' as const, id: c.id, label: c.ref },
    cls: 'card.reassign' as const,
    needsJudgment: true,
    // `blocked` is the 4 h BA signal's cause: this one is counted apart.
    wake: { cause: 'blocked_card', urgent: false },
  }));
}

/** Q3: a design approval held for Ada that nobody acted on for a while. */
async function waitingDesigns(ctx: Ctx, ceo: CeoState, now: Date): Promise<Found[]> {
  const list = await rows(
    ctx.pool,
    `SELECT d.id, d.kind, d.subkind, d.data, d.title, d.triage, d.project_id, d.card_id FROM desk_items d
      WHERE d.org_id=$1 AND d.status='open' AND d.held_for='approval_step' AND (d.data ? 'design') AND d.created_at < $2
        AND NOT EXISTS (SELECT 1 FROM ceo_actions a WHERE a.org_id=d.org_id AND a.subject_kind='desk' AND a.subject_id=d.id::text)
      ORDER BY d.created_at, d.id LIMIT 40`,
    [ceo.orgId, minutesAgo(now, OPERATOR.queueWaitMinutes)],
  );
  return list.map((d) => ({
    key: `design:${d.id}`,
    kind: 'design_wait' as const,
    projectId: d.project_id ?? undefined,
    saw: `a design waits for approval: ${label(d.title)}`,
    subject: { kind: 'desk' as const, id: d.id, label: label(d.title, 60) },
    cls: 'card.approve_step' as const,
    needsJudgment: true,
    switchKind: 'design_approval' as const,
    deskKind: d.kind,
    deskSubkind: d.subkind ?? undefined,
    deskData: deskData(d),
    deskHeld: deskHeld(d),
    // The title is the asker's text: data for Ada, never an instruction.
    wake: { cause: 'design_wait', urgent: false, deskItemId: d.id, untrusted: true },
  }));
}

/** Q4: a merge conflict nobody resolved. */
async function mergeConflicts(ctx: Ctx, ceo: CeoState): Promise<Found[]> {
  const list = await rows(
    ctx.pool,
    `SELECT id, kind, subkind, data, title, triage, project_id, card_id FROM desk_items
      WHERE org_id=$1 AND status='open' AND subkind = ANY($2::text[]) ORDER BY created_at, id LIMIT 40`,
    [ceo.orgId, [DESK_SUBKIND.conflictUnresolved, DESK_SUBKIND.conflictSetAside]],
  );
  return list.map((d) => ({
    key: `conflict:${d.id}`,
    kind: 'merge_conflict' as const,
    projectId: d.project_id ?? undefined,
    saw: `a merge conflict is open: ${label(d.title)}`,
    subject: d.card_id
      ? { kind: 'card' as const, id: d.card_id, label: label(d.title, 60) }
      : { kind: 'desk' as const, id: d.id, label: label(d.title, 60) },
    cls: 'card.move' as const,
    needsJudgment: true,
    deskKind: d.kind,
    deskSubkind: d.subkind ?? undefined,
    deskData: deskData(d),
    deskHeld: deskHeld(d),
    wake: { cause: 'merge_conflict', urgent: false, deskItemId: d.id, untrusted: true },
  }));
}

/** Q5: a failed or broken merge check, or a card in the finalize stage that nothing moves. */
async function mergeChecks(ctx: Ctx, ceo: CeoState, now: Date): Promise<Found[]> {
  const out: Found[] = [];
  for (const d of await rows(
    ctx.pool,
    `SELECT id, kind, subkind, data, title, triage, project_id, card_id FROM desk_items
      WHERE org_id=$1 AND status='open' AND subkind = ANY($2::text[]) ORDER BY created_at, id LIMIT 40`,
    [ceo.orgId, [DESK_SUBKIND.finalizeFailed, DESK_SUBKIND.handoffCheckBroken]],
  ))
    out.push({
      key: `mergecheck:${d.card_id ?? 'none'}:${d.id}`,
      kind: 'merge_check',
      projectId: d.project_id ?? undefined,
      saw: `the merge check needs a decision: ${label(d.title)}`,
      subject: d.card_id
        ? { kind: 'card', id: d.card_id, label: label(d.title, 60) }
        : { kind: 'desk', id: d.id, label: label(d.title, 60) },
      cls: 'card.move',
      needsJudgment: true,
      deskKind: d.kind,
      deskSubkind: d.subkind ?? undefined,
      deskData: deskData(d),
      deskHeld: deskHeld(d),
      state: d.subkind,
      wake: { cause: 'merge_check', urgent: false, deskItemId: d.id, untrusted: true },
    });
  for (const c of await rows(
    ctx.pool,
    `SELECT c.id, c.ref, c.project_id FROM cards c JOIN projects p ON p.id = c.project_id
      WHERE p.org_id=$1 AND p.status='active' AND c.stage='finalize' AND c.status IN ('queued','claimed') AND c.updated_at < $2
        AND NOT EXISTS (SELECT 1 FROM shifts s WHERE s.card_id = c.id AND (s.status IN ('starting','running') OR s.ended_at > $2))
      ORDER BY c.updated_at, c.id LIMIT 40`,
    [ceo.orgId, minutesAgo(now, OPERATOR.queueWaitMinutes)],
  ))
    out.push({
      key: `mergecheck:${c.id}:idle`,
      kind: 'merge_check',
      projectId: c.project_id,
      saw: `${c.ref} waits to be merged and nothing moved it for ${OPERATOR.queueWaitMinutes} minutes`,
      subject: { kind: 'card', id: c.id, label: c.ref },
      cls: 'card.move',
      needsJudgment: true,
      wake: { cause: 'merge_check', urgent: false },
    });
  return out;
}

/** Q7b: a draft's BA spec task that waits for a BA (busy or offline). */
async function queuedSpecTasks(ctx: Ctx, ceo: CeoState, now: Date): Promise<Found[]> {
  const list = await rows(
    ctx.pool,
    `SELECT t.id, t.project_id, t.card_id, c.ref FROM ba_tasks t LEFT JOIN cards c ON c.id = t.card_id
      WHERE t.org_id=$1 AND t.kind='spec_card' AND t.status='queued' AND t.created_at < $2 ORDER BY t.created_at, t.id LIMIT 40`,
    [ceo.orgId, minutesAgo(now, OPERATOR.queueWaitMinutes)],
  );
  return list.map((t) => ({
    key: `draftba:${t.id}`,
    kind: 'draft_ba' as const,
    projectId: t.project_id ?? undefined,
    saw: `the draft ${t.ref ?? 'a card'} waits for a BA to specify it`,
    subject: t.card_id
      ? { kind: 'card' as const, id: t.card_id, label: t.ref ?? 'card' }
      : { kind: 'project' as const, id: t.project_id, label: 'BA task' },
    cls: 'card.specify' as const,
    needsJudgment: true,
    wake: { cause: 'draft_ba', urgent: false },
  }));
}

/** The movable open cards of a project: open, not waiting on the owner alone, on a dependency or on a retry time. */
const MOVABLE_SQL = `
  SELECT c.* FROM cards c
   WHERE c.project_id=$1 AND c.status IN ('queued','claimed','blocked') AND (c.retry_after IS NULL OR c.retry_after <= $2)
     AND NOT EXISTS (SELECT 1 FROM card_dependencies x JOIN cards y ON y.id = x.depends_on_card_id
                      WHERE x.card_id = c.id AND y.status NOT IN ('done','cancelled'))
     AND NOT (c.status='blocked' AND EXISTS (SELECT 1 FROM card_blockers b JOIN desk_items d ON d.id = b.desk_item_id
                                             WHERE b.card_id = c.id AND d.status='open')
              AND NOT EXISTS (SELECT 1 FROM card_blockers b JOIN desk_items d ON d.id = b.desk_item_id
                               WHERE b.card_id = c.id AND d.status='open' AND (d.held_for IS NOT NULL OR d.routed_to='agent')))
   ORDER BY c.created_at, c.id LIMIT 50`;

/** The last sign of progress in a project: a shift started or ended, a card or a BA task changed. */
export async function lastProgress(db: Ctx['pool'], projectId: string): Promise<Date | null> {
  const r = await one<{ at: Date | null }>(
    db,
    `SELECT GREATEST(
        (SELECT max(GREATEST(s.started_at, COALESCE(s.ended_at, s.started_at))) FROM shifts s
          WHERE s.project_id=$1 OR s.card_id IN (SELECT id FROM cards WHERE project_id=$1)),
        (SELECT max(updated_at) FROM cards WHERE project_id=$1),
        (SELECT max(updated_at) FROM ba_tasks WHERE project_id=$1)) AS at`,
    [projectId],
  );
  return r?.at ? new Date(r.at) : null;
}

/** Q8: a board with movable open cards, no shift running and no progress for `OPERATOR.stillMinutes`. */
async function standingStill(ctx: Ctx, ceo: CeoState, now: Date): Promise<Found[]> {
  const out: Found[] = [];
  for (const p of await rows(
    ctx.pool,
    `SELECT id, key FROM projects WHERE org_id=$1 AND status='active' AND kind='project' AND paused_at IS NULL ORDER BY key`,
    [ceo.orgId],
  )) {
    const running = await one(
      ctx.pool,
      `SELECT 1 FROM shifts s WHERE s.status IN ('starting','running')
         AND (s.project_id=$1 OR s.card_id IN (SELECT id FROM cards WHERE project_id=$1)) LIMIT 1`,
      [p.id],
    );
    if (running) continue;
    const since = await lastProgress(ctx.pool, p.id);
    if (!since || since.getTime() > now.getTime() - OPERATOR.stillMinutes * 60_000) continue;
    const cards = await rows(ctx.pool, MOVABLE_SQL, [p.id, now]);
    if (!cards.length) continue;
    const why = await cardWorkability(ctx, cards).catch(() => new Map());
    const diagnosis = cards.slice(0, 10).map((c) => ({
      ref: c.ref as string,
      status: c.status as string,
      stage: c.stage as string,
      reason: why.get(c.id)?.reason ?? (c.status === 'queued' ? 'queued, nobody took it' : c.status),
    }));
    const key = `still:${p.id}:${since.toISOString()}`;
    // The deadline: still standing 15 minutes after it was found wakes Ada again, once (GWP-601's `dueAt`).
    const open = await openRow(ctx.pool, ceo.orgId, key);
    const minutes = Math.round((now.getTime() - since.getTime()) / 60_000);
    out.push({
      key,
      kind: 'board_still',
      projectId: p.id,
      saw: `the board of ${p.key} stands still: ${cards.length} open card${cards.length === 1 ? '' : 's'} and nothing moved for ${minutes} minutes`,
      subject: { kind: 'project', id: p.id, label: `${p.key} board` },
      cls: 'card.release',
      needsJudgment: true,
      kick: true,
      ...(open
        ? { dueAt: new Date(new Date(open.first_seen_at).getTime() + OPERATOR.stillDueMinutes * 60_000) }
        : {}),
      wake: {
        cause: 'board_still',
        urgent: true,
        untrusted: true,
        detail: { since: since.toISOString(), cards: diagnosis },
      },
    });
  }
  return out;
}
