import { randomUUID } from 'node:crypto';
import {
  DESK_SUBKIND,
  HOUSEKEEPING_CAPABILITY,
  type HousekeepingResult,
  HousekeepingResultSchema,
  type HousekeepingSkip,
  type HygieneRepoSpec,
  type HygieneSpec,
  streamId,
} from '@aom/shared';
import type { Ctx } from '../context.ts';
import { one, type Queryable, rows } from '../db/sql.ts';
import { type Tx, withAppendTx } from '../db/tx.ts';
import { HttpError } from '../errors.ts';
import type { AppendInput } from '../eventstore/types.ts';
import { enqueueRunnerCommand } from '../runner-gateway/commands-queue.ts';
import { devopsPostAs } from './commit-as.ts';
import { cardMessage, orgScope, projectScope, SYSTEM_ACTOR } from './common.ts';
import { anyItemForSubject } from './desk-coalesce.ts';
import { createDevOpsRequestIn } from './devops.ts';
import { hygieneReportEvents, hygieneSpecFor } from './hygiene.ts';

/**
 * Routine repository housekeeping (GWP-599): the runner syncs the working branches and removes finished cards' branches
 * and worktrees itself, with no DevOps agent shift. The server sends `housekeeping.run` on the workstation's hygiene
 * cadence and after a card is finalized, and turns the answer into the audit record (`HousekeepingRan`) and a DevOps
 * request (or a Desk item) for each thing that was left alone and needs a person.
 */

/** Runs in these states are still on their way to the runner or being worked: no second one is queued. */
const IN_FLIGHT = `('pending','sent')`;
const CAPABLE = `EXISTS (SELECT 1 FROM workstation_capabilities c WHERE c.workstation_id = w.id AND $CAP = ANY(c.capabilities))`;
/** A housekeeping DevOps request for the same thing that is open, or closed this recently, is not filed again. */
const QUIET_HOURS = 24;
/** Consecutive failed runs on a workstation before one Desk alert. */
const FAILING_RUNS = 3;

const capableSql = (param: string) => CAPABLE.replace('$CAP', param);

/** Does the workstation's runner take `housekeeping.run`? */
export async function housekeepingCapable(db: Queryable, workstationId: string): Promise<boolean> {
  const r = await one(db, `SELECT 1 AS x FROM workstations w WHERE w.id=$1 AND ${capableSql('$2')}`, [
    workstationId,
    HOUSEKEEPING_CAPABILITY,
  ]);
  return !!r;
}

async function inFlight(db: Queryable, workstationId: string, trigger?: string): Promise<boolean> {
  const r = await one(
    db,
    `SELECT 1 AS x FROM runner_commands
      WHERE workstation_id=$1 AND type='housekeeping.run' AND status IN ${IN_FLIGHT}
        AND ($2::text IS NULL OR payload->>'trigger' = $2) LIMIT 1`,
    [workstationId, trigger ?? null],
  );
  return !!r;
}

/**
 * Queues one `housekeeping.run` for a workstation. The spec is the hygiene spec (unchanged), narrowed to one repository
 * for a run after a card was finalized. Null: nothing to do (no repository, or a run of that kind is already queued).
 */
export async function enqueueHousekeeping(
  db: Queryable,
  workstationId: string,
  input: { trigger: 'schedule' | 'card_finalized' | 'manual'; cardId?: string; repoIds?: string[] },
): Promise<string | null> {
  // A run after a finalize is cheap and scoped: only another run for the same card is a duplicate.
  if (input.trigger === 'card_finalized') {
    const same = await one(
      db,
      `SELECT 1 AS x FROM runner_commands
        WHERE workstation_id=$1 AND type='housekeeping.run' AND status IN ${IN_FLIGHT} AND payload->>'cardId' = $2`,
      [workstationId, input.cardId ?? ''],
    );
    if (same) return null;
  } else if (await inFlight(db, workstationId)) return null;
  const full = await hygieneSpecFor(db, workstationId, input.trigger);
  const repos = input.repoIds ? full.repos.filter((r) => input.repoIds?.includes(r.repoId)) : full.repos;
  if (!repos.length) return null;
  const spec: HygieneSpec = {
    trigger: input.trigger,
    repos,
    ...(input.cardId ? { focusCardId: input.cardId } : {}),
  };
  const post = await devopsPostAs(db, workstationId);
  const runId = randomUUID();
  await enqueueRunnerCommand(db, workstationId, 'housekeeping.run', {
    runId,
    trigger: input.trigger,
    ...(input.cardId ? { cardId: input.cardId } : {}),
    spec,
    // A refused identity leaves origin of app repositories alone (the runner fails closed, as hygiene does today).
    postAs: 'plan' in post ? post.plan : null,
  });
  return runId;
}

