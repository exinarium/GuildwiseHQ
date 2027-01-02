import {
  BOOTSTRAP_STEPS,
  BOOTSTRAP_WORDS,
  type BootstrapErrorCode,
  type BootstrapFacts,
  type BootstrapJobDto,
  type BootstrapStepDto,
  canRetry,
  canSkip,
  devopsNameOr,
  EnvironmentReportSchema,
  failureText,
  jobStateOf,
  nextStepOf,
  stepSubtitle,
  stepTitle,
  toolName,
  toolsNeededBy,
} from '@aom/shared';
import { devopsAgentOn } from '../commands/devops.ts';
import type { Ctx } from '../context.ts';
import { iso, one, type Queryable, type Row, rows } from '../db/sql.ts';
import { devopsHelpOf, latestBootstrapRequests } from './devops-help.ts';
import { loadSteps, repoNameOf, specOf } from './engine.ts';
import { envCheckHoldOf } from './env-gate.ts';
import { jobToolItems, setupQuestionsOf, upFrontLines } from './questions.ts';

/**
 * The job as the web app reads it. Every sentence comes from the shared words file. With `viewerId` (the job's own read)
 * it also carries the Desk items the setup waits on, as that person sees them, and the "Before we start" lines.
 */
export async function jobDto(
  ctx: Ctx,
  db: Queryable,
  job: Row,
  opts: { viewerId?: string } = {},
): Promise<BootstrapJobDto> {
  const spec = specOf(job);
  const stepRows = await rows(db, 'SELECT * FROM bootstrap_steps WHERE job_id=$1 ORDER BY position', [
    job.id,
  ]);
  const parsed = await loadSteps(db, job.id as string);
  const ws = await one(db, 'SELECT name FROM workstations WHERE id=$1', [job.workstation_id]);
  const computer = (ws?.name as string | undefined) ?? 'this computer';
  const project = await one(db, 'SELECT key, name FROM projects WHERE id=$1', [job.project_id]);
  const crewIds = parsed.find((s) => s.key === 'crew')?.facts.agentIds ?? [];
  const crew = crewIds.length
    ? await rows<{ id: string; name: string; role_key: string }>(
        db,
        'SELECT id, name, role_key FROM agents WHERE id = ANY($1::uuid[])',
        [crewIds],
      )
    : [];
  const ordered = crewIds.map((id) => crew.find((c) => c.id === id)).filter(Boolean) as typeof crew;
  const ba = ordered.find((c) => c.role_key === 'ba')?.name;
  const online = ctx.services.runners.isOnline(job.workstation_id as string);
  const slug = repoNameOf(spec);
  // the organization's own engineer only, the same rule the ask route files the request under
  const devopsAgent = await devopsAgentOn(db, job.workstation_id as string, job.org_id as string, {
    strict: true,
  });
  const devopsName = devopsAgent?.name ?? null;
  const devops = devopsNameOr(devopsName);
  const asked = await latestBootstrapRequests(db, job.id as string);
  const copy = await testCopyDetails(db, job, parsed);
  const questions =
    opts.viewerId && job.state === 'running'
      ? await setupQuestionsOf(db, job.id as string, opts.viewerId, ctx.services.runners)
      : [];
  const current = nextStepOf(parsed);
  const toolItems = await jobToolItems(db, job);
  const labelOf = (data: unknown): string => {
    const d = (data ?? {}) as { toolId?: unknown; toolLabel?: unknown };
    return typeof d.toolLabel === 'string'
      ? d.toolLabel
      : toolName(spec, typeof d.toolId === 'string' ? d.toolId : undefined);
  };
  const steps: BootstrapStepDto[] = BOOTSTRAP_STEPS.map((key, i) => {
    const r = stepRows[i] as Row;
    const p = parsed[i]!;
    const state = r.state as BootstrapStepDto['state'];
    const facts = (r.facts ?? {}) as BootstrapFacts;
    const notApplicable = facts.notApplicable === true && state === 'skipped';
    const errCode = r.error_code as BootstrapErrorCode | null;
    const errFacts = (r.error_facts ?? {}) as BootstrapFacts;
    const text = errCode ? failureText(errCode, errFacts, spec, computer, devops) : null;
    const dto: BootstrapStepDto = {
      key,
      position: i + 1,
      state,
      attempt: r.attempt as number,
      title: stepTitle(key, spec, computer, ba),
      subtitle: stepSubtitle(key, spec, {
        computer,
        facts,
        crewNames: ordered.map((c) => c.name),
        ...(ba ? { ba } : {}),
        slug,
      }),
      mono: key === 'starter',
      notApplicable,
      canRetry: canRetry({ state }),
      canSkip: canSkip({ key, state }),
      questionIds: current?.key === key ? questions.map((q) => q.id) : [],
      updatedAt: iso(r.updated_at as Date) ?? '',
    };
    if (facts.declined) {
      const ids = facts.declinedToolIds ?? [];
      dto.without = [
        ...ids.map((t) => toolName(spec, t)),
        ...(key === 'testcopy' ? [BOOTSTRAP_WORDS.missingTestCopy] : []),
      ];
    }
    if (state === 'running' && !dto.questionIds?.length && r.started_at) {
      // a yes to a tool since this step's turn began (the step is sent again after the yes, so not its own start), and
      // nothing left to answer: it is being installed
      const started = stepTurnBegan(stepRows.slice(0, i), job);
      const yes = toolItems.find(
        (i) =>
          i.status !== 'open' &&
          i.answer_option === 'approved' &&
          i.answered_at &&
          new Date(i.answered_at as Date).getTime() >= started,
      );
      if (yes && !toolItems.some((i) => i.status === 'open'))
        dto.progress = BOOTSTRAP_WORDS.progressInstalling(labelOf(yes.data), computer);
    }
    const help = devopsHelpOf(asked.get(key), (r.error_at as Date | null) ?? null, devops);
    if (help) dto.devopsHelp = help;
    dto.canAskDevops = state === 'failed' && devopsName !== null && help?.state !== 'open';
    if (canSkip({ key, state }))
      dto.skipLabel = key === 'tools' ? BOOTSTRAP_WORDS.skipTools : BOOTSTRAP_WORDS.skipTestCopy;
    if (state === 'failed' && errCode && text) {
      dto.error = { code: errCode, ...text };
      if (key === 'testcopy' && copy.output) dto.error.output = copy.output;
      if (key === 'testcopy' && copy.openDeskItemId) dto.error.deskItemId = copy.openDeskItemId;
    }
    if (errCode && r.error_at) dto.lastError = { code: errCode, at: iso(r.error_at as Date) ?? '' };
    if (notApplicable) dto.note = BOOTSTRAP_WORDS.notNeeded;
    else if (state === 'skipped') dto.note = BOOTSTRAP_WORDS.skipped(key);
    const checking = key === 'testcopy' && state === 'running' && !p.envId && !!p.envCheckId;
    if (state === 'running' && key === 'testcopy' && p.waitingFor && !p.envId) {
      const w = p.waitingFor;
      dto.needsYou = {
        kind: 'desk',
        count: p.waitingOnDesk ?? 1,
        deskItemId: w.deskItemId,
        text: BOOTSTRAP_WORDS.waitingForYes(
          w.toolId ? toolName(spec, w.toolId) : (copy.waitingLabel ?? 'a tool'),
          w.toolVersion ?? '',
          computer,
        ),
      };
    } else if (state === 'running' && p.waitingOnDesk)
      dto.needsYou = { kind: 'desk', count: p.waitingOnDesk };
    else if (key === 'testcopy' && state === 'running' && copy.held) {
      // the computer holds the check until a person says yes on the Desk; the copy then starts by itself
      dto.needsYou = {
        kind: 'desk',
        count: 1,
        ...(copy.held.deskItemId ? { deskItemId: copy.held.deskItemId } : {}),
        text: BOOTSTRAP_WORDS.waitingForCopyYes(computer),
      };
    } else if (state === 'running' && (STEP_RUNNER.has(key) || checking) && !online)
      dto.needsYou = { kind: 'computer_offline', computer };
    else if (checking) dto.note = BOOTSTRAP_WORDS.checkingTools(computer);
    if (r.started_at) dto.startedAt = iso(r.started_at as Date) ?? '';
    if (r.finished_at) dto.finishedAt = iso(r.finished_at as Date) ?? '';
    return dto;
  });
  const state = jobStateOf(steps);
  const doneCount = steps.filter((s) => s.state === 'done' || s.state === 'skipped').length;
  const repoFacts = parsed.find((s) => s.key === 'repository')?.facts;
  const dtoJob: BootstrapJobDto = {
    id: job.id as string,
    orgId: job.org_id as string,
    projectId: job.project_id as string,
    projectKey: (project?.key as string | undefined) ?? spec.projectKey,
    projectName: (project?.name as string | undefined) ?? spec.projectName,
    state,
    startedAt: iso(job.created_at as Date) ?? '',
    doneCount,
    computer,
    devopsName,
    steps,
  };
  const neededBy = toolsNeededBy(spec);
  if (neededBy) dtoJob.toolsNeededBy = neededBy;
  if (opts.viewerId) {
    dtoJob.questions = questions;
    const lines = await upFrontLines(
      db,
      job,
      spec,
      parsed,
      questions,
      computer,
      dtoJob.projectName,
      neededBy,
    );
    if (lines.length) dtoJob.upFront = { lines };
  }
  if (job.finished_at) dtoJob.finishedAt = iso(job.finished_at as Date) ?? '';
  if (state === 'done') {
    const env = parsed.find((s) => s.key === 'testcopy')?.envId;
    const cards = parsed.find((s) => s.key === 'handover')?.facts.refs ?? [];
    dtoJob.ready = {
      boardPath: `/p/${dtoJob.projectKey}/board`,
      ...(env && steps.find((s) => s.key === 'testcopy')?.state === 'done' ? { testCopyEnvId: env } : {}),
      ...(ba ? { baName: ba } : {}),
      ...(cards[0] ? { firstCardRef: cards[0] } : {}),
      crewNames: ordered.map((c) => c.name),
      builtWith: spec.builtWith.name,
      code:
        repoFacts?.repoFullName ??
        (repoFacts?.localFolder
          ? `On ${computer}`
          : spec.repository.kind === 'none'
            ? 'No code'
            : `On ${computer}`),
      toolsInstalled: parsed.find((s) => s.key === 'tools')?.facts.toolsDone ?? 0,
    };
    const missing = [...new Set(steps.flatMap((s) => s.without ?? []))];
    if (missing.length) dtoJob.ready.missing = missing;
  }
  return dtoJob;
}

