import {
  CI_PASSES_AGAIN,
  type CiGateFacts,
  type CiGateRepo,
  type CiHoldRepo,
  type CiJobResult,
  type CiVerdict,
  ciPassesAgainNote,
  ciRepoFailing,
  ciSlug,
  type Gate,
  gateRequiresCi,
  maskText,
  streamId,
} from '@aom/shared';
import { projectScope, SYSTEM_ACTOR } from '../commands/common.ts';
import type { Ctx } from '../context.ts';
import { one, type Queryable, rows } from '../db/sql.ts';
import { HttpError } from '../errors.ts';
import { sameJson } from './canonical-json.ts';
import { type CiRunAnswer, latestCiResult, requestCiRuns } from './ci-runs.ts';
import { closeCiStreak, ensureCiStreak, openDeskItemId } from './ci-streak.ts';
import { closeDeskNotice, upsertDeskNotice } from './notices.ts';

/**
 * The CI gate (`checksPassed: 'ci'`): the repositories going into a deploy are the deployed repository on the deploy
 * commit plus every submodule repository of the project on the commit that deploy commit pins. The pins are read once
 * per commit on a workstation (the commit probe) and cached in `commit_submodule_pins`; the gate facts themselves are
 * read from the database only.
 */

export const FULL_SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

export interface CiEnvRepo {
  id: string;
  name: string;
  remote_url_normalized: string;
  working_branch?: string | null;
}

/** Whether any of the gates that apply to an environment requires CI. */
export const gatesRequireCi = (gates: Array<{ gate: Gate }>): boolean =>
  gates.some((g) => gateRequiresCi(g.gate));

/**
 * Makes sure the submodule pins of (repository, commit) are known: a cache hit, else one live probe on the workstation.
 * Pins of repositories that are not attached to the project are kept with `repoId: null` (they are not checked).
 */
export async function ensureCiCommitSet(
  ctx: Ctx,
  p: { projectId: string; repo: CiEnvRepo; commit: string; workstationId: string },
): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (!FULL_SHA.test(p.commit)) return { ok: false, reason: 'the full commit is not known' };
  const hit = await one(ctx.pool, 'SELECT 1 FROM commit_submodule_pins WHERE repo_id=$1 AND commit=$2', [
    p.repo.id,
    p.commit,
  ]);
  if (hit) return { ok: true };
  const answer = await ctx.services.commitProbe.probe(p.workstationId, {
    remoteUrlNormalized: p.repo.remote_url_normalized,
    branch: p.repo.working_branch ?? null,
    sha: p.commit,
    submodules: true,
  });
  if (answer.kind === 'outdated')
    return { ok: false, reason: 'the Guildwise app must be updated to read the submodules of this version' };
  if (answer.kind === 'offline')
    return {
      ok: false,
      reason: 'the computer that deploys is offline, so the submodules of this version are not read',
    };
  if (answer.kind === 'timeout')
    return { ok: false, reason: 'reading the submodules of this version timed out' };
  if (answer.kind === 'failed') return { ok: false, reason: answer.message };
  const repos = await rows(
    ctx.pool,
    'SELECT id, remote_url_normalized FROM project_repos WHERE project_id=$1 AND removed_at IS NULL',
    [p.projectId],
  );
  const pins = (answer.submodules ?? []).map((s) => ({
    path: s.path,
    remoteUrlNormalized: s.remoteUrlNormalized,
    repoId:
      repos.find((r) => String(r.remote_url_normalized).toLowerCase() === s.remoteUrlNormalized.toLowerCase())
        ?.id ?? null,
    commit: s.commit,
  }));
  await ctx.pool.query(
    `INSERT INTO commit_submodule_pins (project_id, repo_id, commit, pins, read_at) VALUES ($1,$2,$3,$4,$5)
      ON CONFLICT (repo_id, commit) DO NOTHING`,
    [p.projectId, p.repo.id, p.commit, JSON.stringify(pins), ctx.clock.now()],
  );
  return { ok: true };
}

