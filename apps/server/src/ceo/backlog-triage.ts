import { randomUUID } from 'node:crypto';
import {
  backlogItemReservation,
  capReleaseNow,
  DESK_SUBKIND,
  type InvolvementLevel,
  involvementOf,
  isOwnersOwn,
  similarity,
  streamId,
  TRIAGE,
  type TriageDecision,
  type TriageItemFacts,
  type TriageReportEntry,
  type TriageState,
  type TriageVerdict,
  triageGate,
  triageVerdict,
} from '@aom/shared';
import type { AuthSession } from '../auth/sessions.ts';
import { dropBacklogItemIn, sendBacklogItem } from '../commands/backlog.ts';
import { projectScope } from '../commands/common.ts';
import { openItemForSubject } from '../commands/desk-coalesce.ts';
import type { Ctx } from '../context.ts';
import { exec, one, type Queryable, type Row, rows } from '../db/sql.ts';
import { type Tx, withAppendTx } from '../db/tx.ts';
import type { AppendInput } from '../eventstore/types.ts';
import { ceoName } from '../push/ceo-name.ts';
import { defaultSituation, recordDecisionIn, triageDecisionRef } from './decision-memory.ts';
import { actAsAda } from './operator.ts';
import type { CeoState } from './state.ts';

/**
 * Backlog triage after a release (GWP-422). Every open item of a project gets one verdict per run: release now, next
 * batch, park or drop, with a reason. The verdict is a pure rule (shared `triageVerdict`); the owner's involvement level
 * and the reserved list decide who acts on it (shared `triageGate`). Acting verdicts go through `runAction` as Ada; the
 * rest are events on the item's own stream. No tokens are spent. The run continues on later passes until every item has a
 * verdict, so a limit never loses or doubles anything.
 */

export interface TriageRunInput {
  orgId: string;
  projectId: string;
  projectKey: string;
  runKey: string;
  trigger: 'release' | 'sweep' | 'asked';
  releaseLabel?: string | undefined;
  releaseAt?: Date | undefined;
  openItems: number;
}

export interface TriageRunResult {
  complete: boolean;
  did: string;
  counts: Record<string, number>;
}

const BA_TEXT = 'Hire a BA: release now needs one';

/**
 * The migration that installed backlog triage on this database. Only a release tagged or published after it was applied
 * can start a release triage: releases a project already had when the feature arrived never do, on the first operator
 * pass or later. Its `schema_migrations.applied_at` is written once per database and survives restarts, projection
 * rebuilds and wipes. Without the row no release starts a triage.
 */
export const TRIAGE_INSTALL_MIGRATION = '3066_backlog_triage.sql';

