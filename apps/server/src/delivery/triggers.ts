import type { Recipe, Trigger } from '@aom/shared';
import { sweepMergeCheck } from '../commands/merge-check-queue.ts';
import { sweepStalePostMergeRuns } from '../commands/post-merge-suites.ts';
import { sweepStaleSuiteJobs } from '../commands/suite-jobs.ts';
import type { Ctx } from '../context.ts';
import { exec, one, rows } from '../db/sql.ts';
import { reconcileCiHolds } from './ci-gate.ts';
import { sweepManualChecks } from './ci-manual.ts';
import { sweepStaleCiRuns } from './ci-runs.ts';
import { MERGE_DEBOUNCE_MS } from './debounce.ts';
import { type EnvRepo, envRepo, requestDeployRun, sweepExpiredDeploys } from './runs.ts';
import { requestSubmodulePin } from './submodule-pin.ts';

export { MERGE_DEBOUNCE_MS };

const hasTrigger = (recipe: Recipe | null, trigger: Trigger): boolean =>
  !!recipe?.environments.some((e) => e.triggers.includes(trigger));

/**
 * `CardFinalized` with a merge commit: a recipe project with an `after_merge` environment waits two minutes (the newest
 * commit replaces the older one) and then asks for a deploy. The queue remembers the repository of the card (a commit only
 * means something in its own repository). Never throws: a missed trigger is a deploy the Owner asks for.
 */
export async function queueMergeTrigger(ctx: Ctx, cardId: string, mergeCommit: string): Promise<boolean> {
  const card = await one(
    ctx.pool,
    `SELECT c.project_id, c.repo_id FROM cards c JOIN projects p ON p.id = c.project_id
      WHERE c.id=$1 AND p.kind='project' AND p.delivery_mode='recipe'`,
    [cardId],
  );
  if (!card) return false;
  const rec = await one(
    ctx.pool,
    `SELECT approved_parsed FROM delivery_recipes WHERE project_id=$1 AND status='approved'`,
    [card.project_id],
  );
  if (!hasTrigger((rec?.approved_parsed ?? null) as Recipe | null, 'after_merge')) return false;
  const now = ctx.clock.now();
  await exec(
    ctx.pool,
    `INSERT INTO deploy_trigger_queue (project_id, trigger, commit, repo_id, repo_ids, due_at, created_at)
     VALUES ($1,'after_merge',$2,$3,CASE WHEN $3::uuid IS NULL THEN '{}'::uuid[] ELSE ARRAY[$3::uuid] END,$4,$5)
     ON CONFLICT (project_id, trigger) DO UPDATE SET commit=EXCLUDED.commit, repo_id=EXCLUDED.repo_id,
       repo_ids=(SELECT COALESCE(array_agg(DISTINCT x), '{}') FROM unnest(deploy_trigger_queue.repo_ids || EXCLUDED.repo_ids) x),
       due_at=EXCLUDED.due_at`,
    [card.project_id, mergeCommit, card.repo_id ?? null, new Date(now.getTime() + MERGE_DEBOUNCE_MS), now],
  );
  return true;
}

/**
 * `CardFinalized` with a merge commit: an environment that is deployed on request (no `after_merge`) and holds the tip of
 * a working branch for the CI gate re-checks the new tip once the burst of merges settles (`ci_recheck`). An
 * `after_merge` environment needs nothing here: its own merge trigger asks again. Never throws.
 */
