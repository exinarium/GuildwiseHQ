import { randomUUID } from 'node:crypto';
import {
  type CiFailureFacts,
  type CiFailureRepo,
  type CiFixCardsResponse,
  type CiFixSplit,
  type CiHoldRepo,
  type CiJobResult,
  canRunCiManually,
  ciFailureComment,
  ciFilePath,
  ciFixCardDraft,
  type EnvCiManualDto,
  type RunCiNowResponse,
  streamId,
} from '@aom/shared';
import { orgRoleOf } from '../auth/org-context.ts';
import type { AuthSession } from '../auth/sessions.ts';
import { loadVisibleProject } from '../authz/scope.ts';
import { type CardActing, createCardIn, resolveCardWorkflow } from '../commands/cards.ts';
import { cardMessage, projectScope, SYSTEM_ACTOR, userActor } from '../commands/common.ts';
import type { Ctx } from '../context.ts';
import { iso, one, type Queryable, type Row, rows } from '../db/sql.ts';
import { type Tx, withAppendTx, withTx } from '../db/tx.ts';
import { conflict, forbidden } from '../errors.ts';
import { ciResultLink, envLabelOf, requestEnvCi } from './ci-gate.ts';
import { liveFixCards } from './ci-streak.ts';

/**
 * Manual CI: "Run CI now" for an environment (the same commit resolution, runner request and settle path as the
 * automatic gate, with fresh runs) and one card to fix a failing streak (never two). Owner or manager only.
 */

/** The project, when the user may run CI by hand or create the fix card (404 for non-members, 403 for other roles). */
async function ciActorOrThrow(db: Queryable, user: AuthSession['user'], projectId: string): Promise<Row> {
  const p = await loadVisibleProject(db, user.id, projectId);
  const orgRole = await orgRoleOf(db, user.id, p.org_id);
  if (!canRunCiManually(p.my_role, orgRole))
    throw forbidden('only the project owner or a manager runs CI by hand or creates the fix card');
  if (p.status !== 'active') throw conflict('project_archived', 'this project is archived');
  return p;
}

/** Whether the viewer sees the manual CI actions of a project. */
export async function viewerCanRunCi(db: Queryable, userId: string, project: Row): Promise<boolean> {
  if (!project.my_role) return false;
  return canRunCiManually(project.my_role, await orgRoleOf(db, userId, project.org_id));
}

const short = (sha: string) => String(sha).slice(0, 7);
const manualLock = (projectId: string, env: string) => `ci_manual:${projectId}:${env}`;

async function checkTargetsResponse(db: Queryable, row: Row): Promise<RunCiNowResponse['targets']> {
  const targets = (Array.isArray(row.targets) ? row.targets : []) as Array<{
    repoId: string;
    commit: string;
  }>;
  const out: RunCiNowResponse['targets'] = [];
  for (const t of targets) {
    const r = await one(db, 'SELECT name FROM project_repos WHERE id=$1', [t.repoId]);
    out.push({
      repoName: String(r?.name ?? t.repoId),
      commit: t.commit,
      shortSha: short(t.commit),
      state: 'joined',
      reason: null,
    });
  }
  return out;
}

/** `POST .../environments/:env/ci/run`: fresh CI runs for every covered repository of the next deploy. */
export async function runEnvCiNow(
  ctx: Ctx,
  user: AuthSession['user'],
  projectId: string,
  env: string,
): Promise<RunCiNowResponse> {
  const project = await ciActorOrThrow(ctx.pool, user, projectId);
  return startEnvCiCheck(ctx, project, env, user.id);
}

/**
 * The body of "Run CI now" for an environment, once the caller is known to be allowed: fresh runs (`force`) for every
 * covered repository of the next deploy, recorded as a manual check by `byUserId` (the maintenance permission's CI
 * re-run uses it too, with the computer owner).
 */
