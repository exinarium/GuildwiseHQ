import { randomUUID } from 'node:crypto';
import {
  type BootstrapErrorCode,
  type BootstrapFacts,
  BootstrapFactsSchema,
  type BootstrapSpec,
  BootstrapSpecSchema,
  type BootstrapStepKey,
  type BootstrapStepPayload,
  BootstrapStepPayloadSchema,
  BootstrapStepResultSchema,
  type BootstrapStepState,
  CreateProjectRequestSchema,
  DevOpsAccessSchema,
  nextStepOf,
  normalizeRemoteUrl,
  runPlanForStarter,
  STARTERS,
  STEP_WHERE,
  type StartRunRequest,
  streamId,
} from '@aom/shared';
import type { AuthSession } from '../auth/sessions.ts';
import { baIntakeIn } from '../commands/ba-intake.ts';
import { orgScope, userActor } from '../commands/common.ts';
import { hireCrewIn } from '../commands/crews.ts';
import { addRepoIn, createProjectIn } from '../commands/projects.ts';
import { startRunIn } from '../commands/runs.ts';
import { orgToolPolicy, runnerHasToolManager } from '../commands/tools.ts';
import { deliver, environmentRequestEvents } from '../commands/workstation-setup.ts';
import type { Ctx } from '../context.ts';
import { ensureCopyAddressIn } from '../copy-address/addresses.ts';
import { one, type Queryable, type Row, rows } from '../db/sql.ts';
import { afterCommit, type Tx, withAppendTx } from '../db/tx.ts';
import { HttpError } from '../errors.ts';
import type { AppendInput } from '../eventstore/types.ts';
import { enqueueRunnerCommand } from '../runner-gateway/commands-queue.ts';

/**
 * The bootstrap engine ("Start the project"). One job per project, eight steps in order. The server steps (project, crew,
 * handover) run in the same transaction as their `BootstrapStepDone`, so a re-run never finds half of one. The machine
 * steps go to the runner as one durable `bootstrap.step` command: a runner killed mid-step gets the same command again
 * when it reconnects, and each executor looks at what is already there before it does anything.
 */

export interface StepRow {
  key: BootstrapStepKey;
  state: BootstrapStepState;
  attempt: number;
  commandId: string | null;
  envId: string | null;
  facts: BootstrapFacts;
  waitingOnDesk: number | null;
}

export async function loadSteps(db: Queryable, jobId: string): Promise<StepRow[]> {
  const r = await rows(db, 'SELECT * FROM bootstrap_steps WHERE job_id=$1 ORDER BY position', [jobId]);
  return r.map((s) => ({
    key: s.step as BootstrapStepKey,
    state: s.state as BootstrapStepState,
    attempt: s.attempt as number,
    commandId: (s.command_id as string | null) ?? null,
    envId: (s.env_id as string | null) ?? null,
    facts: (s.facts ?? {}) as BootstrapFacts,
    waitingOnDesk: (s.waiting_on_desk as number | null) ?? null,
  }));
}

const ev = (job: Row, type: AppendInput['event']['type'], payload: Record<string, unknown>): AppendInput =>
  ({
    streamId: streamId.bootstrap(job.id as string),
    event: { type, payload: { jobId: job.id, ...payload } },
    actor: userActor(job.started_by as string),
    scope: orgScope(job.org_id as string),
  }) as AppendInput;

async function userOf(db: Queryable, id: string): Promise<AuthSession['user']> {
  const u = await one(db, 'SELECT id, email, display_name FROM users WHERE id=$1', [id]);
  return { id, email: u?.email ?? '', displayName: u?.display_name ?? 'Owner' } as AuthSession['user'];
}

export const specOf = (job: Row): BootstrapSpec => BootstrapSpecSchema.parse(job.spec);

/** The repository's folder name: the name on the plan for GitHub and local code, else the repository name. */
export const repoNameOf = (spec: BootstrapSpec): string =>
  spec.repository.kind === 'none' ? spec.projectKey.toLowerCase() : spec.repository.name.split('/').pop()!;