export async function queueCiRecheck(ctx: Ctx, cardId: string): Promise<boolean> {
  const card = await one(ctx.pool, `SELECT project_id FROM cards WHERE id=$1`, [cardId]);
  if (!card) return false;
  const held = await rows(
    ctx.pool,
    `SELECT DISTINCT env FROM deploy_runs
      WHERE project_id=$1 AND status='waiting_ci' AND NOT trial AND commit_source='working-branch'`,
    [card.project_id],
  );
  if (!held.length) return false;
  const rec = await one(ctx.pool, `SELECT approved_parsed FROM delivery_recipes WHERE project_id=$1`, [
    card.project_id,
  ]);
  const recipe = (rec?.approved_parsed ?? null) as Recipe | null;
  const onRequest = held.filter(
    (h) => !recipe?.environments.some((e) => e.name === h.env && e.triggers.includes('after_merge')),
  );
  if (!onRequest.length) return false;
  const now = ctx.clock.now();
  await exec(
    ctx.pool,
    `INSERT INTO deploy_trigger_queue (project_id, trigger, commit, due_at, created_at)
     VALUES ($1,'ci_recheck',NULL,$2,$3)
     ON CONFLICT (project_id, trigger) DO UPDATE SET due_at=EXCLUDED.due_at`,
    [card.project_id, new Date(now.getTime() + MERGE_DEBOUNCE_MS), now],
  );
  return true;
}

/** A held run on a working-branch tip asks again with no commit, so the new tip is resolved (and checked). */
async function runCiRecheck(ctx: Ctx, projectId: string): Promise<void> {
  const rec = await one(ctx.pool, `SELECT approved_parsed FROM delivery_recipes WHERE project_id=$1`, [
    projectId,
  ]);
  const recipe = (rec?.approved_parsed ?? null) as Recipe | null;
  const held = await rows(
    ctx.pool,
    `SELECT env, target_name FROM deploy_runs
      WHERE project_id=$1 AND status='waiting_ci' AND NOT trial AND commit_source='working-branch'
      ORDER BY created_at`,
    [projectId],
  );
  for (const h of held) {
    if (recipe?.environments.some((e) => e.name === h.env && e.triggers.includes('after_merge'))) continue;
    await requestDeployRun(ctx, {
      projectId,
      env: h.env,
      targets: [h.target_name],
      commit: null,
      trigger: 'request',
      requester: { kind: 'trigger', id: null, name: 'ci_recheck', provenance: 'trigger' },
    }).catch((err) => ctx.log.warn({ err, projectId }, 'CI re-check of a held deploy failed'));
  }
  await reconcileCiHolds(ctx, projectId);
}

/** The safety pass over held runs: at most once a minute per project (covers missed events and runs never created). */
export const CI_HOLD_SWEEP_MS = 60_000;
const lastHoldSweep = new Map<string, number>();

/** Tests: forget when each project was last swept. */
export function resetCiHoldSweep(): void {
  lastHoldSweep.clear();
}

export async function sweepCiHolds(ctx: Ctx): Promise<void> {
  const now = ctx.clock.now().getTime();
  const projects = await rows(
    ctx.pool,
    // a project with an open "blocked" Desk item but no hold left is visited too, so the item is closed
    `SELECT project_id FROM deploy_runs WHERE status='waiting_ci' AND NOT trial
      UNION
     SELECT project_id FROM desk_items WHERE status='open' AND project_id IS NOT NULL
        AND starts_with(subject_key, 'ci_blocked:')`,
    [],
  );
  const live = new Set<string>();
  for (const p of projects) {
    live.add(p.project_id);
    const last = lastHoldSweep.get(p.project_id);
    if (last !== undefined && now - last < CI_HOLD_SWEEP_MS) continue;
    lastHoldSweep.set(p.project_id, now);
    await reconcileCiHolds(ctx, p.project_id);
  }
  for (const id of lastHoldSweep.keys()) if (!live.has(id)) lastHoldSweep.delete(id);
}

/**
 * Due triggers become deploy requests, and deploys nobody collected expire. Called from every dispatch pass.
 *
 * For each environment that lists the trigger: the repository it deploys (D) is compared with the repositories that merged
 * in the burst. Merges only in D (or none known, rows from before repositories were remembered): D is deployed with the
 * newest commit, as before. Merges in another repository X: the commit is X's, never D's, so D is not asked to deploy it;
 * a runner moves D's pin of X (`repo.bump_submodule`) and the deploy follows its answer. A runner that cannot do that, or
 * a pin that is not there to move, leaves D deployed as it is.
 */
