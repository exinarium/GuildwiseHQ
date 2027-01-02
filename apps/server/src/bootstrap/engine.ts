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
  type EnvironmentReport,
  nextStepOf,
  normalizeRemoteUrl,
  runPlanForStarter,
  STARTERS,
  STEP_WHERE,
  type StartRunRequest,
  streamId,
  toolsNeededBy,
} from '@aom/shared';
import type { AuthSession } from '../auth/sessions.ts';
import { baIntakeIn } from '../commands/ba-intake.ts';
import { orgScope, userActor } from '../commands/common.ts';
import { hireCrewIn } from '../commands/crews.ts';
import { addRepoIn, createProjectIn } from '../commands/projects.ts';
import { startRunIn } from '../commands/runs.ts';
import { staffProjectIn } from '../commands/staffing-plan.ts';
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
  /** The environment check (`env.ensure` request id) the test copy waits for before it starts. */
  envCheckId: string | null;
  /** The exact Desk item the test copy waits for. */
  waitingFor: WaitingFor | null;
}

export interface WaitingFor {
  deskItemId: string;
  toolId?: string;
  toolVersion?: string;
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
    envCheckId: (s.env_check_id as string | null) ?? null,
    waitingFor: (s.waiting_for as WaitingFor | null) ?? null,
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
): Promise<{ open: number; declined: boolean; declinedToolIds: string[] }> {
  const r = await one(
    db,
    `SELECT count(*) FILTER (WHERE status='open')::int AS open,
            count(*) FILTER (WHERE status <> 'open' AND answer_option IS DISTINCT FROM 'approved'
                               AND ($3::timestamptz IS NULL OR answered_at >= $3::timestamptz))::int AS declined,
            COALESCE(array_agg(DISTINCT data->>'toolId') FILTER (WHERE status <> 'open' AND answer_option IS DISTINCT FROM 'approved'
                               AND ($3::timestamptz IS NULL OR answered_at >= $3::timestamptz) AND data->>'toolId' IS NOT NULL), '{}') AS declined_ids
       FROM desk_items
      WHERE kind='tool' AND project_id=$1 AND data->>'workstationId' = $2`,
    [projectId, workstationId, since],
  );
  return {
    open: (r?.open as number) ?? 0,
    declined: ((r?.declined as number) ?? 0) > 0,
    declinedToolIds: ((r?.declined_ids as string[] | null) ?? []).slice(0, 20),
  };
}

/** The plan makes a starter: its tools are needed to make it, so a Not now to one stops the setup (same rule as the page). */
export const toolRequiredByStarter = (spec: BootstrapSpec): boolean => toolsNeededBy(spec) !== undefined;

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
    const plan = await testCopyPlanOf(tx, job);
    // the computer has not yet reported its clone: the pass looks again
    if (plan === 'no_clone') return { again: false };
    if (!plan) {
      // nothing to start: the environment is still prepared once, as after any first version
      const env = await environmentRequestEvents(
        ctx,
        tx,
        job.project_id as string,
        job.workstation_id as string,
        'bootstrap',
      );
      await ctx.store.append(
        [
          ...env,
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
    // the test copy waits for its own environment check: run.start goes only after it ended ready
    const check = await environmentRequestEvents(
      ctx,
      tx,
      job.project_id as string,
      job.workstation_id as string,
      'bootstrap_testcopy',
    );
    const requestId = requestIdOf(check);
    if (requestId) {
      await ctx.store.append(
        [
          ...check,
          ev(job, 'BootstrapStepStarted', { step: step.key, attempt: step.attempt, envCheckId: requestId }),
        ],
        { tx },
      );
      afterCommit(tx, () => deliver(ctx, [job.workstation_id as string]));
      return { again: false };
    }
    // no check can be sent (a runner too old for it is never held back): the copy starts as before
    await startTestCopyIn(ctx, tx, job, step, user, plan);
    return { again: false };
  });
}