const STEP_RUNNER = new Set(['repository', 'tools', 'starter', 'commit']);

/** Where the run's failure text splits into its reason and its output tail (see `applyRunReplayFailed`). */
const OUTPUT_MARK = '\n\nLast output:\n';

/** What the test copy step shows besides its words: why the copy failed, and the tool question that is still open. */
async function testCopyDetails(
  db: Queryable,
  job: Row,
  steps: Awaited<ReturnType<typeof loadSteps>>,
): Promise<{
  output?: { reason: string; lines: string[] };
  openDeskItemId?: string;
  waitingLabel?: string;
  held?: { deskItemId: string | null };
}> {
  const step = steps.find((s) => s.key === 'testcopy');
  if (!step) return {};
  const out: {
    output?: { reason: string; lines: string[] };
    openDeskItemId?: string;
    waitingLabel?: string;
    held?: { deskItemId: string | null };
  } = {};
  if (step.waitingFor) {
    const item = await one(db, 'SELECT data FROM desk_items WHERE id=$1', [step.waitingFor.deskItemId]);
    const label = (item?.data as { toolLabel?: unknown } | undefined)?.toolLabel;
    if (typeof label === 'string') out.waitingLabel = label;
  }
  if (step.state === 'running' && !step.envId && step.envCheckId) {
    const hold = await envCheckHoldOf(db, job.workstation_id as string, step.envCheckId);
    if (hold?.open) out.held = { deskItemId: hold.deskItemId };
  }
  if (step.state !== 'failed') return out;
  if (step.envId) {
    const env = await one(db, 'SELECT last_error FROM run_environments WHERE id=$1', [step.envId]);
    const text = (env?.last_error as string | null) ?? null;
    if (text) out.output = splitOutput(text);
  } else {
    const failed = await one(
      db,
      `SELECT pe.report FROM bootstrap_steps s
         JOIN project_environments pe ON pe.project_id = $2 AND pe.workstation_id = $3
        WHERE s.job_id=$1 AND s.step='testcopy' AND s.error_code='env_needs_access'`,
      [job.id, job.project_id, job.workstation_id],
    );
    const needs = failed ? accessOutputOf(failed.report) : undefined;
    if (needs) out.output = needs;
  }
  const open = await one(
    db,
    `SELECT id FROM desk_items WHERE kind='tool' AND status='open' AND project_id=$1 AND data->>'workstationId' = $2
      ORDER BY created_at DESC LIMIT 1`,
    [job.project_id, job.workstation_id],
  );
  if (open) out.openDeskItemId = open.id as string;
  return out;
}