export async function startEnvCiCheck(
  ctx: Ctx,
  project: Row,
  env: string,
  byUserId: string,
): Promise<RunCiNowResponse> {
  const projectId = String(project.id);
  // a per-environment lock (not the append lock: the runner request appends on its own)
  const res = await withTx(ctx.pool, async (tx): Promise<RunCiNowResponse> => {
    await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [manualLock(projectId, env)]);
    let open = await one(
      tx,
      'SELECT * FROM ci_manual_checks WHERE project_id=$1 AND env=$2 AND settled_at IS NULL',
      [projectId, env],
    );
    if (open) {
      // an open check whose runs all finished (a missed settle): settle it now and start a fresh one. Own connection;
      // a no-op while one of its runs is still running.
      await settleOne(ctx, projectId, open.check_id).catch((err) =>
        ctx.log.warn({ err, projectId }, 'settling a manual CI check failed'),
      );
      open = await one(tx, 'SELECT * FROM ci_manual_checks WHERE check_id=$1 AND settled_at IS NULL', [
        open.check_id,
      ]);
    }
    if (open)
      return {
        checkId: open.check_id,
        alreadyRunning: true,
        commit: open.commit,
        heldDeploy: false,
        targets: await checkTargetsResponse(tx, open),
        notChecked: [],
      };
    const r = await requestEnvCi(ctx, { projectId, env, trigger: 'manual', force: true, by: byUserId });
    const checkId = randomUUID();
    const got: Array<{ repoId: string; commit: string; ciRunId: string }> = [];
    const targets: RunCiNowResponse['targets'] = r.targets.map((t) => {
      const a = t.answer;
      if (a.kind === 'started' || a.kind === 'in_flight' || a.kind === 'reused') {
        got.push({ repoId: t.repoId, commit: t.commit, ciRunId: a.run.id });
        return {
          repoName: t.repoName,
          commit: t.commit,
          shortSha: short(t.commit),
          state: a.kind === 'started' ? 'started' : 'joined',
          reason: null,
        };
      }
      return {
        repoName: t.repoName,
        commit: t.commit,
        shortSha: short(t.commit),
        state: 'refused',
        reason: 'message' in a ? a.message : null,
      };
    });
    const scope = projectScope(project.org_id, projectId);
    const events = [
      {
        streamId: streamId.project(projectId),
        event: {
          type: 'CiManualCheckRequested' as const,
          payload: {
            checkId,
            orgId: project.org_id,
            projectId,
            env,
            commit: r.commit,
            targets: got,
            by: byUserId,
          },
        },
        actor: userActor(byUserId),
        scope,
      },
    ];
    await ctx.store.append(
      got.length
        ? events
        : [
            ...events,
            {
              streamId: streamId.project(projectId),
              event: {
                type: 'CiManualCheckSettled' as const,
                payload: { checkId, orgId: project.org_id, projectId, verdict: 'error' as const },
              },
              actor: SYSTEM_ACTOR,
              scope,
            },
          ],
    );
    return {
      checkId,
      alreadyRunning: false,
      commit: r.commit,
      heldDeploy: r.heldDeploy,
      targets,
      notChecked: r.facts.repos.filter((x) => !x.covered).map((x) => x.repoName),
    };
  });
  // A run can finish before the check is recorded (the runner answers an unusable sandbox at once, or a joined run
  // ends meanwhile): its settle found no check, so settle here once the check exists. No-op while a run is running.
  // The check is recorded either way: a failed settle here is repaired by the next press or the minute sweep.
  if (!res.alreadyRunning)
    await settleOne(ctx, projectId, res.checkId).catch((err) =>
      ctx.log.warn({ err, projectId }, 'settling a manual CI check failed'),
    );
  return res;
}

// ------------------------------------------------------------------------------------------------ failure facts

/** A repository of a fix card or comment, from one finished CI run (null: the run is not failing). */
function failureRepo(
  projectKey: string,
  t: { repoId: string; repoName: string; commit: string; run: Row | undefined; reason?: string | null },
): CiFailureRepo | null {
  const failing = t.run ? t.run.status === 'failed' || t.run.status === 'error' : !!t.reason;
  if (!failing) return null;
  const runJobs: unknown = t.run?.jobs;
  const jobs = ((Array.isArray(runJobs) ? runJobs : []) as CiJobResult[]).map((j) => ({
    name: j.name,
    status: j.status,
    durationMs: j.durationMs ?? null,
    summary: j.summary ?? '',
    failedStep: j.failingStep ? { index: j.failingStep.index, name: j.failingStep.name } : null,
    logTail: Array.isArray(j.logTail) ? j.logTail : [],
  }));
  return {
    repoId: t.repoId,
    repoName: t.repoName,
    commit: t.commit,
    shortSha: short(t.commit),
    resultLink: ciResultLink(projectKey, t.repoName),
    error: t.run?.error ? String(t.run.error) : (t.reason ?? null),
    jobs,
  };
}

/**
 * The newest run of (repository, commit) for the current approved CI checks, whatever its status: a repository is judged
 * only by it, so an older failure behind a newer pass does not count.
 */