type TestCopyPlan = NonNullable<ReturnType<typeof runPlanForStarter>>;

/** The test copy's run plan; `no_clone` while the computer has not reported its clone, null when nothing is started. */
async function testCopyPlanOf(tx: Tx, job: Row): Promise<TestCopyPlan | null | 'no_clone'> {
  const spec = specOf(job);
  const repo = await one(
    tx,
    `SELECT pr.id, pr.name FROM project_repos pr
       JOIN workstation_repos wr ON wr.project_repo_id = pr.id AND wr.workstation_id = $2
      WHERE pr.project_id=$1 AND pr.removed_at IS NULL ORDER BY pr.name, pr.id LIMIT 1`,
    [job.project_id, job.workstation_id],
  );
  if (!repo) return 'no_clone';
  const starter = STARTERS.find((s) => s.id === spec.starter.id);
  return starter ? runPlanForStarter(starter, repo.id as string, repoNameOf(spec)) : null;
}

/** The request id of the `env.ensure` the events queued, if they queued one. */
const requestIdOf = (events: AppendInput[]): string | undefined => {
  const e = events.find((x) => x.event.type === 'EnvironmentPrepareRequested');
  return (e?.event.payload as { requestId?: string } | undefined)?.requestId;
};

/** Starts the setup's test copy (`run.start`), or adopts the one already running. */
async function startTestCopyIn(
  ctx: Ctx,
  tx: Tx,
  job: Row,
  step: Pick<StepRow, 'key' | 'attempt'>,
  user: AuthSession['user'],
  plan: TestCopyPlan,
): Promise<void> {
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
}

/** How long a `needs_access` answer with no tool question on the Desk waits for one to arrive before the step fails. */
export const NEEDS_ACCESS_GRACE_MS = 60_000;

/**
 * The answer to the environment check a setup test copy waits for (called in the transaction of the answer). Ready
 * starts the copy; a tool question on the Desk makes it wait for that exact item; a no, a failure or a question with
 * nothing to answer fails the step with its reason. Any other check (stale, or not the one the step waits for) is left
 * alone. Returns the job id when the step moved.
 *
 * `denied` is set when the check was answered by a hold on the computer that was not approved: a no (`denied`) or a hold
 * that ran out of its 24 hours (`expired`). That answer carries no report, so it never starts the copy.
 */