/** The CI facts of a deploy: each repository going into it, with its newest result for the approved CI checks. */
export async function collectCiFacts(
  db: Queryable,
  p: { projectId: string; repo: CiEnvRepo | null; commit: string | null; notReadReason?: string | undefined },
): Promise<CiGateFacts> {
  if (!p.repo || !p.commit)
    return { known: false, reason: p.notReadReason ?? 'the version to deploy is not known', repos: [] };
  if (p.notReadReason) return { known: false, reason: p.notReadReason, repos: [] };
  const cache = await one(db, 'SELECT pins FROM commit_submodule_pins WHERE repo_id=$1 AND commit=$2', [
    p.repo.id,
    p.commit,
  ]);
  if (!cache) return { known: false, reason: 'the repositories in this version are not read yet', repos: [] };
  const set: Array<{ repoId: string; repoName: string; commit: string; role: CiGateRepo['role'] }> = [
    { repoId: p.repo.id, repoName: p.repo.name, commit: p.commit, role: 'deploy' },
  ];
  const pins = (Array.isArray(cache.pins) ? cache.pins : []) as Array<{
    repoId: string | null;
    commit: string;
  }>;
  for (const pin of pins) {
    if (!pin.repoId || set.some((s) => s.repoId === pin.repoId)) continue;
    const r = await one(db, 'SELECT name FROM project_repos WHERE id=$1', [pin.repoId]);
    if (r) set.push({ repoId: pin.repoId, repoName: r.name, commit: pin.commit, role: 'submodule' });
  }
  const out: CiGateRepo[] = [];
  for (const s of set) {
    const res = await latestCiResult(db, p.projectId, s.repoId, s.commit);
    const base = { repoId: s.repoId, repoName: s.repoName, commit: s.commit, role: s.role };
    if (res.state === 'not_checked') out.push({ ...base, covered: false, definitionSha: null, result: null });
    else if (res.state === 'not_approved')
      out.push({ ...base, covered: true, awaitingApproval: true, definitionSha: null, result: null });
    else if (res.state === 'none')
      out.push({ ...base, covered: true, definitionSha: res.sha256, result: null });
    else
      out.push({
        ...base,
        covered: true,
        definitionSha: res.run.definitionSha256,
        result: {
          runId: res.run.id,
          state: res.state,
          finishedAt: res.run.finishedAt ? new Date(res.run.finishedAt) : null,
        },
      });
  }
  return { known: true, repos: out };
}

/**
 * The CI runs to ask for: covered repositories with no result yet. An `error` result is asked again only for a new
 * request (`retryErrors`), never on a re-check, so an offline workstation does not start a run on every pass. A `failed`
 * result is never asked again here (a real failure: the Owner runs it again by hand).
 */
export function ciRequestsFor(
  facts: CiGateFacts,
  opts: { retryErrors: boolean },
): Array<{ repoId: string; commit: string }> {
  const out: Array<{ repoId: string; commit: string }> = [];
  for (const r of facts.repos) {
    if (!r.covered || r.awaitingApproval || !r.repoId || !FULL_SHA.test(r.commit)) continue;
    if (r.result === null || (opts.retryErrors && r.result.state === 'error'))
      if (!out.some((o) => o.repoId === r.repoId && o.commit === r.commit))
        out.push({ repoId: r.repoId, commit: r.commit });
  }
  return out;
}

// ------------------------------------------------------------------------------------------------ the hold

export const CI_BLOCKED_SUBKIND = 'ci_blocked';
export const ciBlockedKey = (projectId: string, env: string): string => `ci_blocked:${projectId}:${env}`;
export { CI_PASSES_AGAIN };
export const CI_HOLD_GONE = 'No deploy waits for CI any more';

export interface CiHoldSnapshot {
  state: 'pending' | 'failing';
  repos: CiHoldRepo[];
}

const holdRepo = (r: CiGateRepo): CiHoldRepo => ({
  repoId: r.repoId,
  repoName: r.repoName,
  commit: r.commit,
  role: r.role,
  state: !r.covered
    ? 'not_checked'
    : r.refused
      ? 'refused'
      : r.awaitingApproval
        ? 'awaiting_approval'
        : (r.result?.state ?? 'not_run'),
  ciRunId: r.result?.runId ?? null,
  reason: r.refused ? r.refused.slice(0, 500) : null,
});