/**
 * The scheduled job: every active workstation whose runner takes `housekeeping.run`, with at least one project
 * repository, whose last routine run (or pairing) is more than its hygiene cadence ago gets one run. No DevOps engineer
 * is needed. Returns the workstations it queued a run for.
 */
export async function fireDueHousekeeping(ctx: Ctx): Promise<string[]> {
  const now = ctx.clock.now();
  const due = await rows<{ id: string }>(
    ctx.pool,
    `SELECT w.id FROM workstations w
      WHERE w.status = 'active' AND w.hygiene_interval_hours > 0 AND ${capableSql('$2')}
        AND EXISTS (SELECT 1 FROM workstation_repos wr WHERE wr.workstation_id = w.id)
        AND COALESCE(w.housekeeping_last_at, w.paired_at) + make_interval(hours => w.hygiene_interval_hours) <= $1
      ORDER BY w.id`,
    [now, HOUSEKEEPING_CAPABILITY],
  );
  const queued: string[] = [];
  for (const w of due) {
    try {
      const runId = await withAppendTx(ctx.pool, (tx) =>
        enqueueHousekeeping(tx, w.id, { trigger: 'schedule' }),
      );
      if (runId) queued.push(w.id);
    } catch (err) {
      ctx.log.warn({ err, workstationId: w.id }, 'scheduled housekeeping failed to queue');
    }
  }
  for (const id of queued) await ctx.services.gateway.deliverPending(id);
  return queued;
}

/**
 * After a card is done or cancelled (post-commit, so the spec sees the new status): a routine run on every capable
 * workstation that holds the card's repository, scoped to that repository. Queued after the card's `worktree.remove`,
 * so that one runs first. Never throws: housekeeping must not fail a finalize.
 */
export async function enqueueHousekeepingAfterFinalize(ctx: Ctx, cardId: string): Promise<string[]> {
  try {
    const card = await one<{ project_id: string; repo_id: string | null; status: string }>(
      ctx.pool,
      'SELECT project_id, repo_id, status FROM cards WHERE id=$1',
      [cardId],
    );
    if (!card || !['done', 'cancelled'].includes(card.status)) return [];
    const holders = await rows<{ workstation_id: string; repo_id: string }>(
      ctx.pool,
      `SELECT DISTINCT wr.workstation_id, r.id AS repo_id
         FROM workstation_repos wr
         JOIN project_repos r ON r.id = wr.project_repo_id AND r.removed_at IS NULL
         JOIN workstations w ON w.id = wr.workstation_id AND w.status = 'active'
        WHERE r.project_id = $1 AND ($2::uuid IS NULL OR r.id = $2) AND ${capableSql('$3')}
        ORDER BY wr.workstation_id`,
      [card.project_id, card.repo_id, HOUSEKEEPING_CAPABILITY],
    );
    const byWs = new Map<string, string[]>();
    for (const h of holders) byWs.set(h.workstation_id, [...(byWs.get(h.workstation_id) ?? []), h.repo_id]);
    const queued: string[] = [];
    for (const [ws, repoIds] of byWs) {
      const runId = await withAppendTx(ctx.pool, (tx) =>
        enqueueHousekeeping(tx, ws, { trigger: 'card_finalized', cardId, repoIds }),
      );
      if (runId) queued.push(ws);
    }
    for (const id of queued) await ctx.services.gateway.deliverPending(id);
    return queued;
  } catch (err) {
    ctx.log.warn({ err, cardId }, 'housekeeping after finalize failed to queue');
    return [];
  }
}