function mapHttp(e: HttpError, step: BootstrapStepKey): { code: BootstrapErrorCode; facts: BootstrapFacts } {
  const details = (e.details ?? {}) as { slot?: number };
  if (e.code === 'project_key_taken') return { code: 'key_taken', facts: {} };
  if (e.code === 'no_workstation') return { code: 'no_workstation', facts: {} };
  if (e.code === 'no_ba') return { code: 'no_ba', facts: {} };
  const facts: BootstrapFacts = { httpCode: e.code.slice(0, 40) };
  if (typeof details.slot === 'number') facts.slot = details.slot;
  if (step === 'crew') return { code: 'hire_refused', facts };
  if (step === 'testcopy') return { code: 'start_failed', facts };
  return { code: 'internal', facts };
}

/**
 * The tool Desk items a held tools step waits on (this project, this computer): how many are still open, and whether one
 * answered since the step started was not approved.
 */
export async function toolDeskOf(
  db: Queryable,
  projectId: string,
  workstationId: string,
  since: Date | string | null,
): Promise<{ open: number; declined: boolean }> {
  const r = await one(
    db,
    `SELECT count(*) FILTER (WHERE status='open')::int AS open,
            count(*) FILTER (WHERE status <> 'open' AND answer_option IS DISTINCT FROM 'approved'
                               AND ($3::timestamptz IS NULL OR answered_at >= $3::timestamptz))::int AS declined
       FROM desk_items
      WHERE kind='tool' AND project_id=$1 AND data->>'workstationId' = $2`,
    [projectId, workstationId, since],
  );
  return { open: (r?.open as number) ?? 0, declined: ((r?.declined as number) ?? 0) > 0 };
}

/** Adds the repository row of a job once; a redelivered answer finds it and adds nothing. */
async function ensureRepoRow(
  ctx: Ctx,
  tx: Tx,
  job: Row,
  input: { name: string; remoteUrl: string },
  local: boolean,
): Promise<void> {
  const normalized = normalizeRemoteUrl(input.remoteUrl);
  const have = await one(
    tx,
    'SELECT id FROM project_repos WHERE project_id=$1 AND remote_url_normalized=$2 AND removed_at IS NULL',
    [job.project_id, normalized],
  );
  if (have) return;
  await addRepoIn(
    ctx,
    tx,
    { id: job.project_id, org_id: job.org_id },
    { name: input.name, remoteUrl: input.remoteUrl, workingBranch: 'main' } as never,
    userActor(job.started_by as string),
    local ? { localWorkstationId: job.workstation_id as string } : {},
  );
}

async function payloadFor(ctx: Ctx, tx: Tx, job: Row, step: StepRow): Promise<BootstrapStepPayload> {
  const spec = specOf(job);
  const base = {
    jobId: job.id as string,
    step: step.key as BootstrapStepPayload['step'],
    attempt: step.attempt,
    projectId: job.project_id as string,
    projectKey: spec.projectKey,
    projectName: spec.projectName,
    repository: spec.repository,
    workingBranch: spec.workingBranch,
    ...(spec.commitAs ? { commitAs: spec.commitAs } : {}),
    repoName: repoNameOf(spec),
  };
  if (step.key === 'starter' || step.key === 'commit')
    return { ...base, ...(spec.starter.id ? { starter: { id: spec.starter.id } } : {}) };
  if (step.key === 'tools') {
    const repo = await one(
      tx,
      `SELECT id, remote_url_normalized FROM project_repos WHERE project_id=$1 AND removed_at IS NULL ORDER BY name, id LIMIT 1`,
      [job.project_id],
    );
    const ws = await one(tx, 'SELECT devops_access FROM workstations WHERE id=$1', [job.workstation_id]);
    return {
      ...base,
      tools: spec.tools.map((t) => ({ id: t.id, version: t.version })),
      orgId: job.org_id as string,
      toolPolicy: await orgToolPolicy(tx, job.org_id as string),
      access: DevOpsAccessSchema.parse(ws?.devops_access ?? {}),
      ...(repo
        ? { repoId: repo.id as string, repoRemoteUrlNormalized: repo.remote_url_normalized as string }
        : {}),
    };
  }
  return base;
}