export async function bootstrapEnvChecked(
  ctx: Ctx,
  tx: Tx,
  projectId: string,
  workstationId: string,
  requestId: string,
  report: Pick<EnvironmentReport, 'state'>,
  opts: { denied?: 'denied' | 'expired' } = {},
): Promise<string | null> {
  const found = await one(
    tx,
    `SELECT j.id FROM bootstrap_jobs j JOIN bootstrap_steps s ON s.job_id = j.id AND s.step = 'testcopy'
      WHERE j.project_id=$1 AND j.workstation_id=$2 AND j.state='running'
        AND s.state='running' AND s.env_id IS NULL AND s.env_check_id=$3
      LIMIT 1`,
    [projectId, workstationId, requestId],
  );
  if (!found) return null;
  const job = await one(tx, 'SELECT * FROM bootstrap_jobs WHERE id=$1 FOR UPDATE', [found.id]);
  if (!job) return null;
  const step = (await loadSteps(tx, job.id as string)).find((s) => s.key === 'testcopy');
  if (!step || step.state !== 'running' || step.envId || step.envCheckId !== requestId) return null;
  const fail = (code: BootstrapErrorCode, facts: BootstrapFacts) =>
    ctx.store.append(
      [ev(job, 'BootstrapStepFailed', { step: step.key, attempt: step.attempt, code, facts })],
      {
        tx,
      },
    );
  if (opts.denied) {
    // a no skips the test copy and the setup goes on; an answer that ran out of its time is a failure to try again
    if (opts.denied === 'expired') await fail('env_approval_expired', {});
    else await ctx.store.append(testCopyDeclinedEvents(job, []), { tx });
    return job.id as string;
  }
  if (report.state === 'ready') {
    const plan = await testCopyPlanOf(tx, job);
    if (!plan || plan === 'no_clone') {
      await fail('start_failed', {});
      return job.id as string;
    }
    try {
      await startTestCopyIn(ctx, tx, job, step, await userOf(tx, job.started_by as string), plan);
    } catch (e) {
      if (!(e instanceof HttpError)) throw e;
      const { code, facts } = mapHttp(e, step.key);
      await fail(code, facts);
    }
    return job.id as string;
  }
  if (report.state === 'needs_access') {
    const open = await rows(
      tx,
      `SELECT id, data FROM desk_items
        WHERE kind='tool' AND status='open' AND project_id=$1 AND data->>'workstationId' = $2
        ORDER BY created_at DESC`,
      [projectId, workstationId],
    );
    const item = open[0];
    if (item) {
      const d = (item.data ?? {}) as { toolId?: string; toolVersion?: string };
      await ctx.store.append(
        [
          ev(job, 'BootstrapStepNeedsYou', {
            step: step.key,
            attempt: step.attempt,
            waitingOnDesk: open.length,
            deskItemId: item.id,
            ...(typeof d.toolId === 'string' ? { toolId: d.toolId.slice(0, 60) } : {}),
            ...(typeof d.toolVersion === 'string' ? { toolVersion: d.toolVersion.slice(0, 40) } : {}),
          }),
        ],
        { tx },
      );
      return job.id as string;
    }
    const declined = await lastDeclinedTool(tx, projectId, workstationId, await stepStartedAt(tx, job));
    if (declined) {
      await ctx.store.append(testCopyDeclinedEvents(job, declined.toolId ? [declined.toolId] : []), {
        tx,
      });
      return job.id as string;
    }
    // Nothing to approve on the Desk. The tool question may still be on its way (the check and the question travel
    // apart), so the step waits a short grace; after it the step fails with what the computer reported as missing.
    const answered = await one(
      tx,
      'SELECT updated_at FROM project_environments WHERE project_id=$1 AND workstation_id=$2',
      [projectId, workstationId],
    );
    const answeredAt = answered ? new Date(answered.updated_at as Date).getTime() : 0;
    if (ctx.clock.now().getTime() - answeredAt < NEEDS_ACCESS_GRACE_MS) return null;
    await fail('env_needs_access', {});
    return job.id as string;
  }
  if (report.state === 'preparing') return null;
  await fail('env_not_ready', {});
  return job.id as string;
}

async function stepStartedAt(tx: Tx, job: Row): Promise<Date | null> {
  const r = await one(tx, `SELECT started_at FROM bootstrap_steps WHERE job_id=$1 AND step='testcopy'`, [
    job.id,
  ]);
  return (r?.started_at as Date | null) ?? null;
}

/** The newest tool question of the project on the computer answered with no (or not answered) since `since`. */
async function lastDeclinedTool(
  tx: Tx,
  projectId: string,
  workstationId: string,
  since: Date | null,
): Promise<BootstrapFacts | null> {
  const r = await one(
    tx,
    `SELECT data FROM desk_items
      WHERE kind='tool' AND project_id=$1 AND data->>'workstationId' = $2 AND status <> 'open'
        AND answer_option IS DISTINCT FROM 'approved'
        AND ($3::timestamptz IS NULL OR answered_at >= $3::timestamptz)
      ORDER BY answered_at DESC NULLS LAST LIMIT 1`,
    [projectId, workstationId, since],
  );
  if (!r) return null;
  return toolFacts(r.data);
}