// ------------------------------------------------------------------------------------------------ the result

interface RepoOf {
  spec: HygieneRepoSpec;
  orgId: string;
}

const SKIP_TEXT: Record<string, string> = {
  held_by_shift: 'a shift is working in it',
  card_not_finished: 'its card is not finished',
  uncommitted: 'it has uncommitted changes',
  status_unreadable: 'git could not read its status',
  unpushed: 'it has commits that are not on origin',
  origin_unreadable: 'origin could not be read',
  protected: 'it is on a protected branch',
  outside_roots: 'it is outside the folders of the Guildwise app',
  sync_conflict: 'the working branch conflicts with its remote',
  sync_diverged: 'the working branch and its remote have diverged',
  pr_open: 'its pull request is still open',
  pr_declined_unmerged: 'its pull request was declined and the work is not merged',
  not_runner_branch: 'the branch was not made by the Guildwise app',
  deferred_shift_running: 'a shift is working in the clone',
  error: 'git failed',
};

/** The text of a DevOps request (or Desk item) for one thing housekeeping left alone: card, branch, path and reason. */
export function housekeepingSkipText(
  s: HousekeepingSkip,
  repoName: string,
): { title: string; summary: string } {
  const what =
    s.kind === 'worktree'
      ? `${s.ref ? `Card ${s.ref}'s worktree` : 'A worktree'}${s.path ? ` at ${s.path}` : ''}${s.branch ? ` (branch ${s.branch})` : ''}`
      : `${s.ref ? `Card ${s.ref}'s branch` : 'The branch'} ${s.branch ?? ''}`.trim();
  const why = SKIP_TEXT[s.rule] ?? s.rule;
  const title = `${repoName}: ${what} was not removed: ${why}`.slice(0, 300);
  const summary = [
    `${what} in ${repoName} was not removed by routine repository housekeeping: ${why}.`,
    s.detail ? `Details: ${s.detail}` : '',
    'Nothing was deleted.',
    s.rule === 'unpushed'
      ? 'Push or save the work, or tell the owner it can go; the next routine run removes the worktree once it is clean and pushed.'
      : s.rule === 'uncommitted'
        ? 'Commit and push the changes, or tell the owner they can go; the next routine run removes the worktree once it is clean and pushed.'
        : 'Look at it and fix what keeps it; the next routine run tries again.',
  ]
    .filter(Boolean)
    .join('\n');
  return { title, summary };
}

const subjectOf = (repoId: string, s: HousekeepingSkip) =>
  `housekeeping:${repoId}:${s.rule}:${s.path ?? s.branch ?? ''}`.slice(0, 500);

/**
 * One DevOps request (origin `housekeeping`) for a skip that needs a person, unless the same one is open or was closed
 * in the last day. No DevOps engineer for that organization on this workstation: a pinned Desk item instead.
 */