type Outcome = { again: boolean; deliverTo?: string };

/** One pass over the job under its row lock. Returns whether the caller should look again. */
async function advanceOnce(ctx: Ctx, jobId: string): Promise<Outcome> {
  return withAppendTx(ctx.pool, async (tx): Promise<Outcome> => {
    const job = await one(tx, 'SELECT * FROM bootstrap_jobs WHERE id=$1 FOR UPDATE', [jobId]);
    if (!job || job.state !== 'running') return { again: false };
    const steps = await loadSteps(tx, jobId);
    const step = nextStepOf(steps);
    if (!step || step.state !== 'waiting') return { again: false };
    const spec = specOf(job);
    const user = await userOf(tx, job.started_by as string);
    const where = STEP_WHERE[step.key];
    const started = ev(job, 'BootstrapStepStarted', { step: step.key, attempt: step.attempt });
    if (where === 'server') {
      await ctx.store.append([started], { tx });
      const facts = await runServerStep(ctx, tx, job, spec, user, step.key, steps);
      await ctx.store.append(
        [ev(job, 'BootstrapStepDone', { step: step.key, attempt: step.attempt, facts })],
        { tx },
      );
      return { again: true };
    }
    if (where === 'runner') {
      if (step.key === 'repository' && spec.repository.kind === 'existing')
        await ensureRepoRow(
          ctx,
          tx,
          job,
          { name: spec.repository.name, remoteUrl: spec.repository.remote },
          false,
        );
      const ws = job.workstation_id as string;
      const commandId = await enqueueRunnerCommand(
        tx,
        ws,
        'bootstrap.step',
        BootstrapStepPayloadSchema.parse(await payloadFor(ctx, tx, job, step)) as unknown as Record<
          string,
          unknown
        >,
      );
      await ctx.store.append(
        [ev(job, 'BootstrapStepStarted', { step: step.key, attempt: step.attempt, commandId })],
        {
          tx,
        },
      );
      afterCommit(tx, () => deliver(ctx, [ws]));
      return { again: false, deliverTo: ws };
    }
    // the test copy
    const repo = await one(
      tx,
      `SELECT pr.id, pr.name FROM project_repos pr
         JOIN workstation_repos wr ON wr.project_repo_id = pr.id AND wr.workstation_id = $2
        WHERE pr.project_id=$1 AND pr.removed_at IS NULL ORDER BY pr.name, pr.id LIMIT 1`,
      [job.project_id, job.workstation_id],
    );
    // the computer has not yet reported its clone: the pass looks again
    if (!repo) return { again: false };
    const starter = STARTERS.find((s) => s.id === spec.starter.id);
    const plan = starter ? runPlanForStarter(starter, repo.id as string, repoNameOf(spec)) : null;
    if (!plan) {
      await ctx.store.append(
        [
          started,
          ev(job, 'BootstrapStepDone', {
            step: step.key,
            attempt: step.attempt,
            facts: { notApplicable: true },
          }),
        ],
        { tx },
      );
      return { again: true };
    }
    const envId = randomUUID();
    let adopted: string | undefined;
    let wsId = job.workstation_id as string;
    try {
      const r = await startRunIn(
        ctx,
        tx,
        user,
        { projectId: job.project_id as string, workstationId: wsId } as StartRunRequest,
        { testPlan: plan, keep: true },
        envId,
      );
      wsId = r.wsId;
    } catch (e) {
      const d = e instanceof HttpError ? (e.details as { envId?: string } | undefined) : undefined;
      if (e instanceof HttpError && e.code === 'already_running' && d?.envId) adopted = d.envId;
      else throw e;
    }
    await ensureCopyAddressIn(ctx, tx, {
      orgId: job.org_id as string,
      projectId: job.project_id as string,
      kind: 'starter',
      envId: adopted ?? envId,
      workstationId: wsId,
    });
    await ctx.store.append(
      [ev(job, 'BootstrapStepStarted', { step: step.key, attempt: step.attempt, envId: adopted ?? envId })],
      { tx },
    );
    if (!adopted) afterCommit(tx, () => deliver(ctx, [wsId]));
    return { again: false };
  });
}