function newestRunOnCommit(db: Queryable, projectId: string, repoName: string, commit: string) {
  return one(
    db,
    `SELECT r.* FROM ci_runs r JOIN ci_definitions d ON d.project_id = r.project_id AND d.path = r.path
      WHERE r.project_id=$1 AND r.path=$2 AND r.commit=$3 AND r.definition_sha256 = d.approved_sha256
      ORDER BY r.requested_at DESC, r.id DESC LIMIT 1`,
    [projectId, ciFilePath(repoName), commit],
  );
}

async function factsBase(db: Queryable, project: Row, env: string, since: string | null) {
  return {
    projectKey: String(project.key),
    env,
    envLabel: (await envLabelOf(db, project.id, env)) ?? env,
    workingBranch: (project.working_branch as string | null) ?? null,
    since,
  };
}

/** The failures of the newest held deploy (the streak's), deployed repository first. Exported for tests. */
export async function holdFailureFacts(db: Queryable, project: Row, env: string, since: string | null) {
  const hold = await one(
    db,
    `SELECT ci FROM deploy_runs WHERE project_id=$1 AND env=$2 AND status='waiting_ci' AND NOT trial
      ORDER BY created_at DESC LIMIT 1`,
    [project.id, env],
  );
  const repos = ((hold?.ci as { repos?: CiHoldRepo[] } | null)?.repos ?? []) as CiHoldRepo[];
  const out: CiFailureRepo[] = [];
  for (const h of repos) {
    if (!h.repoId || h.state === 'not_checked' || h.state === 'awaiting_approval') continue;
    const r = { repoId: h.repoId, repoName: h.repoName, commit: h.commit };
    if (h.state === 'refused') {
      const f = failureRepo(project.key, { ...r, run: undefined, reason: h.reason ?? 'CI could not run' });
      if (f) out.push(f);
      continue;
    }
    const run = await newestRunOnCommit(db, project.id, r.repoName, r.commit);
    if (!run) continue;
    const f = failureRepo(project.key, { ...r, run });
    if (f) out.push(f);
  }
  return { ...(await factsBase(db, project, env, since)), repos: out } satisfies CiFailureFacts;
}

// ------------------------------------------------------------------------------------------------ the fix card

/** `POST .../environments/:env/ci/fix-card`: one card per failing streak (a second press returns the same card). */
export async function createCiFixCard(
  ctx: Ctx,
  user: AuthSession['user'],
  projectId: string,
  env: string,
  split: CiFixSplit,
): Promise<CiFixCardsResponse> {
  return withAppendTx(ctx.pool, async (tx) => {
    const project = await ciActorOrThrow(tx, user, projectId);
    return createCiFixCardIn(ctx, tx, user, project, env, split);
  });
}

/**
 * The body of the fix card, once the caller is known to be allowed (the route checks the user, the operator loop acts as the
 * CEO through `acting`). `user` is the principal whose rights are used (the organization Owner for the CEO).
 */
export async function createCiFixCardIn(
  ctx: Ctx,
  tx: Tx,
  user: AuthSession['user'],
  project: Row,
  env: string,
  split: CiFixSplit,
  acting: CardActing = {},
): Promise<CiFixCardsResponse> {
  const projectId = String(project.id);
  {
    const streak = await one(
      tx,
      `SELECT streak_id, opened_at FROM ci_streaks WHERE project_id=$1 AND env=$2 AND closed_at IS NULL FOR UPDATE`,
      [projectId, env],
    );
    if (!streak) throw conflict('ci_not_failing', `CI is not failing for ${env}: there is nothing to fix`);
    const names = new Map<string, string>(
      (await rows(tx, 'SELECT id, name FROM project_repos WHERE project_id=$1', [projectId])).map((r) => [
        r.id,
        r.name,
      ]),
    );
    const live = await liveFixCards(tx, streak.streak_id);
    if (live.length)
      return {
        created: false,
        cards: live.map((c) => ({
          id: c.id,
          ref: c.ref,
          repoName: c.repoId ? (names.get(c.repoId) ?? null) : null,
        })),
      };
    const facts = await holdFailureFacts(tx, project, env, iso(streak.opened_at));
    if (!facts.repos.length)
      throw conflict('ci_running', `CI is running again for ${env}: wait for the result`);
    const cardType = (await resolveCardWorkflow(tx, project, 'bug').catch(() => null)) ? 'bug' : 'feature';
    const plan: Array<{ only: string | undefined; repoId: string }> =
      split === 'per_repo' && facts.repos.length > 1
        ? facts.repos.map((r) => ({ only: r.repoId, repoId: r.repoId }))
        : [{ only: undefined, repoId: (facts.repos[0] as CiFailureRepo).repoId }];
    const made: Array<{ cardId: string; ref: string; repoId: string | null }> = [];
    for (const p of plan) {
      const draft = ciFixCardDraft(facts, p.only);
      const c = await createCardIn(
        ctx,
        tx,
        user,
        { projectId, title: draft.title, cardType, fields: draft.fields, repoId: p.repoId },
        { origin: 'manual', ...acting },
      );
      made.push({ cardId: c.cardId, ref: c.ref, repoId: p.only ?? null });
    }
    const comments = [];
    for (const m of made) {
      const card = await one(tx, 'SELECT id, org_id, project_id FROM cards WHERE id=$1', [m.cardId]);
      if (card)
        comments.push(
          cardMessage(
            card,
            { kind: 'system' },
            'system',
            `Created from the failing CI of ${facts.envLabel}. Later manual runs add their failures here.`,
            { ciStreakId: streak.streak_id },
          ),
        );
    }
    await ctx.store.append(
      [
        {
          streamId: streamId.project(projectId),
          event: {
            type: 'CiFixCardsCreated' as const,
            payload: {
              orgId: project.org_id,
              projectId,
              env,
              streakId: streak.streak_id,
              cards: made,
              by: user.id,
            },
          },
          actor: userActor(user.id),
          scope: projectScope(project.org_id, projectId),
        },
        ...comments,
      ],
      { tx },
    );
    return {
      created: true,
      cards: made.map((m) => ({
        id: m.cardId,
        ref: m.ref,
        repoName: m.repoId ? (names.get(m.repoId) ?? null) : null,
      })),
    };
  }
}