async function skipRequestEvents(
  ctx: Ctx,
  tx: Tx,
  workstationId: string,
  repo: RepoOf,
  s: HousekeepingSkip,
): Promise<AppendInput[]> {
  const where = s.path ?? s.branch ?? '';
  const seen = await one(
    tx,
    `SELECT 1 AS x FROM devops_requests
      WHERE workstation_id=$1 AND origin='housekeeping' AND context->>'repoId' = $2 AND context->>'rule' = $3
        AND COALESCE(context->>'path', context->>'branch', '') = $4
        AND (status IN ('queued','running','needs_approval')
             OR updated_at > now() - make_interval(hours => ${QUIET_HOURS}))
      LIMIT 1`,
    [workstationId, repo.spec.repoId, s.rule, where],
  );
  if (seen) return [];
  const card = s.cardId
    ? await one(tx, 'SELECT id, project_id FROM cards WHERE id=$1 AND project_id=$2', [
        s.cardId,
        repo.spec.projectId,
      ])
    : undefined;
  const text = housekeepingSkipText(s, repo.spec.name);
  try {
    await createDevOpsRequestIn(ctx, tx, {
      workstationId,
      orgId: repo.orgId,
      strictOrg: true,
      ...(card ? { cardId: card.id as string } : {}),
      origin: 'housekeeping',
      context: {
        repoId: repo.spec.repoId,
        projectId: repo.spec.projectId,
        localPath: repo.spec.localPath,
        rule: s.rule,
        ...(s.branch ? { branch: s.branch } : {}),
        ...(s.path ? { path: s.path } : {}),
        ...(card ? { cardId: card.id as string } : {}),
      },
      requestedBy: { kind: 'system', id: null, name: 'Repository housekeeping' },
      summary: text.summary,
    });
    return [];
  } catch (err) {
    if (!(err instanceof HttpError) || err.code !== 'no_devops_agent') throw err;
  }
  const subjectKey = subjectOf(repo.spec.repoId, s);
  if (await anyItemForSubject(tx, repo.orgId, subjectKey)) return [];
  const deskItemId = randomUUID();
  return [
    {
      streamId: streamId.desk(deskItemId),
      event: {
        type: 'DeskItemCreated',
        payload: {
          deskItemId,
          kind: 'alert',
          subkind: DESK_SUBKIND.housekeepingSkipped,
          title: text.title,
          body: `${text.summary}\n\nThere is no DevOps engineer for this organization on that computer, so nobody was asked.`,
          options: [],
          blocking: false,
          pinned: true,
          projectId: repo.spec.projectId,
          affectedCardIds: card ? [card.id as string] : [],
          askedBy: { kind: 'system' },
          subjectKey,
        },
      },
      actor: SYSTEM_ACTOR,
      scope: projectScope(repo.orgId, repo.spec.projectId),
    },
  ];
}

/** The repositories of a run, each with its organization (a run on a shared workstation spans tenants). */
async function reposOf(db: Queryable, spec: HygieneSpec): Promise<RepoOf[]> {
  const out: RepoOf[] = [];
  for (const r of spec.repos) {
    const p = await one<{ org_id: string }>(db, 'SELECT org_id FROM projects WHERE id=$1', [r.projectId]);
    if (p) out.push({ spec: r, orgId: p.org_id });
  }
  return out;
}

/** The organizations a workstation's runs belong to when the run reports no repository (an error): its owner's. */
async function ownerOrg(db: Queryable, workstationId: string): Promise<string | null> {
  const r = await one<{ org_id: string }>(
    db,
    `SELECT m.org_id FROM workstations w JOIN org_members m ON m.user_id = w.user_id AND m.status='active'
      WHERE w.id=$1 ORDER BY m.joined_at LIMIT 1`,
    [workstationId],
  );
  return r?.org_id ?? null;
}

/**
 * `command.result` of `housekeeping.run`: the audit record per organization, the hygiene side effects (findings, the
 * working-branch question, the conflict request, the branch-cleanup notice) and a DevOps request for every skip that
 * needs a person. `payload` is the command's payload (the spec the server sent: only its repositories count).
 */