async function runServerStep(
  ctx: Ctx,
  tx: Tx,
  job: Row,
  spec: BootstrapSpec,
  user: AuthSession['user'],
  key: BootstrapStepKey,
  steps: StepRow[],
): Promise<BootstrapFacts> {
  const orgId = job.org_id as string;
  const projectId = job.project_id as string;
  if (key === 'project') {
    if (await one(tx, 'SELECT 1 FROM projects WHERE id=$1', [projectId])) return {};
    const input = CreateProjectRequestSchema.parse({
      key: spec.projectKey,
      name: spec.projectName,
      ...(spec.workflowKey ? { workflowKey: spec.workflowKey } : {}),
      ...(spec.commitAs ? { commitAs: spec.commitAs } : {}),
    });
    await createProjectIn(ctx, tx, user, orgId, input, projectId);
    return {};
  }
  if (key === 'crew') {
    const done = await hireCrewIn(ctx, tx, user, { id: orgId }, {
      crewId: spec.crewId,
      projectId,
      workstationId: job.workstation_id as string,
    } as never);
    return { agentIds: done.agentIds };
  }
  // handover: the analyst of the crew writes the first cards
  const crew = steps.find((s) => s.key === 'crew');
  const ids = crew?.facts.agentIds ?? [];
  const ba = ids.length
    ? await one(
        tx,
        `SELECT id FROM agents WHERE id = ANY($1::uuid[]) AND role_key='ba' AND status <> 'retired'`,
        [ids],
      )
    : undefined;
  if (!ba) throw new HttpError(409, 'no_ba', 'the crew has no analyst');
  const cardIds: string[] = [];
  const refs: string[] = [];
  for (const c of spec.firstCards) {
    const r = await baIntakeIn(ctx, tx, orgId, user, { projectId, title: c.title, text: c.description });
    cardIds.push(r.cardId);
    if (r.ref) refs.push(r.ref.slice(0, 40));
  }
  return { cardIds, refs: refs.slice(0, 8) };
}

/** Runs the job until it has to wait for the runner or the test copy, or fails. Safe to call at any time and twice. */
export async function advanceBootstrap(ctx: Ctx, jobId: string): Promise<void> {
  for (let i = 0; i < 20; i++) {
    let out: Outcome;
    try {
      out = await advanceOnce(ctx, jobId);
    } catch (e) {
      // an unexpected error rolled the step back; it fails with the code internal instead of being retried forever
      if (!(e instanceof HttpError)) ctx.log.error({ jobId, err: e }, 'bootstrap step failed unexpectedly');
      await failNext(ctx, jobId, e instanceof HttpError ? e : new HttpError(500, 'internal', 'unexpected'));
      return;
    }
    if (!out.again) return;
  }
}

/** The step that was being run fails with a code (the rolled-back transaction left nothing behind). */
async function failNext(ctx: Ctx, jobId: string, e: HttpError): Promise<void> {
  await withAppendTx(ctx.pool, async (tx) => {
    const job = await one(tx, 'SELECT * FROM bootstrap_jobs WHERE id=$1 FOR UPDATE', [jobId]);
    if (!job) return;
    const step = nextStepOf(await loadSteps(tx, jobId));
    if (!step || step.state !== 'waiting') return;
    const { code, facts } = mapHttp(e, step.key);
    await ctx.store.append(
      [
        ev(job, 'BootstrapStepStarted', { step: step.key, attempt: step.attempt }),
        ev(job, 'BootstrapStepFailed', { step: step.key, attempt: step.attempt, code, facts }),
      ],
      { tx },
    );
  });
}