/** The snapshot a held run keeps (for the card and the Desk item), in the order the repositories go into the deploy. */
export function ciSnapshot(ci: CiVerdict): CiHoldSnapshot {
  const all = [...ci.failing, ...ci.pending, ...ci.passed, ...ci.notChecked];
  const order = (r: CiGateRepo) => (r.role === 'deploy' ? 0 : 1);
  return {
    state: ci.failing.length ? 'failing' : 'pending',
    repos: all.sort((a, b) => order(a) - order(b)).map(holdRepo),
  };
}

/**
 * A re-check of the same held run: a repository whose CI request was refused earlier (no workstation can run CI) has no
 * result, so the fresh snapshot calls it `not_run`. Keep the stored `refused` entry for it (same repository and commit,
 * still no result) so an unchanged answer is no change. A result that appeared since replaces it as usual.
 */
export function carryRefused(snapshot: CiHoldSnapshot, stored: unknown): CiHoldSnapshot {
  const before = (stored as Partial<CiHoldSnapshot> | null | undefined)?.repos;
  if (!Array.isArray(before)) return snapshot;
  let carried = false;
  const repos = snapshot.repos.map((r) => {
    if (r.state !== 'not_run') return r;
    const was = before.find((b) => b?.state === 'refused' && b.repoId === r.repoId && b.commit === r.commit);
    if (!was) return r;
    carried = true;
    return { ...r, state: 'refused' as const, ciRunId: null, reason: was.reason ?? null };
  });
  return carried ? { state: 'failing', repos } : snapshot;
}

const short = (sha: string) => sha.slice(0, 7);
const isFailing = (r: CiHoldRepo) => r.state === 'failed' || r.state === 'error' || r.state === 'refused';

/** The one sentence of the environment card. */
export function ciHoldText(state: 'pending' | 'failing', repos: CiHoldRepo[]): string {
  if (state === 'failing') {
    const failing = repos.filter(isFailing);
    return `Blocked: CI failing in ${failing.map((r) => `${r.repoName} on ${short(r.commit)}`).join(', ') || 'a repository'}. It deploys by itself once CI passes.`;
  }
  const waiting = repos.filter((r) => ['running', 'not_run', 'awaiting_approval'].includes(r.state));
  const why = (r: CiHoldRepo) =>
    r.state === 'running'
      ? 'running'
      : r.state === 'awaiting_approval'
        ? 'waits for approval'
        : 'not run yet';
  return `Waiting for CI checks: ${waiting.map((r) => `${r.repoName} (${why(r)})`).join(', ') || 'the repositories in this version'}.`;
}

/** A snapshot read back from jsonb has its keys re-ordered, so compare by content, never by JSON text. */
const sameSnapshot = (a: unknown, b: CiHoldSnapshot) => sameJson(a, b);

/**
 * After a run was held: asks for the CI runs it waits on (every request in parallel on the runner, within its own
 * limits), records a request that could not start a run as failing, and brings the Desk item up to date.
 */
export async function afterCiHold(
  ctx: Ctx,
  h: {
    orgId: string;
    projectId: string;
    env: string;
    runId: string;
    facts: CiGateFacts;
    snapshot: CiHoldSnapshot;
    retryErrors: boolean;
  },
): Promise<void> {
  const wanted = ciRequestsFor(h.facts, { retryErrors: h.retryErrors });
  if (wanted.length) {
    const answers = await requestCiRuns(
      ctx,
      wanted.map((w) => ({
        projectId: h.projectId,
        repoId: w.repoId,
        commit: w.commit,
        trigger: 'auto',
        by: null,
      })),
    );
    let snapshot = h.snapshot;
    answers.forEach((a, i) => {
      const w = wanted[i];
      if (!w) return;
      const at = (r: CiHoldRepo) => r.repoId === w.repoId && r.commit === w.commit;
      if (a.kind === 'unavailable')
        snapshot = {
          state: 'failing',
          repos: snapshot.repos.map((r) =>
            at(r) ? { ...r, state: 'refused', reason: a.message.slice(0, 500) } : r,
          ),
        };
      else if (a.kind === 'started' || a.kind === 'in_flight' || a.kind === 'reused')
        snapshot = {
          ...snapshot,
          repos: snapshot.repos.map((r) =>
            // a request refused earlier (carried by a re-check) that a CI workstation now takes is no longer refused
            at(r) && (r.state === 'not_run' || r.state === 'error' || r.state === 'refused')
              ? { ...r, state: a.run.status, ciRunId: a.run.id, reason: null }
              : r,
          ),
        };
    });
    snapshot = { ...snapshot, state: snapshot.repos.some(isFailing) ? 'failing' : 'pending' };
    if (!sameSnapshot(h.snapshot, snapshot)) await appendCiWaiting(ctx, h, snapshot);
  }
  await refreshCiBlockNotice(ctx, h.projectId, h.env);
}

