import { type CiGateFacts, type CiGateRepo, type Gate, gateRequiresCi } from '@aom/shared';
import type { Ctx } from '../context.ts';
import { one, type Queryable, rows } from '../db/sql.ts';
import { latestCiResult } from './ci-runs.ts';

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
    return { ok: false, reason: 'the runner must be updated to read the submodules of this version' };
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