/** The runner's answer to `bootstrap.step`. A stale answer (old attempt, step not running) is ignored. */
export async function applyBootstrapStepResult(
  ctx: Ctx,
  payload: unknown,
  ok: boolean,
  result: unknown,
  error: unknown,
): Promise<void> {
  const p = BootstrapStepPayloadSchema.safeParse(payload);
  if (!p.success) return;
  const { jobId, step: key, attempt } = p.data;
  const handled = await withAppendTx(ctx.pool, async (tx) => {
    const job = await one(tx, 'SELECT * FROM bootstrap_jobs WHERE id=$1 FOR UPDATE', [jobId]);
    if (!job) return false;
    const step = (await loadSteps(tx, jobId)).find((s) => s.key === key);
    if (!step || step.state !== 'running' || step.attempt !== attempt) return false;
    const parsed = ok ? BootstrapStepResultSchema.safeParse(result) : null;
    if (!ok || !parsed?.success) {
      // The runner's own words stay in the server log, never in the job.
      if (error) ctx.log.warn({ jobId, step: key, error }, 'bootstrap step was refused');
      await ctx.store.append(
        [ev(job, 'BootstrapStepFailed', { step: key, attempt, code: 'internal', facts: {} })],
        { tx },
      );
      return true;
    }
    const r = parsed.data;
    if (!r.ok) {
      await ctx.store.append(
        [ev(job, 'BootstrapStepFailed', { step: key, attempt, code: r.code, facts: r.facts })],
        { tx },
      );
      return true;
    }
    if (r.held) {
      // nothing on the Desk to answer (for example a tool that cannot be fetched here): the step fails so the user
      // gets Try again and Skip instead of a step that waits for ever
      const desk = await toolDeskOf(tx, job.project_id as string, job.workstation_id as string, null);
      if (desk.open === 0) {
        await ctx.store.append(
          [
            ev(job, 'BootstrapStepFailed', {
              step: key,
              attempt,
              code: 'tool_install_failed',
              facts: r.facts.toolId ? { toolId: r.facts.toolId } : {},
            }),
          ],
          { tx },
        );
        return true;
      }
      await ctx.store.append(
        [ev(job, 'BootstrapStepNeedsYou', { step: key, attempt, waitingOnDesk: r.facts.waitingOnDesk ?? 0 })],
        { tx },
      );
      return true;
    }
    if (key === 'repository') {
      const spec = specOf(job);
      if (spec.repository.kind === 'github' || spec.repository.kind === 'local') {
        if (!r.remoteUrl) {
          await ctx.store.append(
            [ev(job, 'BootstrapStepFailed', { step: key, attempt, code: 'internal', facts: {} })],
            { tx },
          );
          return true;
        }
        // The runner made the repository (it answered with its address): a failure to add it to the project says so,
        // and Try again is safe (the runner answers the same request from its record, no second repository). The
        // savepoint undoes a half-done add, and any error fails the step instead of leaving it running.
        await tx.query('SAVEPOINT bootstrap_repo_row');
        try {
          await ensureRepoRow(
            ctx,
            tx,
            job,
            { name: repoNameOf(spec), remoteUrl: r.remoteUrl },
            spec.repository.kind === 'local',
          );
          await tx.query('RELEASE SAVEPOINT bootstrap_repo_row');
        } catch (e) {
          await tx.query('ROLLBACK TO SAVEPOINT bootstrap_repo_row');
          if (e instanceof HttpError) {
            ctx.log.warn(
              { jobId, code: e.code },
              'bootstrap repository was made but not added to the project',
            );
          } else {
            ctx.log.error({ jobId, err: e }, 'bootstrap repository was made but not added to the project');
          }
          const facts: BootstrapFacts = {};
          if (r.facts.repoFullName) facts.repoFullName = r.facts.repoFullName;
          if (e instanceof HttpError) facts.httpCode = e.code.slice(0, 40);
          await ctx.store.append(
            [ev(job, 'BootstrapStepFailed', { step: key, attempt, code: 'created_not_added', facts })],
            { tx },
          );
          return true;
        }
      }
    }
    await ctx.store.append(
      [ev(job, 'BootstrapStepDone', { step: key, attempt, facts: BootstrapFactsSchema.parse(r.facts) })],
      {
        tx,
      },
    );
    // The environment is prepared once the first version is saved (or, with no first version to make, once the code is here).
    const after = await loadSteps(tx, jobId);
    const commit = after.find((s) => s.key === 'commit');
    const ready =
      key === 'commit' || (key === 'repository' && (commit?.state === 'skipped' || commit?.state === 'done'));
    if (ready) {
      const events = await environmentRequestEvents(
        ctx,
        tx,
        job.project_id as string,
        job.workstation_id as string,
        'bootstrap',
      );
      if (events.length) await ctx.store.append(events, { tx });
    }
    return true;
  });
  if (handled) await advanceBootstrap(ctx, jobId);
}