async function appendCiWaiting(
  ctx: Ctx,
  h: { orgId: string; projectId: string; env: string; runId: string },
  s: CiHoldSnapshot,
): Promise<void> {
  await ctx.store.append([
    {
      streamId: streamId.project(h.projectId),
      event: {
        type: 'DeployRunCiWaiting',
        payload: {
          runId: h.runId,
          orgId: h.orgId,
          projectId: h.projectId,
          env: h.env,
          state: s.state,
          repos: s.repos,
        },
      },
      actor: SYSTEM_ACTOR,
      scope: projectScope(h.orgId, h.projectId),
    },
  ]);
}

/** The event of a hold when the snapshot changed from the stored one (none on an unchanged re-check). */
export function ciWaitingEvent(
  h: { orgId: string; projectId: string; env: string; runId: string },
  s: CiHoldSnapshot,
  stored: unknown,
) {
  if (sameSnapshot(stored, s)) return null;
  return {
    streamId: streamId.project(h.projectId),
    event: {
      type: 'DeployRunCiWaiting' as const,
      payload: {
        runId: h.runId,
        orgId: h.orgId,
        projectId: h.projectId,
        env: h.env,
        state: s.state,
        repos: s.repos,
      },
    },
    actor: SYSTEM_ACTOR,
    scope: projectScope(h.orgId, h.projectId),
  };
}

/** The link to a repository's CI checks section on the Environments page (there is no page for one run). */
export const ciResultLink = (projectKey: string, repoName: string): string =>
  `/p/${projectKey}/environments#ci-${ciSlug(repoName)}`;

const LOG_LINES = 20;
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** The Desk item of a failing streak: title, markdown body and data, from the hold snapshot and the failing runs. */
export async function ciBlockedNotice(
  db: Queryable,
  p: {
    projectKey: string;
    envLabel: string;
    runId: string;
    projectId: string;
    env: string;
    repos: CiHoldRepo[];
  },
): Promise<{ title: string; body: string; data: Record<string, unknown> }> {
  const failing = p.repos.filter(isFailing);
  const parts = failing.map((r) => `${r.repoName} on ${short(r.commit)}`);
  let title = `${p.projectKey}: ${p.envLabel} is blocked: CI fails in ${parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}` : (parts[0] ?? 'a repository')}`;
  if (title.length > 280) {
    const first = parts.slice(0, 2).join(', ');
    title = `${p.projectKey}: ${p.envLabel} is blocked: CI fails in ${first} and ${parts.length - 2} more`;
  }
  const body: string[] = [
    `${p.envLabel} does not update while CI fails. It deploys by itself once CI passes for every repository in the version.`,
  ];
  const dataRepos: Array<Record<string, unknown>> = [];
  for (const r of failing) {
    const run = r.ciRunId
      ? await one(db, 'SELECT status, error, jobs FROM ci_runs WHERE id=$1 AND project_id=$2', [
          r.ciRunId,
          p.projectId,
        ])
      : undefined;
    const runJobs: unknown = run?.jobs;
    const jobs = ((Array.isArray(runJobs) ? runJobs : []) as CiJobResult[]).filter((j) =>
      ['failed', 'timed_out', 'error'].includes(j.status),
    );
    body.push('', `### ${r.repoName} on ${short(r.commit)}`);
    const why = r.state === 'refused' ? r.reason : run?.error ? String(run.error) : null;
    if (why) body.push(`CI could not run: ${maskText(clip(why, 500))}`);
    for (const j of jobs) {
      body.push(
        '',
        `**${maskText(j.name)}**: ${maskText(clip(j.summary ?? j.status, 300))}${j.durationMs ? ` (${Math.round(j.durationMs / 1000)} s)` : ''}`,
      );
      if (j.failingStep)
        body.push(
          `Failing step: ${maskText(clip(j.failingStep.name, 120))}: \`${maskText(clip(j.failingStep.command, 300)).replace(/`/g, "'")}\``,
        );
      const tail = (j.logTail ?? []).slice(-LOG_LINES).map((l) => maskText(l));
      if (tail.length) body.push('```', ...tail.map((l) => l.replace(/```/g, "'''")), '```');
    }
    body.push(`[Open the CI checks of ${r.repoName}](${ciResultLink(p.projectKey, r.repoName)})`);
    dataRepos.push({
      repoId: r.repoId,
      repoName: r.repoName,
      commit: r.commit,
      ciRunId: r.ciRunId,
      state: r.state,
      link: ciResultLink(p.projectKey, r.repoName),
      jobs: jobs.map((j) => ({
        name: maskText(j.name),
        status: j.status,
        summary: maskText(clip(j.summary ?? '', 300)),
        failingStep: j.failingStep
          ? { name: maskText(j.failingStep.name), command: maskText(clip(j.failingStep.command, 300)) }
          : null,
        logTail: (j.logTail ?? []).slice(-LOG_LINES).map((l) => maskText(l)),
      })),
    });
  }
  return {
    title,
    body: body.join('\n'),
    data: { projectId: p.projectId, env: p.env, runId: p.runId, repos: dataRepos },
  };
}