// ------------------------------------------------------------------------------------------------ settling

/**
 * After every finished CI run: settles the manual checks of the project whose runs have all finished, and posts the
 * latest failures on the open streak's fix cards (one comment per card). An automatic settle posts nothing.
 */
export async function settleManualChecks(ctx: Ctx, projectId: string): Promise<void> {
  const open = await rows(
    ctx.pool,
    'SELECT check_id FROM ci_manual_checks WHERE project_id=$1 AND settled_at IS NULL',
    [projectId],
  );
  for (const o of open) await settleOne(ctx, projectId, o.check_id);
}

/** Safety pass (every minute): settles manual checks whose runs all finished but that were not settled (a missed hook, a crash). */
export async function sweepManualChecks(ctx: Ctx): Promise<number> {
  const ready = await rows(
    ctx.pool,
    `SELECT c.project_id, c.check_id FROM ci_manual_checks c
      WHERE c.settled_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(c.targets) t
                          LEFT JOIN ci_runs r ON r.id = (t->>'ciRunId')::uuid
                         WHERE r.id IS NULL OR r.status = 'running')`,
  );
  let settled = 0;
  for (const c of ready) {
    try {
      await settleOne(ctx, c.project_id, c.check_id);
      settled++;
    } catch (err) {
      ctx.log.warn({ err, projectId: c.project_id }, 'settling a manual CI check failed');
    }
  }
  return settled;
}

async function settleOne(ctx: Ctx, projectId: string, checkId: string): Promise<void> {
  await withAppendTx(ctx.pool, async (tx) => {
    const check = await one(
      tx,
      'SELECT * FROM ci_manual_checks WHERE check_id=$1 AND settled_at IS NULL FOR UPDATE',
      [checkId],
    );
    if (!check) return;
    const targets = (Array.isArray(check.targets) ? check.targets : []) as Array<{
      repoId: string;
      commit: string;
      ciRunId: string;
    }>;
    const runs: Row[] = [];
    for (const t of targets) {
      const run = await one(tx, 'SELECT * FROM ci_runs WHERE id=$1', [t.ciRunId]);
      if (!run || run.status === 'running') return;
      runs.push(run);
    }
    const verdict: 'passed' | 'failed' | 'error' = runs.some((r) => r.status === 'failed')
      ? 'failed'
      : runs.some((r) => r.status !== 'passed')
        ? 'error'
        : 'passed';
    const project = await one(tx, 'SELECT id, org_id, key, working_branch FROM projects WHERE id=$1', [
      projectId,
    ]);
    if (!project) return;
    const appends: Array<Parameters<typeof ctx.store.append>[0][number]> = [
      {
        streamId: streamId.project(projectId),
        event: {
          type: 'CiManualCheckSettled' as const,
          payload: { checkId, orgId: project.org_id, projectId, verdict },
        },
        actor: SYSTEM_ACTOR,
        scope: projectScope(project.org_id, projectId),
      },
    ];
    if (verdict !== 'passed') appends.push(...(await fixCardComments(tx, project, check, targets, runs)));
    await ctx.store.append(appends, { tx });
  });
}