export async function applyHousekeepingResult(
  ctx: Ctx,
  workstationId: string,
  payload: { runId?: string; trigger?: string; cardId?: string; spec?: HygieneSpec },
  ok: boolean,
  result: unknown,
  error?: unknown,
): Promise<void> {
  const parsed = ok ? HousekeepingResultSchema.safeParse(result) : undefined;
  const spec: HygieneSpec = payload.spec ?? { trigger: 'schedule', repos: [] };
  const runId = payload.runId ?? randomUUID();
  const trigger = (payload.trigger ?? 'schedule') as HousekeepingResult['trigger'];
  const now = ctx.clock.now().toISOString();
  // A run that failed (or a result nobody can read) is still recorded: the audit says why, and the cadence moves on.
  const recordFailed = (why: string) =>
    withAppendTx(ctx.pool, async (tx) => {
      const repos = await reposOf(tx, spec);
      const orgs = new Set(repos.map((r) => r.orgId));
      if (!orgs.size) {
        const o = await ownerOrg(tx, workstationId);
        if (o) orgs.add(o);
      }
      const events: AppendInput[] = [...orgs].map((orgId) =>
        ranEvent(workstationId, orgId, {
          runId,
          trigger,
          cardId: payload.cardId,
          startedAt: now,
          finishedAt: now,
          repos: [],
          error: why.slice(0, 400),
        }),
      );
      events.push(...(await failingEvents(tx, workstationId, [...orgs][0] ?? null)));
      if (events.length) await ctx.store.append(events, { tx });
    });
  if (!parsed?.success) {
    await recordFailed(
      String(error ?? (parsed ? 'the Guildwise app sent an unreadable result' : 'the run failed')),
    );
    ctx.services.dispatcher.trigger();
    return;
  }
  try {
    await applyRun(ctx, workstationId, payload, spec, runId, trigger, parsed.data);
  } catch (err) {
    // Nothing of the run was stored (the transaction rolled back). Record it as failed, so the audit shows it and the
    // next scheduled run waits for the cadence instead of being queued again on every tick.
    ctx.log.warn({ err, workstationId, runId }, 'housekeeping result could not be applied');
    await recordFailed(
      `the server could not apply the result: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  ctx.services.dispatcher.trigger();
}

async function applyRun(
  ctx: Ctx,
  workstationId: string,
  payload: { cardId?: string },
  spec: HygieneSpec,
  runId: string,
  trigger: HousekeepingResult['trigger'],
  data: HousekeepingResult,
): Promise<void> {
  await withAppendTx(ctx.pool, async (tx) => {
    const repos = await reposOf(tx, spec);
    const events: AppendInput[] = [];
    const res = await withSweepCards(tx, data, repos);
    // The sweep's worktrees of one repository: named by the runner (repository or clone), else inside the clone.
    const sweepOf = (spec1: HygieneRepoSpec | undefined) => {
      const mine = (w: {
        path?: string | undefined;
        repoId?: string | undefined;
        repoPath?: string | undefined;
      }) =>
        !!spec1 &&
        sweepRepoOf(
          w,
          repos.map((x) => x.spec),
        ) === spec1.repoId;
      return {
        removed: (res.sweep?.removedWorktrees ?? []).filter(mine),
        refused: (res.sweep?.refused ?? []).filter(mine),
      };
    };
    const byOrg = new Map<string, RepoOf[]>();
    for (const r of repos) byOrg.set(r.orgId, [...(byOrg.get(r.orgId) ?? []), r]);
    for (const [orgId, list] of byOrg) {
      const ids = new Set(list.map((r) => r.spec.repoId));
      const repoResults = res.report.repos.filter((r) => ids.has(r.repoId));
      // 1. The audit record of this organization's repositories.
      events.push(
        ranEvent(workstationId, orgId, {
          runId,
          trigger,
          cardId: payload.cardId,
          startedAt: res.startedAt,
          finishedAt: res.finishedAt,
          ...(res.error ? { error: res.error } : {}),
          repos: repoResults.map((r) => {
            const spec1 = list.find((x) => x.spec.repoId === r.repoId)?.spec;
            const sw = sweepOf(spec1);
            return {
              repoId: r.repoId,
              synced: r.actions.slice(0, 100).map((a) => a.slice(0, 400)),
              removed: [
                ...r.cleaned.map((c) => ({
                  kind: 'branch' as const,
                  branch: c.branch.slice(0, 300),
                  reason: c.reason.slice(0, 400),
                })),
                ...sw.removed.map((w) => ({
                  kind: 'worktree' as const,
                  path: w.path.slice(0, 1000),
                  ...(w.branch ? { branch: w.branch.slice(0, 300) } : {}),
                  reason: 'finished card',
                })),
              ].slice(0, 200),
              skipped: [...(r.skipped ?? []), ...sw.refused].slice(0, 200),
            };
          }),
        }),
      );
      // 2. The hygiene side effects, with no request and no agent (the system reports).
      events.push(
        ...(await hygieneReportEvents(
          ctx,
          tx,
          {
            id: null,
            workstation_id: workstationId,
            org_id: orgId,
            origin: 'housekeeping',
            hygiene: { ...spec, repos: list.map((x) => x.spec) },
          },
          null,
          { ...res.report, repos: repoResults },
        )),
      );
      // 3. A DevOps request (or a Desk item) for each skip that needs a person; a sync conflict went through step 2.
      for (const r of repoResults) {
        const repo = list.find((x) => x.spec.repoId === r.repoId) as RepoOf;
        const skips = [...(r.skipped ?? []), ...sweepOf(repo.spec).refused];
        for (const s of skips) {
          if (!s.needsPerson || s.rule === 'sync_conflict') continue;
          events.push(...(await skipRequestEvents(ctx, tx, workstationId, repo, s)));
        }
      }
      // 4. A line on the finalized card's thread.
      if (payload.cardId) {
        const card = await one(tx, 'SELECT * FROM cards WHERE id=$1', [payload.cardId]);
        const mine = card && list.some((x) => x.spec.projectId === card.project_id);
        if (card && mine) {
          const removed = repoResults.flatMap((r) => r.cleaned.filter((c) => c.cardId === card.id));
          const kept = repoResults.flatMap((r) => (r.skipped ?? []).filter((s) => s.cardId === card.id));
          const parts = [
            removed.length
              ? `removed ${removed.map((c) => `branch ${c.branch}${c.worktree ? ' and its worktree' : ''}`).join(', ')}`
              : '',
            kept.length
              ? `kept ${kept.map((s) => `${s.kind === 'worktree' ? 'the worktree' : `branch ${s.branch ?? ''}`}: ${SKIP_TEXT[s.rule] ?? s.rule}${s.needsPerson ? ' (DevOps asked)' : ''}`).join('; ')}`
              : '',
          ].filter(Boolean);
          if (parts.length)
            events.push(
              cardMessage(
                card,
                { kind: 'system' },
                'system',
                `Housekeeping after finalize: ${parts.join('; ')}.`,
              ),
            );
        }
      }
    }
    if (!byOrg.size) {
      const o = await ownerOrg(tx, workstationId);
      if (o)
        events.push(
          ranEvent(workstationId, o, {
            runId,
            trigger,
            cardId: payload.cardId,
            startedAt: res.startedAt,
            finishedAt: res.finishedAt,
            repos: [],
            ...(res.error ? { error: res.error } : {}),
          }),
        );
    }
    if (res.error) events.push(...(await failingEvents(tx, workstationId, [...byOrg.keys()][0] ?? null)));
    if (events.length) await ctx.store.append(events, { tx });
  });
}

const trimSlash = (p: string) => (p.length > 1 ? p.replace(/[\\/]+$/, '') : p);

/**
 * The repository a swept worktree belongs to. Card worktrees live in the runner's worktree folder, never inside their
 * clone: the runner names the repository (or the clone) of each; a path inside a clone is the fallback.
 */
export function sweepRepoOf(
  w: { path?: string | undefined; repoId?: string | undefined; repoPath?: string | undefined },
  repos: ReadonlyArray<Pick<HygieneRepoSpec, 'repoId' | 'localPath'>>,
): string | null {
  if (w.repoId) return repos.some((r) => r.repoId === w.repoId) ? w.repoId : null;
  if (w.repoPath) {
    const clone = trimSlash(w.repoPath);
    return repos.find((r) => trimSlash(r.localPath) === clone)?.repoId ?? null;
  }
  if (!w.path) return null;
  const p = w.path;
  return repos.find((r) => p.startsWith(`${trimSlash(r.localPath)}/`))?.repoId ?? null;
}

/**
 * Names the card of each swept worktree the runner reported without one: the card of that project whose worktree it
 * is (`cards.worktree_path`), so the DevOps request and the audit say which card.
 */
async function withSweepCards(
  db: Queryable,
  res: HousekeepingResult,
  repos: RepoOf[],
): Promise<HousekeepingResult> {
  const refused = res.sweep?.refused;
  if (!res.sweep || !refused?.length) return res;
  const specs = repos.map((x) => x.spec);
  const named: HousekeepingSkip[] = [];
  for (const s of refused) {
    const repoId = sweepRepoOf(s, specs);
    const spec1 = specs.find((r) => r.repoId === repoId);
    if (s.cardId || !s.path || !spec1) {
      named.push(s);
      continue;
    }
    const card = await one<{ id: string; ref: string; branch_name: string | null }>(
      db,
      `SELECT id, ref, branch_name FROM cards WHERE project_id=$1 AND worktree_path=$2
        ORDER BY updated_at DESC LIMIT 1`,
      [spec1.projectId, s.path],
    );
    named.push(
      card
        ? {
            ...s,
            cardId: card.id,
            ref: String(card.ref).slice(0, 40),
            ...(s.branch || !card.branch_name ? {} : { branch: String(card.branch_name).slice(0, 300) }),
          }
        : s,
    );
  }
  return { ...res, sweep: { ...res.sweep, refused: named } };
}

function ranEvent(
  workstationId: string,
  orgId: string,
  p: {
    runId: string;
    trigger: HousekeepingResult['trigger'];
    cardId?: string | undefined;
    startedAt: string;
    finishedAt: string;
    repos: Array<{
      repoId: string;
      synced: string[];
      removed: Array<{ kind: 'branch' | 'worktree'; branch?: string; path?: string; reason: string }>;
      skipped: HousekeepingSkip[];
    }>;
    error?: string;
  },
): AppendInput {
  return {
    streamId: streamId.workstation(workstationId),
    event: {
      type: 'HousekeepingRan',
      payload: {
        runId: p.runId,
        workstationId,
        orgId,
        trigger: p.trigger,
        ...(p.cardId ? { cardId: p.cardId } : {}),
        startedAt: p.startedAt,
        finishedAt: p.finishedAt,
        repos: p.repos.slice(0, 60),
        ...(p.error ? { error: p.error } : {}),
      },
    },
    actor: { kind: 'runner', id: workstationId },
    scope: orgScope(orgId),
  };
}

/** Three failed runs in a row (this one included) on a workstation: one pinned Desk alert. */
async function failingEvents(tx: Tx, workstationId: string, orgId: string | null): Promise<AppendInput[]> {
  if (!orgId) return [];
  const last = await rows<{ error: string | null }>(
    tx,
    `SELECT error FROM housekeeping_runs WHERE workstation_id=$1 AND org_id=$2 ORDER BY finished_at DESC LIMIT ${FAILING_RUNS - 1}`,
    [workstationId, orgId],
  );
  if (last.length < FAILING_RUNS - 1 || last.some((r) => !r.error)) return [];
  const subjectKey = `housekeeping_failing:${workstationId}`;
  const open = await one(
    tx,
    `SELECT 1 AS x FROM desk_items WHERE org_id=$1 AND subject_key=$2 AND status='open'`,
    [orgId, subjectKey],
  );
  if (open) return [];
  const deskItemId = randomUUID();
  return [
    {
      streamId: streamId.desk(deskItemId),
      event: {
        type: 'DeskItemCreated',
        payload: {
          deskItemId,
          kind: 'alert',
          subkind: DESK_SUBKIND.housekeepingFailing,
          title: 'Routine repository housekeeping keeps failing on a computer',
          body: `The last ${FAILING_RUNS} routine housekeeping runs on this computer failed: ${last[0]?.error ?? ''}. Branches are not synced and finished cards' worktrees are not removed until it works again.`,
          options: [],
          blocking: false,
          pinned: true,
          affectedCardIds: [],
          askedBy: { kind: 'system' },
          subjectKey,
        },
      },
      actor: SYSTEM_ACTOR,
      scope: orgScope(orgId),
    },
  ];
}