/**
 * One Desk item per environment and failing streak (`ci_blocked:<project>:<env>`): raised or updated while a held run
 * fails, kept while a newer commit is being checked, closed with "CI passes again" once nothing waits on failing CI.
 */
export async function refreshCiBlockNotice(ctx: Ctx, projectId: string, env: string): Promise<void> {
  const key = ciBlockedKey(projectId, env);
  const hold = await one(
    ctx.pool,
    `SELECT r.id, r.ci, r.ci_state, p.key, p.org_id FROM deploy_runs r JOIN projects p ON p.id=r.project_id
      WHERE r.project_id=$1 AND r.env=$2 AND r.status='waiting_ci' AND NOT r.trial ORDER BY r.created_at DESC LIMIT 1`,
    [projectId, env],
  );
  if (hold) {
    if (hold.ci_state !== 'failing') return; // a newer commit is being checked: the same streak
    const repos = ((hold.ci as CiHoldSnapshot | null)?.repos ?? []) as CiHoldRepo[];
    const envLabel = (await envLabelOf(ctx.pool, projectId, env)) ?? env;
    const n = await ciBlockedNotice(ctx.pool, {
      projectKey: hold.key,
      envLabel,
      runId: hold.id,
      projectId,
      env,
      repos,
    });
    await upsertDeskNotice(ctx, {
      orgId: hold.org_id,
      projectId,
      subkind: CI_BLOCKED_SUBKIND,
      subjectKey: key,
      title: n.title,
      body: n.body,
      data: n.data,
      pinned: true,
    });
    await ensureCiStreak(ctx, {
      orgId: hold.org_id,
      projectId,
      env,
      deskItemId: await openDeskItemId(ctx.pool, key),
    });
    return;
  }
  // the newest run of the environment says why nothing waits any more: a run that goes ahead (a released hold, or a
  // newer request whose CI passed) means CI passes again; a cancelled one means the hold was simply dropped
  const last = await one(
    ctx.pool,
    `SELECT status FROM deploy_runs WHERE project_id=$1 AND env=$2 AND NOT trial
      ORDER BY created_at DESC, updated_at DESC LIMIT 1`,
    [projectId, env],
  );
  if (last?.status === 'cancelled') {
    await closeCiStreak(ctx, { projectId, env, reason: 'hold_gone' });
    await closeDeskNotice(ctx, key, undefined, CI_HOLD_GONE);
    return;
  }
  const envLabel = (await envLabelOf(ctx.pool, projectId, env)) ?? env;
  const refs = await closeCiStreak(ctx, {
    projectId,
    env,
    reason: 'passed',
    passText: `CI passes again (${envLabel}). This card can be closed when its own work is done.`,
  });
  await closeDeskNotice(ctx, key, undefined, ciPassesAgainNote(refs));
}