async function fixCardComments(
  tx: Queryable,
  project: Row,
  check: Row,
  targets: Array<{ repoId: string; commit: string }>,
  runs: Row[],
) {
  const streak = await one(
    tx,
    'SELECT streak_id, opened_at FROM ci_streaks WHERE project_id=$1 AND env=$2 AND closed_at IS NULL',
    [project.id, check.env],
  );
  if (!streak) return [];
  const cards = (await liveFixCards(tx, streak.streak_id)).filter((c) => c.status !== 'done');
  if (!cards.length) return [];
  const repos: CiFailureRepo[] = [];
  const names = new Map<string, string>();
  for (const [i, t] of targets.entries()) {
    const name = String(
      (await one(tx, 'SELECT name FROM project_repos WHERE id=$1', [t.repoId]))?.name ?? t.repoId,
    );
    names.set(t.repoId, name);
    const f = failureRepo(project.key, { repoId: t.repoId, repoName: name, commit: t.commit, run: runs[i] });
    if (f) repos.push(f);
  }
  const facts: CiFailureFacts = {
    ...(await factsBase(tx, project, check.env, iso(streak.opened_at))),
    repos,
  };
  const by = String(
    (await one(tx, 'SELECT display_name FROM users WHERE id=$1', [check.requested_by]))?.display_name ??
      'the Owner',
  );
  const at = (iso(check.requested_at) ?? '').slice(0, 16).replace('T', ' ');
  const out = [];
  for (const c of cards) {
    const card = await one(tx, 'SELECT id, org_id, project_id FROM cards WHERE id=$1', [c.id]);
    if (!card) continue;
    const body = ciFailureComment(facts, {
      only: c.repoId ?? undefined,
      repoName: c.repoId ? names.get(c.repoId) : undefined,
      by,
      at,
      otherRefs: cards.filter((o) => o.id !== c.id).map((o) => o.ref),
    });
    out.push(
      cardMessage(card, { kind: 'system' }, 'comment', body, {
        ciCheckId: check.check_id,
        ciStreakId: streak.streak_id,
      }),
    );
  }
  return out;
}

// ------------------------------------------------------------------------------------------------ read model

/** The manual CI state of the environments that require CI (one query per table for the project). */
export async function ciManualByEnv(
  db: Queryable,
  projectId: string,
  envs: string[],
  canRunCi: boolean,
): Promise<Map<string, EnvCiManualDto>> {
  const out = new Map<string, EnvCiManualDto>();
  if (!envs.length) return out;
  const checks = await rows(
    db,
    `SELECT DISTINCT ON (c.env) c.*, u.display_name FROM ci_manual_checks c LEFT JOIN users u ON u.id = c.requested_by
      WHERE c.project_id=$1 ORDER BY c.env, c.requested_at DESC`,
    [projectId],
  );
  const streaks = await rows(
    db,
    'SELECT streak_id, env, opened_at FROM ci_streaks WHERE project_id=$1 AND closed_at IS NULL',
    [projectId],
  );
  const cards = await rows(
    db,
    `SELECT f.streak_id, c.id, c.ref, c.title, c.status, r.name AS repo_name
       FROM ci_fix_cards f JOIN cards c ON c.id = f.card_id LEFT JOIN project_repos r ON r.id = f.repo_id
      WHERE f.project_id=$1 AND c.status <> 'cancelled' AND f.streak_id = ANY($2::uuid[])
      ORDER BY f.created_at, c.ref`,
    [projectId, streaks.map((s) => s.streak_id)],
  );
  for (const env of envs) {
    const c = checks.find((x) => x.env === env);
    const s = streaks.find((x) => x.env === env);
    out.set(env, {
      requiresCi: true,
      canRunCi,
      manualCheck: c
        ? {
            checkId: c.check_id,
            by: String(c.display_name ?? ''),
            at: iso(c.requested_at) ?? '',
            settled: !!c.settled_at,
            verdict: c.verdict ?? null,
          }
        : null,
      streak: s ? { id: s.streak_id, since: iso(s.opened_at) ?? '' } : null,
      fixCards: s
        ? cards
            .filter((x) => x.streak_id === s.streak_id)
            .map((x) => ({
              id: x.id,
              ref: String(x.ref),
              title: String(x.title ?? ''),
              status: String(x.status),
              repoName: x.repo_name ?? null,
            }))
        : [],
    });
  }
  return out;
}