/** Try again: only from failed. The step goes back to waiting with a new attempt, and the job carries on by itself. */
/**
 * Retry after `tools_declined`: the computer forgets the declined (or unanswered) tools of this project first, so the
 * re-sent step asks again instead of finding the old decline. Only to a runner with the tool manager; sent before the
 * step itself (same transaction, queued in order).
 */
async function askToolsAgainIn(tx: Tx, job: Row, key: BootstrapStepKey): Promise<void> {
  if (key !== 'tools' || !job.workstation_id || !job.project_id) return;
  const row = await one(
    tx,
    'SELECT error_code, started_at FROM bootstrap_steps WHERE job_id=$1 AND step=$2',
    [job.id, key],
  );
  if (row?.error_code !== 'tools_declined') return;
  if (!(await runnerHasToolManager(tx, job.workstation_id as string))) return;
  const declined = await rows<{ tool_id: string }>(
    tx,
    `SELECT DISTINCT data->>'toolId' AS tool_id FROM desk_items
      WHERE kind='tool' AND project_id=$1 AND data->>'workstationId' = $2 AND status <> 'open'
        AND answer_option IS DISTINCT FROM 'approved' AND data->>'toolId' IS NOT NULL
        AND ($3::timestamptz IS NULL OR answered_at >= $3::timestamptz)`,
    [job.project_id, job.workstation_id, row.started_at ?? null],
  );
  for (const t of declined)
    await enqueueRunnerCommand(tx, job.workstation_id as string, 'tool.retry', {
      toolId: t.tool_id,
      projectId: job.project_id as string,
    });
}

export async function retryStep(
  ctx: Ctx,
  userId: string,
  jobId: string,
  key: BootstrapStepKey,
): Promise<boolean> {
  const ok = await withAppendTx(ctx.pool, async (tx) => {
    const job = await one(tx, 'SELECT * FROM bootstrap_jobs WHERE id=$1 FOR UPDATE', [jobId]);
    if (!job) return false;
    const step = (await loadSteps(tx, jobId)).find((s) => s.key === key);
    if (!step || step.state !== 'failed') return false;
    await askToolsAgainIn(tx, job, key);
    await ctx.store.append(
      [ev(job, 'BootstrapStepRetried', { step: key, attempt: step.attempt + 1, by: userId })],
      { tx },
    );
    return true;
  });
  if (ok) await advanceBootstrap(ctx, jobId);
  return ok;
}

export async function skipStep(
  ctx: Ctx,
  userId: string,
  jobId: string,
  key: BootstrapStepKey,
): Promise<boolean> {
  const ok = await withAppendTx(ctx.pool, async (tx) => {
    const job = await one(tx, 'SELECT * FROM bootstrap_jobs WHERE id=$1 FOR UPDATE', [jobId]);
    if (!job) return false;
    const step = (await loadSteps(tx, jobId)).find((s) => s.key === key);
    if (!step || step.state !== 'failed') return false;
    await ctx.store.append([ev(job, 'BootstrapStepSkipped', { step: key, by: userId })], { tx });
    return true;
  });
  if (ok) await advanceBootstrap(ctx, jobId);
  return ok;
}