/** When a step's turn began: the last step before it finished, else when the job started (epoch ms). */
function stepTurnBegan(before: readonly Row[], job: Row): number {
  const times = before
    .map((s) => (s.finished_at ? new Date(s.finished_at as Date).getTime() : 0))
    .filter((t) => t > 0);
  return Math.max(new Date(job.created_at as Date).getTime(), ...times);
}

/**
 * What the computer reported as needing access (each tool with its detail and fix), for a test copy that failed
 * `env_needs_access`: the person sees what is missing, not a bare failure.
 */
export function accessOutputOf(report: unknown): { reason: string; lines: string[] } | undefined {
  const parsed = EnvironmentReportSchema.safeParse(report);
  if (!parsed.success) return undefined;
  const tools = parsed.data.tools.filter((t) => t.status === 'needs_access');
  const lines = tools.length
    ? tools.flatMap((t) => [`${t.tool}: ${t.detail ?? 'needs access'}`, ...(t.fix ? [t.fix] : [])])
    : [parsed.data.summary];
  return { reason: BOOTSTRAP_WORDS.whatIsMissing, lines: lines.map((l) => l.slice(0, 300)).slice(0, 15) };
}

/** The failing step and the last 15 lines of its output, each kept short. */
export function splitOutput(text: string): { reason: string; lines: string[] } {
  const at = text.indexOf(OUTPUT_MARK);
  const reason = (at >= 0 ? text.slice(0, at) : text).trim().slice(0, 300);
  const tail = at >= 0 ? text.slice(at + OUTPUT_MARK.length) : '';
  const lines = tail
    .split('\n')
    .filter((l) => l.trim() !== '')
    .slice(-15)
    .map((l) => l.slice(0, 300));
  return { reason, lines };
}

export async function loadJobDto(
  ctx: Ctx,
  jobId: string,
  opts: { viewerId?: string } = {},
): Promise<BootstrapJobDto | null> {
  const job = await one(ctx.pool, 'SELECT * FROM bootstrap_jobs WHERE id=$1', [jobId]);
  return job ? jobDto(ctx, ctx.pool, job, opts) : null;
}