/** One line of at most `n` characters, as the backlog actions label their subject. */
const truncate = (s: string, n: number): string => {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

// ------------------------------------------------------------------------------------------------ detection

/**
 * Every run still open, a new run after a release (30 minutes quiet), and a sweep of an untriaged backlog.
 *
 * At most one weekly sweep per organization runs at a time: while a sweep run of the organization is open no new sweep
 * starts, and otherwise only one due project is picked. Start order: the project that has waited longest (never
 * triaged first, then the oldest last triage run of any trigger), then the most untriaged open items, then the project
 * key A to Z. Release triages are not limited by this and never hold the sweep slot.
 */
export async function detectTriageNeeds(db: Queryable, orgId: string, now: Date): Promise<TriageRunInput[]> {
  const out: TriageRunInput[] = [];
  const open = await rows(
    db,
    `SELECT r.*, p.key AS project_key,
            (SELECT count(*) FROM backlog_items b WHERE b.project_id = r.project_id AND b.status='open')::int AS open_items
       FROM backlog_triage_runs r JOIN projects p ON p.id = r.project_id
      WHERE r.org_id=$1 AND r.completed_at IS NULL ORDER BY r.started_at`,
    [orgId],
  );
  for (const r of open)
    out.push({
      orgId,
      projectId: r.project_id,
      projectKey: r.project_key,
      runKey: r.run_key,
      trigger: r.trigger,
      releaseLabel: r.release_label ?? undefined,
      releaseAt: r.release_at ?? undefined,
      openItems: r.open_items,
    });
  const taken = new Set(open.map((r) => r.project_id as string));

  const quiet = new Date(now.getTime() - TRIAGE.releaseQuietMinutes * 60_000);
  for (const r of await rows(
    db,
    `SELECT r.project_id, p.key,
            max(COALESCE(r.tagged_at, r.published_at)) AS at,
            (array_agg(r.id ORDER BY COALESCE(r.tagged_at, r.published_at) DESC))[1] AS ship_id,
            (array_agg(COALESCE(NULLIF(r.tag,''), r.version) ORDER BY COALESCE(r.tagged_at, r.published_at) DESC))[1] AS label,
            (SELECT count(*) FROM backlog_items b WHERE b.project_id = r.project_id AND b.status='open')::int AS open_items,
            (SELECT max(t.release_at) FROM backlog_triage_runs t WHERE t.project_id = r.project_id AND t.trigger='release') AS last_at
       FROM release_ships r JOIN projects p ON p.id = r.project_id
      WHERE p.org_id=$1 AND p.status='active' AND r.status IN ('tagged','published')
        AND COALESCE(r.tagged_at, r.published_at) IS NOT NULL
        AND COALESCE(r.tagged_at, r.published_at) > (SELECT applied_at FROM schema_migrations WHERE version=$2)
      GROUP BY r.project_id, p.key`,
    [orgId, TRIAGE_INSTALL_MIGRATION],
  )) {
    if (taken.has(r.project_id) || !r.open_items) continue;
    if (new Date(r.at) > quiet) continue;
    if (r.last_at && new Date(r.at) <= new Date(r.last_at)) continue;
    taken.add(r.project_id);
    out.push({
      orgId,
      projectId: r.project_id,
      projectKey: r.key,
      runKey: `release:${r.ship_id}`,
      trigger: 'release',
      releaseLabel: `${r.key} ${r.label}`,
      releaseAt: new Date(r.at),
      openItems: r.open_items,
    });
  }

  // One weekly sweep per organization at a time: an open sweep holds the slot until it completes, fails or is cancelled
  // (release and asked runs never hold it). Waiting projects stay due, as they have no run started this week.
  if (open.some((r) => r.trigger === 'sweep')) return out;
  const weekAgo = new Date(now.getTime() - TRIAGE.sweepDays * 86_400_000);
  for (const r of await rows(
    db,
    `SELECT p.id, p.key, count(*)::int AS n,
            (SELECT max(t.started_at) FROM backlog_triage_runs t WHERE t.project_id = p.id) AS last_at
       FROM projects p JOIN backlog_items b ON b.project_id = p.id AND b.status='open' AND b.triage_verdict IS NULL
      WHERE p.org_id=$1 AND p.status='active'
        AND NOT EXISTS (SELECT 1 FROM backlog_triage_runs t WHERE t.project_id = p.id AND t.started_at > $2)
      GROUP BY p.id, p.key HAVING count(*) >= $3
      ORDER BY last_at ASC NULLS FIRST, n DESC, p.key ASC`,
    [orgId, weekAgo, TRIAGE.untriagedThreshold],
  )) {
    if (taken.has(r.id)) continue;
    out.push({
      orgId,
      projectId: r.id,
      projectKey: r.key,
      runKey: `sweep:${r.id}:${now.toISOString().slice(0, 10)}`,
      trigger: 'sweep',
      openItems: r.n,
    });
    break;
  }
  return out;
}

/**
 * Ends a triage run that cannot finish (failed or cancelled), whatever started it, so it is not tried again and the
 * organization's next sweep may start on a later pass. The run row is written when the error came before it existed:
 * the project then has a run this week and is not picked again, so it cannot block the queue; a release run also keeps
 * its `release_at`, which is what stops the same release from being detected again. `counts.ended` records why it ended.
 */
export async function endTriageRun(
  db: Queryable,
  run: TriageRunInput,
  level: string,
  ended: 'failed' | 'cancelled',
  now: Date,
): Promise<void> {
  await exec(
    db,
    `INSERT INTO backlog_triage_runs (run_key, org_id, project_id, trigger, release_label, release_at, level, started_at,
                                      completed_at, counts)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8,jsonb_build_object('ended',$9::text))
     ON CONFLICT (run_key) DO UPDATE SET completed_at=EXCLUDED.completed_at,
       counts = backlog_triage_runs.counts || EXCLUDED.counts`,
    [
      run.runKey,
      run.orgId,
      run.projectId,
      run.trigger,
      run.releaseLabel ?? null,
      run.releaseAt ?? null,
      level,
      now,
      ended,
    ],
  );
}

// ------------------------------------------------------------------------------------------------ facts

async function loadFacts(
  db: Queryable,
  run: TriageRunInput,
  items: Row[],
): Promise<Map<string, TriageItemFacts>> {
  const ids = items.map((i) => i.id as string);
  const live = new Map<string, string[]>();
  for (const r of await rows(
    db,
    `SELECT l.item_id, c.ref FROM backlog_item_cards l JOIN cards c ON c.id = l.card_id
      WHERE l.item_id = ANY($1::uuid[]) AND c.status NOT IN ('done','cancelled') ORDER BY c.number`,
    [ids],
  )) {
    const list = live.get(r.item_id) ?? [];
    list.push(r.ref);
    live.set(r.item_id, list);
  }
  const prev = new Map<string, TriageItemFacts['previous']>();
  for (const r of await rows(
    db,
    `SELECT item_id, verdict, state, run_key, created_at, rule FROM backlog_triage_verdicts
      WHERE item_id = ANY($1::uuid[]) AND run_key <> $2 ORDER BY created_at DESC`,
    [ids, run.runKey],
  )) {
    const list = prev.get(r.item_id) ?? [];
    list.push({
      verdict: r.verdict,
      state: r.state,
      runKey: r.run_key,
      at: new Date(r.created_at),
      rule: r.rule,
    });
    prev.set(r.item_id, list);
  }
  const since = new Date(Date.now() - TRIAGE.repeatLookbackDays * 86_400_000);
  const closed = await rows(
    db,
    `SELECT id, title, status, updated_at, drop_reason, dropped_by, card_ref FROM backlog_items
      WHERE project_id=$1 AND status IN ('dropped','done') AND updated_at > $2
        AND NOT EXISTS (SELECT 1 FROM backlog_triage_verdicts v WHERE v.item_id = backlog_items.id AND v.rule='repeat_open')
      ORDER BY updated_at DESC LIMIT $3`,
    [run.projectId, since, TRIAGE.repeatLookbackMax],
  );
  const cards = await rows(
    db,
    `SELECT id, ref, title, updated_at FROM cards WHERE project_id=$1 AND status='done' AND updated_at > $2
      ORDER BY updated_at DESC LIMIT $3`,
    [run.projectId, since, TRIAGE.repeatLookbackMax],
  );
  const facts = new Map<string, TriageItemFacts>();
  for (const it of items) {
    const f: TriageItemFacts = {
      id: it.id,
      title: it.title,
      description: it.description ?? '',
      priority: it.priority,
      tags: it.tags ?? [],
      flagged: !!it.flagged,
      source: it.source_kind,
      createdAt: new Date(it.created_at),
      updatedAt: new Date(it.updated_at),
      liveLinkedCards: live.get(it.id) ?? [],
      previous: prev.get(it.id) ?? [],
    };
    const near = (a: string, b: string) => similarity(a, b) >= TRIAGE.repeatSimilarity;
    const dropped = closed.find((c) => c.status === 'dropped' && c.id !== it.id && near(it.title, c.title));
    const done = closed.find((c) => c.status === 'done' && c.id !== it.id && near(it.title, c.title));
    const card = cards.find((c) => near(it.title, c.title));
    // A duplicate keeps the older open item.
    const older = items.find(
      (o) =>
        o.id !== it.id &&
        (new Date(o.created_at) < new Date(it.created_at) ||
          (new Date(o.created_at).getTime() === new Date(it.created_at).getTime() && o.id < it.id)) &&
        near(it.title, o.title),
    );
    if (dropped)
      f.repeatOf = {
        kind: 'item_dropped',
        id: dropped.id,
        label: dropped.title,
        at: new Date(dropped.updated_at),
        reason: dropped.drop_reason ?? undefined,
      };
    else if (done)
      f.repeatOf = {
        kind: 'item_done',
        id: done.id,
        label: done.card_ref ?? done.title,
        at: new Date(done.updated_at),
      };
    else if (card)
      f.repeatOf = { kind: 'card_done', id: card.id, label: card.ref, at: new Date(card.updated_at) };
    else if (older)
      f.repeatOf = { kind: 'item_open', id: older.id, label: older.title, at: new Date(older.created_at) };
    facts.set(it.id, f);
  }
  return facts;
}

// ------------------------------------------------------------------------------------------------ the run

interface Recorded {
  verdict: TriageVerdict;
  rule: string;
  reason: string;
  state: TriageState;
  why?: string | undefined;
  repeatOfId?: string | undefined;
  cardRef?: string | undefined;
}

const triagedEvent = (
  ctx: Ctx,
  ceo: CeoState,
  run: TriageRunInput,
  itemId: string,
  level: InvolvementLevel,
  r: Recorded,
  by?: { userId: string },
): AppendInput => ({
  streamId: streamId.backlog(itemId),
  event: {
    type: 'BacklogItemTriaged',
    payload: {
      itemId,
      runKey: run.runKey,
      ...(run.releaseLabel ? { releaseLabel: run.releaseLabel } : {}),
      verdict: r.verdict,
      rule: r.rule,
      reason: r.reason.slice(0, 500),
      state: r.state,
      ...(r.why ? { why: r.why.slice(0, 300) } : {}),
      ...(r.repeatOfId ? { repeatOfId: r.repeatOfId.slice(0, 100) } : {}),
      ...(r.cardRef ? { cardRef: r.cardRef } : {}),
      level,
    },
  },
  actor: by ? { kind: 'user', id: by.userId } : { kind: 'agent', id: ceo.agentId as string },
  scope: projectScope(run.orgId, run.projectId),
});

/**
 * The verdict event and, for a park or next-batch verdict Ada acted on, her decision memory, in one transaction. Drop and
 * release now get theirs from the engine with the action; a park or next batch changes nothing, so it has no action.
 */
async function appendVerdict(
  ctx: Ctx,
  ceo: CeoState,
  run: TriageRunInput,
  item: { id: string; title: string },
  level: InvolvementLevel,
  rec: Recorded,
): Promise<void> {
  await withAppendTx(ctx.pool, async (tx) => {
    await ctx.store.append([triagedEvent(ctx, ceo, run, item.id, level, rec)], { tx });
    if (rec.state === 'acted' && (rec.verdict === 'park' || rec.verdict === 'next_batch') && ceo.agentId)
      await recordDecisionIn(ctx, tx, {
        orgId: run.orgId,
        ceoAgentId: ceo.agentId,
        cls: 'backlog.manage',
        what: rec.verdict === 'park' ? 'Park a backlog item' : 'Keep a backlog item for the next batch',
        reason: `Backlog triage: ${rec.reason}`,
        subjectKind: 'backlog_item',
        subjectId: item.id,
        subjectLabel: `${run.projectKey}: ${truncate(item.title, 80)}`,
        situation: defaultSituation('backlog.manage', 'backlog_item', item.id),
        refs: [],
        level: involvementOf(ceo.storedPolicy ?? ceo.policy).level,
        sourceRef: triageDecisionRef(run.runKey, item.id),
      });
  });
}

export async function runBacklogTriage(
  ctx: Ctx,
  ceo: CeoState,
  run: TriageRunInput,
  now: Date,
): Promise<TriageRunResult> {
  const db = ctx.pool;
  const level = involvementOf(ceo.policy).level;
  // a run of any trigger on a project that is no longer active (archived) ends as cancelled and is not picked up again
  if (!(await one(db, `SELECT 1 FROM projects WHERE id=$1 AND status='active'`, [run.projectId]))) {
    await endTriageRun(db, run, level, 'cancelled', now);
    return {
      complete: true,
      did:
        run.trigger === 'sweep'
          ? 'Stopped the backlog sweep: the project is no longer active.'
          : 'Stopped the backlog triage: the project is no longer active.',
      counts: {},
    };
  }
  await exec(
    db,
    `INSERT INTO backlog_triage_runs (run_key, org_id, project_id, trigger, release_label, release_at, level, started_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (run_key) DO NOTHING`,
    [
      run.runKey,
      run.orgId,
      run.projectId,
      run.trigger,
      run.releaseLabel ?? null,
      run.releaseAt ?? null,
      level,
      now,
    ],
  );
  let acts = 0;
  const key = (itemId: string) => `triage:${run.runKey}:${itemId}`;

  const carry = async (itemId: string, title: string, d: Recorded): Promise<Recorded | 'limit'> => {
    const reason = d.reason;
    // The hourly budget is checked first: past it the engine would write a recommendation row and a Desk item per
    // item under this key, and a later retry would then see a "duplicate" that did nothing.
    const hourAgo = new Date(now.getTime() - 3_600_000);
    const used = await one<{ n: string }>(
      db,
      `SELECT count(*)::text AS n FROM ceo_actions WHERE org_id=$1 AND mode='decided' AND created_at > $2
         AND idem_key <> $3`,
      [run.orgId, hourAgo, key(itemId)],
    );
    if (Number(used?.n ?? 0) >= ceo.policy.limits.maxActionsPerHour) return 'limit';
    const r =
      d.verdict === 'drop'
        ? await actAsAda(ctx, ceo, {
            action: 'backlog-update',
            params: { item: itemId, drop: true, reason },
            reason: `Backlog triage: ${reason}`,
            key: key(itemId),
          })
        : await actAsAda(ctx, ceo, {
            action: 'backlog-send',
            params: { item: itemId },
            reason: `Backlog triage: ${reason}`,
            key: key(itemId),
          });
    acts++;
    if (r.status === 'duplicate' && (r as { mode?: string }).mode !== 'decided')
      return { ...d, state: 'suggested', why: 'an earlier attempt did not go through' };
    if (r.status === 'duplicate' || r.status === 'executed') {
      if (d.verdict === 'drop') return { ...d, state: 'acted' };
      const first = (
        r.result?.results as
          | Array<{ ok: boolean; cardRef?: string; error?: string; code?: string }>
          | undefined
      )?.[0];
      if (!first || first.ok)
        return { ...d, state: 'acted', ...(first?.cardRef ? { cardRef: first.cardRef } : {}) };
      if (first.code === 'no_ba' || /Hire a business analyst/i.test(first.error ?? ''))
        return { ...d, verdict: 'next_batch', reason: BA_TEXT, state: 'acted' };
      return { ...d, state: 'suggested', why: `Sending "${title}" failed: ${first.error ?? 'unknown'}` };
    }
    if (/limit|in the last/i.test(r.message)) return 'limit';
    return { ...d, state: 'suggested', why: r.message };
  };

  // 1. Acts that hit a limit earlier are retried with the same key.
  for (const p of await rows(
    db,
    `SELECT v.*, b.title FROM backlog_triage_verdicts v JOIN backlog_items b ON b.id = v.item_id
      WHERE v.run_key=$1 AND v.state='pending' ORDER BY v.created_at, v.item_id`,
    [run.runKey],
  )) {
    if (acts >= TRIAGE.maxActsPerPass) break;
    const still = await one(db, `SELECT 1 FROM backlog_items WHERE id=$1 AND status='open'`, [p.item_id]);
    const base: Recorded = { verdict: p.verdict, rule: p.rule, reason: p.reason, state: 'pending' };
    const res = still
      ? await carry(p.item_id, p.title, base)
      : { ...base, state: 'suggested' as const, why: 'it changed meanwhile' };
    if (res === 'limit') break;
    await appendVerdict(ctx, ceo, run, { id: p.item_id, title: p.title }, level, res);
  }

  // 2. Items with no verdict in this run.
  const items = await rows(
    db,
    `SELECT b.* FROM backlog_items b
      WHERE b.project_id=$1 AND b.status='open'
        AND NOT EXISTS (SELECT 1 FROM backlog_triage_verdicts v WHERE v.item_id = b.id AND v.run_key=$2)
      ORDER BY b.created_at, b.id`,
    [run.projectId, run.runKey],
  );
  if (items.length) {
    const name = await ceoName(db, run.orgId);
    const facts = await loadFacts(db, run, items);
    const ds = items.map((it) => {
      const item = facts.get(it.id) as TriageItemFacts;
      return { item, d: triageVerdict(item, now) as TriageDecision };
    });
    const already = Number(
      (
        await one<{ n: string }>(
          db,
          `SELECT count(*)::text AS n FROM backlog_triage_verdicts WHERE run_key=$1 AND verdict='release_now'`,
          [run.runKey],
        )
      )?.n ?? 0,
    );
    capReleaseNow(ds, Math.max(0, TRIAGE.releaseNowMax - already));
    for (const { item, d } of ds) {
      const reserved = backlogItemReservation(item);
      const corrected = !!(await one(
        db,
        `SELECT 1 FROM ceo_actions WHERE org_id=$1 AND subject_kind='backlog_item' AND subject_id=$2 AND status='undone' LIMIT 1`,
        [run.orgId, item.id],
      ));
      const last = item.previous[0];
      const gate = triageGate({
        verdict: d.verdict,
        level,
        classMode: (cls) => ceo.effectivePolicy.classes[cls]?.mode ?? 'decide',
        reserved,
        reservedDelegated: reserved?.key ? ceo.effectivePolicy.delegated.includes(reserved.key) : false,
        ownersOwn: isOwnersOwn(item),
        ownerCorrected: corrected,
        ownerKept: !!last && last.state === 'owner_kept' && item.updatedAt.getTime() <= last.at.getTime(),
        ceoName: name,
      });
      const base: Recorded = {
        verdict: d.verdict,
        rule: d.rule,
        reason: d.reason,
        state: 'suggested',
        ...(d.repeatOfId ? { repeatOfId: d.repeatOfId } : {}),
      };
      let rec: Recorded;
      if (gate.state === 'with_owner') rec = { ...base, state: 'with_owner', why: gate.why };
      else if (gate.state === 'suggested') rec = { ...base, state: 'suggested', why: gate.why };
      else if (d.verdict === 'park' || d.verdict === 'next_batch') rec = { ...base, state: 'acted' };
      else if (acts >= TRIAGE.maxActsPerPass)
        continue; // no verdict yet: taken on the next pass
      else {
        const res = await carry(item.id, item.title, { ...base, state: 'pending' });
        if (res === 'limit') rec = { ...base, state: 'pending' };
        else rec = res;
      }
      await appendVerdict(ctx, ceo, run, item, level, rec);
    }
  }

  // 3. One Desk question for everything left to the owner.
  if (level !== 'hands_on') await raiseBundle(ctx, ceo, run);

  // 4. Done when every open item has a verdict and nothing waits on a limit.
  const left = await one<{ n: string }>(
    db,
    `SELECT (SELECT count(*) FROM backlog_items b WHERE b.project_id=$1 AND b.status='open'
               AND NOT EXISTS (SELECT 1 FROM backlog_triage_verdicts v WHERE v.item_id=b.id AND v.run_key=$2))
          + (SELECT count(*) FROM backlog_triage_verdicts WHERE run_key=$2 AND state='pending') AS n`,
    [run.projectId, run.runKey],
  );
  const complete = Number(left?.n ?? 0) === 0;
  const counts: Record<string, number> = {};
  for (const r of await rows<{ k: string; n: number }>(
    db,
    `SELECT CASE WHEN state IN ('with_owner','suggested','owner_kept','pending') THEN state ELSE verdict END AS k, count(*)::int AS n
       FROM backlog_triage_verdicts WHERE run_key=$1 GROUP BY 1`,
    [run.runKey],
  ))
    counts[r.k] = r.n;
  if (complete)
    await exec(db, `UPDATE backlog_triage_runs SET completed_at=$2, counts=$3 WHERE run_key=$1`, [
      run.runKey,
      now,
      JSON.stringify(counts),
    ]);
  const c = (k: string) => counts[k] ?? 0;
  const did =
    level === 'hands_on'
      ? 'Suggested a verdict for each (Hands-on: nothing done).'
      : `${complete ? 'Triaged them' : 'Triaging them'}: ${c('release_now')} released now, ${c('next_batch')} next batch, ${c('park')} parked, ${c('drop')} dropped, ${c('with_owner')} left for you.`;
  return { complete, did, counts };
}

/** One `backlog_triage` question per run: updated in place while it is open, never doubled. */
async function raiseBundle(ctx: Ctx, ceo: CeoState, run: TriageRunInput): Promise<void> {
  const db = ctx.pool;
  const list = await rows(
    db,
    `SELECT v.item_id, v.verdict, v.reason, v.why, b.title FROM backlog_triage_verdicts v
       JOIN backlog_items b ON b.id = v.item_id
      WHERE v.run_key=$1 AND v.state='with_owner' AND b.status='open' ORDER BY v.created_at, v.item_id`,
    [run.runKey],
  );
  if (!list.length) return;
  const label = run.releaseLabel ?? `${run.projectKey} backlog`;
  const words = (v: string) => v.replace('_', ' ');
  const lines = list
    .slice(0, TRIAGE.deskListMax)
    .map((r) => `- ${r.title}: I suggest ${words(r.verdict)}. ${r.reason}${r.why ? ` (${r.why})` : ''}`);
  if (list.length > TRIAGE.deskListMax)
    lines.push(`and ${list.length - TRIAGE.deskListMax} more on the Backlog page (Waiting for you)`);
  const title = `${run.projectKey} backlog${run.releaseLabel ? ` after ${label}` : ''}: ${list.length} ${list.length === 1 ? 'item needs' : 'items need'} you`;
  const data = {
    runKey: run.runKey,
    projectId: run.projectId,
    items: list.map((r) => ({ itemId: r.item_id, verdict: r.verdict, reason: r.reason })),
  };
  const subjectKey = `backlog_triage:${run.runKey}`;
  const open = await openItemForSubject(db, run.orgId, subjectKey);
  const scope = projectScope(run.orgId, run.projectId);
  const actor = { kind: 'system' as const, id: null };
  if (open) {
    const cur = await one(db, 'SELECT data FROM desk_items WHERE id=$1', [open.id]);
    const same =
      ((cur?.data as { items?: unknown[] } | null)?.items ?? [])
        .map((i) => (i as { itemId: string }).itemId)
        .join() === data.items.map((i) => i.itemId).join();
    if (same) return;
    await ctx.store.append([
      {
        streamId: streamId.desk(open.id),
        event: {
          type: 'DeskItemUpdated',
          payload: { deskItemId: open.id, title, body: lines.join('\n'), data },
        },
        actor,
        scope,
      },
    ]);
    return;
  }
  const deskItemId = randomUUID();
  await ctx.store.append([
    {
      streamId: streamId.desk(deskItemId),
      event: {
        type: 'DeskItemCreated' as const,
        payload: {
          deskItemId,
          kind: 'escalation',
          subkind: DESK_SUBKIND.backlogTriage,
          title,
          body: lines.join('\n'),
          options: [
            { id: 'o1', label: `Do what ${await ceoName(db, run.orgId)} suggests` },
            { id: 'o2', label: 'Keep them open' },
          ],
          blocking: false,
          pinned: false,
          projectId: run.projectId,
          affectedCardIds: [],
          data,
          askedBy: { kind: 'system' as const },
          subjectKey,
        },
      },
      actor,
      scope,
    },
  ]);
  await exec(db, `UPDATE backlog_triage_runs SET desk_item_id=$2 WHERE run_key=$1`, [run.runKey, deskItemId]);
}

// ------------------------------------------------------------------------------------------------ the owner's answer

/** "Keep them open" marks every listed item kept (in the answer transaction). Anything but "Do what Ada suggests" keeps. */
export async function backlogTriageAnswered(
  ctx: Ctx,
  tx: Tx,
  item: Row,
  optionId: string | undefined,
  user: AuthSession['user'],
): Promise<
  { items: Array<{ itemId: string; verdict: TriageVerdict; reason: string }>; runKey: string } | undefined
> {
  if (item.subkind !== DESK_SUBKIND.backlogTriage) return undefined;
  const data = (item.data ?? {}) as {
    runKey?: string;
    items?: Array<{ itemId: string; verdict: TriageVerdict; reason: string }>;
  };
  if (!data.runKey || !data.items?.length) return undefined;
  if (optionId === 'o1') return { items: data.items, runKey: data.runKey };
  const events: AppendInput[] = [];
  for (const it of data.items) {
    const row = await one(tx, `SELECT * FROM backlog_triage_verdicts WHERE item_id=$1 AND run_key=$2`, [
      it.itemId,
      data.runKey,
    ]);
    const open = await one(tx, `SELECT 1 FROM backlog_items WHERE id=$1 AND status='open'`, [it.itemId]);
    if (!row || !open) continue;
    events.push(ownerEvent(row, 'owner_kept', user.id));
  }
  if (events.length) await ctx.store.append(events, { tx });
  return undefined;
}

function ownerEvent(row: Row, state: TriageState, userId: string): AppendInput {
  return {
    streamId: streamId.backlog(row.item_id),
    event: {
      type: 'BacklogItemTriaged',
      payload: {
        itemId: row.item_id,
        runKey: row.run_key,
        ...(row.release_label ? { releaseLabel: row.release_label } : {}),
        verdict: row.verdict,
        rule: row.rule,
        reason: row.reason,
        state,
        level: row.level,
      },
    },
    actor: { kind: 'user', id: userId },
    scope: { orgId: row.org_id, projectId: row.project_id, audience: 'project' as const },
  };
}

/**
 * The owner's undo of a park or next-batch verdict Ada acted on: the item stays open and is the owner's (`owner_kept`), so
 * a later run only suggests closing it until it changes. A park or next batch changed nothing on the item, so there is
 * nothing else to reverse. Returns what happened, in words.
 */
export async function keepTriagedItem(
  ctx: Ctx,
  user: AuthSession['user'],
  runKey: string,
  itemId: string,
): Promise<string> {
  return withAppendTx(ctx.pool, async (tx) => {
    const row = await one(
      tx,
      `SELECT * FROM backlog_triage_verdicts WHERE item_id=$1 AND run_key=$2 FOR UPDATE`,
      [itemId, runKey],
    );
    if (!row) return 'Not undone: that verdict was not found.';
    if (row.state === 'owner_kept') return 'Not undone: the item is already kept open.';
    if (row.state !== 'acted' || (row.verdict !== 'park' && row.verdict !== 'next_batch'))
      return 'Not undone: the verdict was not a park or next batch Ada acted on.';
    const open = await one(tx, `SELECT 1 FROM backlog_items WHERE id=$1 AND status='open'`, [itemId]);
    if (!open) return 'Not undone: the item is no longer open.';
    const later = await one(
      tx,
      `SELECT 1 FROM backlog_triage_verdicts WHERE item_id=$1 AND run_key <> $2 AND created_at > $3 LIMIT 1`,
      [itemId, runKey, row.created_at],
    );
    if (later) return 'Not undone: a later triage run gave the item a new verdict.';
    await ctx.store.append([ownerEvent(row, 'owner_kept', user.id)], { tx });
    return 'Kept open: Ada will not park it again unless it changes.';
  });
}

/** After the answer commits: the suggested verdicts are applied as the owner, one transaction per item. */
export async function applyOwnersAnswer(
  ctx: Ctx,
  user: AuthSession['user'],
  answered: { items: Array<{ itemId: string; verdict: TriageVerdict; reason: string }>; runKey: string },
): Promise<string[]> {
  const problems: string[] = [];
  const { withAppendTx } = await import('../db/tx.ts');
  for (const it of answered.items) {
    try {
      const row = await one(
        ctx.pool,
        `SELECT * FROM backlog_triage_verdicts WHERE item_id=$1 AND run_key=$2`,
        [it.itemId, answered.runKey],
      );
      const b = await one(ctx.pool, `SELECT * FROM backlog_items WHERE id=$1`, [it.itemId]);
      if (!row || !b || b.status !== 'open' || row.state !== 'with_owner') continue;
      if (new Date(b.updated_at) > new Date(row.updated_at)) continue; // edited after the verdict
      if (it.verdict === 'drop')
        await withAppendTx(ctx.pool, async (tx) => {
          const locked = await one(tx, `SELECT * FROM backlog_items WHERE id=$1 FOR UPDATE`, [it.itemId]);
          if (locked) await dropBacklogItemIn(ctx, tx, locked, { kind: 'user', user }, it.reason);
        });
      else if (it.verdict === 'release_now') await sendBacklogItem(ctx, user, it.itemId);
      await ctx.store.append([ownerEvent(row, 'owner_decided', user.id)]);
    } catch (err) {
      problems.push(`${it.itemId}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return problems;
}

// ------------------------------------------------------------------------------------------------ the report

/** The verdicts of the period, newest run first. The state is as of now. */
export async function triageEntriesOfPeriod(
  db: Queryable,
  orgId: string,
  since: Date,
  runKeys?: string[],
): Promise<TriageReportEntry[]> {
  const list = await rows(
    db,
    `SELECT v.*, b.title, b.priority FROM backlog_triage_verdicts v JOIN backlog_items b ON b.id = v.item_id
      WHERE v.org_id=$1 AND ($3::text[] IS NULL OR v.run_key = ANY($3)) AND v.updated_at > $2
      ORDER BY v.created_at, v.item_id LIMIT 300`,
    [orgId, since, runKeys ?? null],
  );
  return list.map((v) => ({
    runKey: v.run_key,
    ...(v.release_label ? { releaseLabel: v.release_label } : {}),
    itemId: v.item_id,
    title: v.title,
    verdict: v.verdict,
    state: v.state,
    reason: v.reason,
    ...(v.why ? { why: v.why } : {}),
    ...(v.card_ref ? { cardRef: v.card_ref } : {}),
    priority: v.priority,
  }));
}