const toolFacts = (data: unknown): BootstrapFacts => {
  const d = (data ?? {}) as { toolId?: unknown; toolVersion?: unknown };
  return {
    ...(typeof d.toolId === 'string' ? { toolId: d.toolId.slice(0, 60) } : {}),
    ...(typeof d.toolVersion === 'string' ? { toolVersion: d.toolVersion.slice(0, 40) } : {}),
  };
};

/**
 * A Not now to what the setup's test copy needs (a tool, or preparing the environment): the test copy is skipped with
 * the reason, so the setup goes on to Ready and names what is missing. The one place that decides it.
 */
export function testCopyDeclinedEvents(job: Row, toolIds: readonly string[]): AppendInput[] {
  return [
    ev(job, 'BootstrapStepSkipped', {
      step: 'testcopy',
      by: job.started_by as string,
      reason: 'declined',
      ...(toolIds.length ? { toolIds: toolIds.map((t) => t.slice(0, 60)).slice(0, 20) } : {}),
    }),
  ];
}

/**
 * A no on the Desk (or on the computer) to the tool a setup test copy waits for skips that step (see
 * `testCopyDeclinedEvents`). A yes needs nothing here: the check that follows it becomes the one the step waits for.
 */
export async function testCopyToolDeclinedIn(ctx: Ctx, tx: Tx, item: Row): Promise<void> {
  const d = (item.data ?? {}) as { workstationId?: string };
  if (!item.project_id || !d.workstationId) return;
  const waiting = await rows(
    tx,
    `SELECT j.id FROM bootstrap_jobs j JOIN bootstrap_steps s ON s.job_id = j.id AND s.step = 'testcopy'
      WHERE j.project_id=$1 AND j.workstation_id=$2 AND j.state='running' AND s.state='running'
        AND s.env_id IS NULL AND (s.waiting_for->>'deskItemId' = $3 OR s.waiting_on_desk IS NOT NULL)`,
    [item.project_id, d.workstationId, item.id],
  );
  for (const w of waiting) {
    const job = await one(tx, 'SELECT * FROM bootstrap_jobs WHERE id=$1 FOR UPDATE', [w.id]);
    const step = job ? (await loadSteps(tx, job.id as string)).find((s) => s.key === 'testcopy') : undefined;
    if (!job || !step || step.state !== 'running') continue;
    const toolId = toolFacts(item.data).toolId;
    await ctx.store.append(testCopyDeclinedEvents(job, toolId ? [toolId] : []), { tx });
    afterCommit(tx, () => ctx.services.dispatcher.trigger());
  }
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
    // the owner's counts per role: people already in the organization first, new hires for the rest
    if (spec.crewRoles && spec.crewRoles.length > 0) {
      const staffed = await staffProjectIn(
        ctx,
        tx,
        user,
        { id: orgId },
        {
          projectId,
          workstationId: job.workstation_id as string,
          roles: spec.crewRoles,
        },
      );
      return { agentIds: staffed.agentIds, reusedAgentIds: staffed.reusedAgentIds };
    }
    // a job started before the counts: the preset crew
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
    // the test copy sends its own check and waits for it; only without a test copy is the check sent here
    const testcopy = after.find((s) => s.key === 'testcopy');
    if (ready && testcopy?.state === 'skipped') {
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
 * Retry after `tools_declined` (or the test copy's `env_tool_declined`): the computer forgets the declined (or unanswered) tools of this project first, so the
 * re-sent step asks again instead of finding the old decline. Only to a runner with the tool manager; sent before the
 * step itself (same transaction, queued in order).
 */
async function askToolsAgainIn(tx: Tx, job: Row, key: BootstrapStepKey): Promise<void> {
  if ((key !== 'tools' && key !== 'testcopy') || !job.workstation_id || !job.project_id) return;
  const row = await one(
    tx,
    'SELECT error_code, started_at FROM bootstrap_steps WHERE job_id=$1 AND step=$2',
    [job.id, key],
  );
  if (row?.error_code !== (key === 'tools' ? 'tools_declined' : 'env_tool_declined')) return;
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