/**
 * The display label of an environment from the guided setup (`delivery_recipes.setup.environments[]`, matched on
 * the name), or null when there is none (callers then use the name). The recipe itself has no label.
 */
export async function envLabelOf(db: Queryable, projectId: string, env: string): Promise<string | null> {
  const r = await one(db, 'SELECT setup FROM delivery_recipes WHERE project_id=$1', [projectId]).catch(
    () => undefined,
  );
  const setup: unknown = r?.setup;
  const envs =
    setup && typeof setup === 'object' ? (setup as { environments?: unknown }).environments : undefined;
  if (!Array.isArray(envs)) return null;
  const e = envs.find((x) => !!x && typeof x === 'object' && (x as { name?: unknown }).name === env) as
    | { label?: unknown }
    | undefined;
  const label = typeof e?.label === 'string' ? e.label.trim() : '';
  return label || null;
}

/** The environments of a project with an open "UAT is blocked" Desk item. */
async function openCiBlockedEnvs(db: Queryable, projectId: string): Promise<string[]> {
  const prefix = ciBlockedKey(projectId, '');
  const items = await rows(
    db,
    `SELECT subject_key FROM desk_items WHERE project_id=$1 AND status='open' AND starts_with(subject_key, $2)`,
    [projectId, prefix],
  ).catch(() => []);
  return items.map((i) => String(i.subject_key).slice(prefix.length)).filter((env) => env.length > 0);
}

// ------------------------------------------------------------------------------------------------ CI for an environment

export interface EnvCiTarget {
  repoId: string;
  repoName: string;
  commit: string;
  answer: CiRunAnswer;
}

/**
 * Asks for the CI of every covered repository going into the next deploy of an environment: the held deploy's commit
 * when one waits on CI (that is the commit a pass releases), else the commit the deploy preview resolves. The same pins,
 * facts, runner request and settle path as the automatic gate; `force` asks for fresh runs (a running one is joined).
 */
export async function requestEnvCi(
  ctx: Ctx,
  p: { projectId: string; env: string; trigger: 'manual' | 'auto'; force: boolean; by: string | null },
): Promise<{ commit: string; heldDeploy: boolean; facts: CiGateFacts; targets: EnvCiTarget[] }> {
  const { resolveEnvDeployTarget } = await import('./runs.ts');
  const resolved = await resolveEnvDeployTarget(ctx, p.projectId, { env: p.env });
  if (!gatesRequireCi(resolved.gates))
    throw new HttpError(409, 'ci_not_required', `${p.env} does not wait for CI checks`);
  const held = await one(
    ctx.pool,
    `SELECT commit, workstation_id FROM deploy_runs
      WHERE project_id=$1 AND env=$2 AND status='waiting_ci' AND NOT trial ORDER BY created_at DESC LIMIT 1`,
    [p.projectId, p.env],
  );
  const commit: string = held?.commit ?? resolved.resolved.sha;
  const workstationId: string = held?.workstation_id ?? resolved.ws.id;
  const repo = resolved.repo;
  if (!repo)
    throw new HttpError(409, 'commit_unresolved', 'the repository this environment deploys is not known');
  const set = await ensureCiCommitSet(ctx, { projectId: p.projectId, repo, commit, workstationId });
  const facts = await collectCiFacts(ctx.pool, {
    projectId: p.projectId,
    repo,
    commit,
    notReadReason: set.ok ? undefined : set.reason,
  });
  if (!facts.known) throw new HttpError(409, 'commit_unresolved', facts.reason ?? 'the version is not known');
  const wanted: Array<{ repoId: string; repoName: string; commit: string }> = [];
  for (const r of facts.repos) {
    if (!r.covered || r.awaitingApproval || !r.repoId || !FULL_SHA.test(r.commit)) continue;
    if (!wanted.some((w) => w.repoId === r.repoId && w.commit === r.commit))
      wanted.push({ repoId: r.repoId, repoName: r.repoName, commit: r.commit });
  }
  if (!wanted.length)
    throw new HttpError(409, 'ci_not_covered', 'No repository in this deploy has approved CI checks');
  const answers = await requestCiRuns(
    ctx,
    wanted.map((w) => ({
      projectId: p.projectId,
      repoId: w.repoId,
      commit: w.commit,
      trigger: p.trigger,
      force: p.force,
      by: p.by,
    })),
  );
  await reconcileCiHolds(ctx, p.projectId);
  return {
    commit,
    heldDeploy: !!held,
    facts,
    targets: wanted.map((w, i) => ({ ...w, answer: answers[i] as CiRunAnswer })),
  };
}