export async function deliveryPass(ctx: Ctx): Promise<void> {
  const now = ctx.clock.now();
  const due = await rows(
    ctx.pool,
    `DELETE FROM deploy_trigger_queue WHERE due_at <= $1 RETURNING project_id, trigger, commit, repo_id, repo_ids`,
    [now],
  );
  for (const d of due) {
    if (d.trigger === 'ci_recheck') {
      await runCiRecheck(ctx, d.project_id);
      continue;
    }
    const rec = await one(ctx.pool, `SELECT approved_parsed FROM delivery_recipes WHERE project_id=$1`, [
      d.project_id,
    ]);
    const recipe = (rec?.approved_parsed ?? null) as Recipe | null;
    const merged: string[] = [...new Set<string>([...(d.repo_ids ?? []), ...(d.repo_id ? [d.repo_id] : [])])];
    const deploy = async (envName: string, commit: string | null) => {
      const r = await requestDeployRun(ctx, {
        projectId: d.project_id,
        env: envName,
        commit,
        trigger: d.trigger,
        requester: { kind: 'trigger', id: null, name: d.trigger, provenance: 'trigger' },
      }).catch((err) => {
        ctx.log.warn({ err }, 'deploy trigger failed');
        return null;
      });
      // A deploy of this environment is running: the newest merge waits for it (and replaces nothing that is running).
      if (r?.runs.some((x) => x.refusal === 'run_in_progress'))
        await exec(
          ctx.pool,
          `INSERT INTO deploy_trigger_queue (project_id, trigger, commit, repo_id, repo_ids, due_at, created_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (project_id, trigger) DO NOTHING`,
          [
            d.project_id,
            d.trigger,
            d.commit,
            d.repo_id,
            merged,
            new Date(now.getTime() + MERGE_DEBOUNCE_MS),
            now,
          ],
        );
    };
    // (deploy repository, merged repository) -> the environments to deploy once the pin is moved
    const pins = new Map<string, { repo: EnvRepo; source: string; envs: string[] }>();
    for (const env of recipe?.environments.filter((e) => e.triggers.includes(d.trigger)) ?? []) {
      const repo = merged.length ? await envRepo(ctx.pool, d.project_id, env.repo) : null;
      const sources = repo ? merged.filter((id) => id !== repo.id) : [];
      if (!repo || sources.length === 0) {
        await deploy(env.name, d.commit);
        continue;
      }
      for (const source of sources) {
        const key = `${repo.id}:${source}`;
        const g = pins.get(key) ?? { repo, source, envs: [] };
        g.envs.push(env.name);
        pins.set(key, g);
      }
    }
    for (const g of pins.values()) {
      const sent = await requestSubmodulePin(ctx, {
        projectId: d.project_id,
        deployRepo: g.repo,
        sourceRepoId: g.source,
        envs: g.envs,
        trigger: d.trigger,
      }).catch((err) => {
        ctx.log.warn({ err }, 'submodule pin request failed');
        return 'unsupported' as const;
      });
      // Not asked: D is deployed as it is, with the newest merge of D itself (or its working branch head), never X's commit.
      if (sent !== 'sent') for (const env of g.envs) await deploy(env, null);
    }
  }
  await sweepExpiredDeploys(ctx);
  await sweepStaleCiRuns(ctx).catch((err) => ctx.log.warn({ err }, 'CI run sweep failed'));
  await sweepStalePostMergeRuns(ctx).catch((err) => ctx.log.warn({ err }, 'post-merge run sweep failed'));
  await sweepMergeCheck(ctx).catch((err) => ctx.log.warn({ err }, 'merge-check sweep failed'));
  await sweepStaleSuiteJobs(ctx).catch((err) => ctx.log.warn({ err }, 'suite job sweep failed'));
  await sweepCiHolds(ctx).catch((err) => ctx.log.warn({ err }, 'CI hold sweep failed'));
  await sweepManualChecks(ctx).catch((err) => ctx.log.warn({ err }, 'manual CI check sweep failed'));
}