const reconcileChains = new Map<string, Promise<void>>();

/**
 * Re-checks every run of a project held by the CI gate, from the database: a pass releases the SAME commit (the held
 * run is reused, so nothing else deploys), a fail updates the hold and the Desk item, a pending hold asks for runs that
 * have no result at all (never an `error` again: that is retried only on a new request). Serialized per project.
 */
export function reconcileCiHolds(ctx: Ctx, projectId: string): Promise<void> {
  const prev = reconcileChains.get(projectId) ?? Promise.resolve();
  const next = prev
    .then(() => reconcileNow(ctx, projectId))
    .catch((err) => {
      ctx.log.warn({ err, projectId }, 'CI hold re-check failed');
    });
  reconcileChains.set(projectId, next);
  void next.finally(() => {
    if (reconcileChains.get(projectId) === next) reconcileChains.delete(projectId);
  });
  return next;
}

async function reconcileNow(ctx: Ctx, projectId: string): Promise<void> {
  const held = await rows(
    ctx.pool,
    `SELECT id, org_id, env, target_name, commit, trigger, requested_by, origin, phase_followup_id, commit_source,
            commit_source_detail
       FROM deploy_runs WHERE project_id=$1 AND status='waiting_ci' AND NOT trial ORDER BY created_at`,
    [projectId],
  );
  // an open Desk item whose hold is gone (replaced by a newer run elsewhere) is settled here too
  const envs = new Set<string>(await openCiBlockedEnvs(ctx.pool, projectId));
  if (!held.length) {
    for (const env of envs) await refreshCiBlockNotice(ctx, projectId, env);
    return;
  }
  const { requestDeployRun } = await import('./runs.ts');
  for (const run of held) {
    envs.add(run.env);
    const by = (run.requested_by ?? { kind: 'system', id: null }) as {
      kind: string;
      id: string | null;
      name?: string;
    };
    const origin = (run.origin ?? {}) as { provenance?: string; untrusted?: boolean };
    const result = await requestDeployRun(ctx, {
      projectId,
      env: run.env,
      targets: [run.target_name],
      commit: run.commit,
      commitSource: run.commit_source ?? 'explicit',
      ...(run.commit_source_detail ? { commitSourceDetail: run.commit_source_detail } : {}),
      trigger: run.trigger === 'rollback' ? 'request' : run.trigger,
      requester: {
        kind: by.kind as never,
        id: by.id ?? null,
        ...(by.name ? { name: by.name } : {}),
        ...(origin.provenance ? { provenance: origin.provenance as never } : {}),
        ...(origin.untrusted ? { untrusted: true } : {}),
      },
      ...(run.phase_followup_id ? { phaseFollowupId: run.phase_followup_id } : {}),
      ciRecheck: true,
    }).catch((err) => {
      ctx.log.warn({ err, runId: run.id }, 'resuming a run held by CI failed');
      return null;
    });
    if (!result) continue;
    const still = await one(ctx.pool, `SELECT status FROM deploy_runs WHERE id=$1`, [run.id]);
    const reused = result.runs.some((o) => o.runId === run.id);
    // refused for another reason (a window, a freeze, a recipe change): nothing is left waiting
    if (still?.status === 'waiting_ci' && !reused)
      await ctx.store.append([
        {
          streamId: streamId.project(projectId),
          event: {
            type: 'DeployRunCancelled',
            payload: { runId: run.id, orgId: run.org_id, projectId, by: null },
          },
          actor: SYSTEM_ACTOR,
          scope: projectScope(run.org_id, projectId),
        },
      ]);
  }
  for (const env of envs) await refreshCiBlockNotice(ctx, projectId, env);
}
