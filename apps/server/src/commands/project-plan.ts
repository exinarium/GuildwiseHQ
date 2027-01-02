/**
 * The project plan draft (2.0 B4). Ada drafts the plan on the user's own computer (runner command `project.plan`); the
 * server only keeps the draft, relays the request and checks the result. It makes no model call and stores no git, AI
 * or database sign-in. Nothing is created until "Start the project" (`startFromPlan`, which starts the bootstrap job).
 */
import { randomUUID } from 'node:crypto';
import {
  BOOTSTRAP_CAPABILITY,
  BOOTSTRAP_STEPS,
  BOOTSTRAP_UPLOAD_CAPABILITY,
  CEO_ROLE_KEY,
  canCreateProject,
  freeKey,
  isDirectPlanSource,
  type OrgRole,
  PLAN_KEY_PATTERN,
  type PlanDraftDto,
  type PlanExchange,
  type PlanFailure,
  PlanRunSourceSchema,
  type PlanSource,
  PlanSourceSchema,
  PROJECT_PLAN_CAPABILITY,
  PROJECT_PLAN_STALE_MS,
  PROJECT_PLAN_UPLOAD_CAPABILITY,
  type ProjectPlan,
  type ProjectPlanPayload,
  ProjectPlanRunResultSchema,
  ProjectPlanSchema,
  planFromInspection,
  planFromStarter,
  planTextHasSecret,
  RepoInspectResultSchema,
  STEP_WHERE,
  specFromPlan,
  stepsNotApplicable,
  streamId,
} from '@aom/shared';
import type { AuthSession } from '../auth/sessions.ts';
import { advanceBootstrap } from '../bootstrap/engine.ts';
import type { Ctx } from '../context.ts';
import { exec, iso, one, type Queryable, type Row, rows } from '../db/sql.ts';
import { withAppendTx } from '../db/tx.ts';
import { badRequest, conflict, forbidden, notFound, unprocessable } from '../errors.ts';
import { assertWithinLimit } from '../orgs/limits.ts';
import { ceoName } from '../push/ceo-name.ts';
import { enqueueRunnerCommand } from '../runner-gateway/commands-queue.ts';
import { wsServesOrgSql } from '../simulation/fit.ts';
import { orgScope, userActor } from './common.ts';
import { assertPlanOnSource, checkUploadSource, takeUploadAtStart, uploadRunSource } from './upload-plan.ts';

type User = AuthSession['user'];
export type PlanOrg = { id: string; role: OrgRole | null };

const MAX_QUESTIONS = 5;
export const PLAN_SECRET_MESSAGE = 'Remove the password or key from the text.';

function assertManager(org: PlanOrg): void {
  if (!canCreateProject({ orgRole: org.role }))
    throw forbidden('only the organization Owner and Admins can create projects');
}

export function assertNoSecret(...texts: (string | undefined)[]): void {
  if (texts.some((t) => t && planTextHasSecret(t))) throw unprocessable('plan_secret', PLAN_SECRET_MESSAGE);
}

// every kind is listed, so a new kind cannot skip the secret check; a repository is an id (its address was checked when
// the inspection was made)
const sourceTexts = (s: PlanSource): (string | undefined)[] =>
  s.kind === 'sentence' || s.kind === 'starting_point' || s.kind === 'upload'
    ? [s.text]
    : s.kind === 'starter'
      ? [s.starterId]
      : [];

/** The caller's active computers that work for the organization, most recently seen first. */
export async function userComputers(
  db: Queryable,
  userId: string,
  orgId: string,
): Promise<{ id: string; name: string }[]> {
  return rows<{ id: string; name: string }>(
    db,
    `SELECT w.id, w.name FROM workstations w
      WHERE w.user_id=$1 AND w.status='active' AND ${wsServesOrgSql('w', '$2::uuid')}
      ORDER BY w.last_seen_at DESC NULLS LAST, w.paired_at DESC`,
    [userId, orgId],
  );
}

async function loadOpen(db: Queryable, userId: string, orgId: string, lock = false): Promise<Row | null> {
  return oneOrNull(
    db,
    `SELECT * FROM project_plan_drafts WHERE org_id=$1 AND user_id=$2 AND state <> 'started'
      ORDER BY created_at DESC LIMIT 1 ${lock ? 'FOR UPDATE' : ''}`,
    [orgId, userId],
  );
}

const oneOrNull = async (db: Queryable, text: string, params: unknown[]): Promise<Row | null> =>
  (await one(db, text, params)) ?? null;

async function takenKeys(db: Queryable, orgId: string): Promise<string[]> {
  return (await rows<{ key: string }>(db, 'SELECT key FROM projects WHERE org_id=$1', [orgId])).map(
    (r) => r.key,
  );
}

async function setFailed(db: Queryable, id: string, failure: PlanFailure): Promise<void> {
  await exec(
    db,
    `UPDATE project_plan_drafts SET state='failed', failure=$2, phase=NULL, version=version+1, updated_at=now()
      WHERE id=$1`,
    [id, failure],
  );
}

/**
 * The plan for a repository the runner already read: Built with, Code lives in and the tools come from the inspection,
 * filled in by code. Ada and the model are not involved, and nothing is sent to the computer.
 */
async function planFromRepository(
  db: Queryable,
  user: User,
  org: PlanOrg,
  inspectionId: string,
): Promise<{ plan: ProjectPlan; workstationId: string }> {
  const r = await one(db, 'SELECT * FROM repo_inspections WHERE id=$1 AND org_id=$2 AND user_id=$3', [
    inspectionId,
    org.id,
    user.id,
  ]);
  if (!r) throw notFound('inspection not found');
  const result = RepoInspectResultSchema.safeParse(r.result);
  if (r.state !== 'done' || !result.success || !result.data.ok)
    throw conflict('inspection_not_ready', 'the repository has not been read yet');
  const computers = await userComputers(db, user.id, org.id);
  const ws = computers.find((c) => c.id === r.workstation_id);
  if (!ws) throw conflict('no_computer', 'connect a computer first');
  const built = planFromInspection({
    result: result.data,
    remote: (r.remote_url_normalized as string | null) ?? null,
    workstationId: ws.id,
    takenKeys: await takenKeys(db, org.id),
  });
  if (!built.ok) throw unprocessable('bad_inspection', built.reason);
  return { plan: built.plan, workstationId: ws.id };
}

/** Builds the plan for a source that needs no model (repository, starter); nothing is sent to the computer. */
async function directPlan(
  db: Queryable,
  user: User,
  org: PlanOrg,
  source: Extract<PlanSource, { kind: 'repository' | 'starter' }>,
  wantWs?: string | null,
): Promise<{ plan: ProjectPlan; workstationId: string }> {
  if (source.kind === 'repository') return planFromRepository(db, user, org, source.inspectionId);
  const computers = await userComputers(db, user.id, org.id);
  const ws = (wantWs ? computers.find((c) => c.id === wantWs) : undefined) ?? computers[0];
  if (!ws) throw conflict('no_computer', 'connect a computer first');
  const built = planFromStarter({
    starterId: source.starterId,
    workstationId: ws.id,
    takenKeys: await takenKeys(db, org.id),
    repoOwner: null,
  });
  if (!built.ok) throw badRequest('unknown_starter', built.reason);
  return { plan: built.plan, workstationId: ws.id };
}

/** Queues `project.plan` for the draft's computer, or marks the draft failed (offline, outdated, Ada paused). */
async function sendPlanRequest(ctx: Ctx, db: Queryable, draft: Row): Promise<void> {
  const ws = draft.workstation_id as string | null;
  const org = draft.org_id as string;
  const ada = await one<{ id: string; name: string; runtime: string; model: string; status: string }>(
    db,
    `SELECT id, name, runtime, model, status FROM agents WHERE org_id=$1 AND role_key=$2 AND status <> 'retired'
      ORDER BY hired_at LIMIT 1`,
    [org, CEO_ROLE_KEY],
  );
  const attempt = (draft.attempt as number) + 1;
  const requestId = randomUUID();
  await exec(
    db,
    `UPDATE project_plan_drafts SET state='drafting', phase=NULL, failure=NULL, question=NULL, plan=NULL,
       attempt=$2, request_id=$3, command_id=NULL, sent_at=$4, version=version+1, updated_at=now() WHERE id=$1`,
    // sent_at is compared with the server clock when the draft is read, so it is written from the same clock.
    [draft.id, attempt, requestId, ctx.clock.now()],
  );
  if (!ada) return setFailed(db, draft.id as string, 'error');
  if (ada.status === 'paused') return setFailed(db, draft.id as string, 'ada_paused');
  if (!ws || !ctx.services.runners.isOnline(ws)) return setFailed(db, draft.id as string, 'offline');
  const capable = await one(
    db,
    `SELECT 1 FROM workstation_capabilities c WHERE c.workstation_id=$1 AND $2 = ANY(c.capabilities)`,
    [ws, PROJECT_PLAN_CAPABILITY],
  );
  if (!capable) return setFailed(db, draft.id as string, 'outdated');
  const stored = PlanSourceSchema.safeParse(draft.source);
  let source: ProjectPlanPayload['source'];
  let uploadRef: ProjectPlanPayload['uploadRef'];
  if (stored.success && stored.data.kind === 'upload') {
    // A game from an upload: only the facts code counted go to the computer, and only to one that knows them.
    const knows = await one(
      db,
      `SELECT 1 FROM workstation_capabilities c WHERE c.workstation_id=$1 AND $2 = ANY(c.capabilities)`,
      [ws, PROJECT_PLAN_UPLOAD_CAPABILITY],
    );
    if (!knows) return setFailed(db, draft.id as string, 'outdated');
    try {
      ({ source, uploadRef } = await uploadRunSource(db, draft.user_id as string, org, stored.data));
    } catch {
      return setFailed(db, draft.id as string, 'error');
    }
  } else {
    const run = PlanRunSourceSchema.safeParse(draft.source);
    // a source built by code never goes to the computer
    if (!run.success) return setFailed(db, draft.id as string, 'error');
    source = run.data;
  }
  const computer = await one<{ name: string }>(db, 'SELECT name FROM workstations WHERE id=$1', [ws]);
  const payload: ProjectPlanPayload = {
    requestId,
    draftId: draft.id as string,
    attempt,
    ada: { agentId: ada.id, name: ada.name, runtime: ada.runtime, model: ada.model },
    source,
    exchanges: draft.exchanges as PlanExchange[],
    facts: {
      workstationId: ws,
      computerName: computer?.name ?? 'this computer',
      repoOwner: null,
      takenKeys: await takenKeys(db, org),
      seats: null,
    },
    ...(uploadRef ? { uploadRef } : {}),
  };
  const commandId = await enqueueRunnerCommand(
    db,
    ws,
    'project.plan',
    payload as unknown as Record<string, unknown>,
  );
  await exec(db, `UPDATE project_plan_drafts SET command_id=$2, phase='sent' WHERE id=$1`, [
    draft.id,
    commandId,
  ]);
}

/**
 * Sends the queued request to the computer. Called after the transaction commits: delivering inside it would not see
 * the new command, and nothing would send it later.
 */
function deliver(ctx: Ctx, dto: PlanDraftDto): PlanDraftDto {
  const ws = dto.computer?.id;
  if (ws && dto.state === 'drafting')
    void Promise.resolve(ctx.services.gateway.deliverPending(ws)).catch(() => undefined);
  return dto;
}

/** The draft as the web app sees it. A draft stuck in `drafting` past its time becomes `failed/timeout` when read. */
async function toDto(ctx: Ctx, db: Queryable, d: Row): Promise<PlanDraftDto> {
  if (
    d.state === 'drafting' &&
    d.sent_at &&
    ctx.clock.now().getTime() - new Date(d.sent_at).getTime() > PROJECT_PLAN_STALE_MS
  ) {
    await setFailed(db, d.id as string, 'timeout');
    d = (await one(db, 'SELECT * FROM project_plan_drafts WHERE id=$1', [d.id])) ?? d;
  }
  // The queue marks a command 'sent' once it went out on the computer's live connection: the computer has it.
  if (d.state === 'drafting' && d.phase === 'sent' && d.command_id) {
    const c = await one<{ status: string }>(db, 'SELECT status FROM runner_commands WHERE id=$1', [
      d.command_id,
    ]);
    if (c?.status === 'sent') {
      await exec(
        db,
        `UPDATE project_plan_drafts SET phase='received' WHERE id=$1 AND state='drafting' AND phase='sent'`,
        [d.id],
      );
      d = { ...d, phase: 'received' };
    }
  }
  const computers = await userComputers(db, d.user_id as string, d.org_id as string);
  const ws = d.workstation_id as string | null;
  const w = ws
    ? await one<{ id: string; name: string; last_seen_at: Date | null }>(
        db,
        'SELECT id, name, last_seen_at FROM workstations WHERE id=$1',
        [ws],
      )
    : null;
  return {
    id: d.id as string,
    version: d.version as number,
    state: d.state as PlanDraftDto['state'],
    phase: (d.phase as PlanDraftDto['phase']) ?? null,
    source: d.source as PlanSource,
    exchanges: d.exchanges as PlanExchange[],
    question: (d.question as string | null) ?? null,
    plan: (d.plan as ProjectPlan | null) ?? null,
    failure: (d.failure as PlanFailure | null) ?? null,
    computer: w ? { id: w.id, name: w.name } : null,
    computers,
    repoOwner: null,
    offlineSince: d.failure === 'offline' && w ? iso(w.last_seen_at) : null,
    projectId: (d.project_id as string | null) ?? null,
    updatedAt: iso(d.updated_at as Date) ?? new Date(0).toISOString(),
  };
}

export async function getPlanDraft(ctx: Ctx, user: User, org: PlanOrg): Promise<PlanDraftDto | null> {
  const d = await loadOpen(ctx.pool, user.id, org.id);
  return d ? toDto(ctx, ctx.pool, d) : null;
}

async function inTx<T>(ctx: Ctx, fn: (db: Queryable) => Promise<T>): Promise<T> {
  const client = await ctx.pool.connect();
  try {
    await client.query('BEGIN');
    const r = await fn(client);
    await client.query('COMMIT');
    // a request queued in the transaction goes out now that it is committed
    if (r && typeof r === 'object' && 'state' in r && 'computer' in r)
      deliver(ctx, r as unknown as PlanDraftDto);
    return r;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

async function openDraft(db: Queryable, user: User, org: PlanOrg, version?: number): Promise<Row> {
  const d = await loadOpen(db, user.id, org.id, true);
  if (!d) throw notFound('there is no plan draft', 'no_plan_draft');
  if (version !== undefined && d.version !== version)
    throw conflict('plan_changed', 'the plan changed; reload it');
  return d;
}

export async function startPlanDraft(
  ctx: Ctx,
  user: User,
  org: PlanOrg,
  input: { source: PlanSource; workstationId?: string | undefined },
): Promise<PlanDraftDto> {
  assertManager(org);
  assertNoSecret(...sourceTexts(input.source));
  const source = input.source;
  return inTx(ctx, async (db) => {
    if (await loadOpen(db, user.id, org.id, true))
      throw conflict('plan_draft_exists', 'you already have a plan draft');
    if (source.kind === 'upload') await checkUploadSource(db, user.id, org.id, source);
    if (isDirectPlanSource(source)) {
      const { plan, workstationId } = await directPlan(db, user, org, source, input.workstationId);
      const rid = randomUUID();
      await exec(
        db,
        `INSERT INTO project_plan_drafts (id, org_id, user_id, state, source, plan, workstation_id)
         VALUES ($1,$2,$3,'ready',$4,$5,$6)`,
        [rid, org.id, user.id, JSON.stringify(source), JSON.stringify(plan), workstationId],
      );
      return toDto(ctx, db, (await one(db, 'SELECT * FROM project_plan_drafts WHERE id=$1', [rid])) as Row);
    }
    const computers = await userComputers(db, user.id, org.id);
    const ws = input.workstationId ? computers.find((c) => c.id === input.workstationId) : computers[0];
    if (!ws) throw conflict('no_computer', 'connect a computer first');
    const id = randomUUID();
    await exec(
      db,
      `INSERT INTO project_plan_drafts (id, org_id, user_id, state, source, workstation_id)
       VALUES ($1,$2,$3,'drafting',$4,$5)`,
      [id, org.id, user.id, JSON.stringify(input.source), ws.id],
    );
    const d = await one(db, 'SELECT * FROM project_plan_drafts WHERE id=$1', [id]);
    await sendPlanRequest(ctx, db, d as Row);
    return toDto(ctx, db, (await one(db, 'SELECT * FROM project_plan_drafts WHERE id=$1', [id])) as Row);
  });
}

export async function answerPlanQuestion(
  ctx: Ctx,
  user: User,
  org: PlanOrg,
  input: { version: number; answer: string },
): Promise<PlanDraftDto> {
  assertManager(org);
  assertNoSecret(input.answer);
  return inTx(ctx, async (db) => {
    const d = await openDraft(db, user, org, input.version);
    if (d.state !== 'question' || !d.question)
      throw conflict('plan_not_question', `${await ceoName(db, org.id)} did not ask a question`);
    const exchanges = [
      ...(d.exchanges as PlanExchange[]),
      { question: d.question as string, answer: input.answer },
    ];
    if (exchanges.length > MAX_QUESTIONS) throw unprocessable('too_many_questions', 'too many questions');
    await exec(db, 'UPDATE project_plan_drafts SET exchanges=$2 WHERE id=$1', [
      d.id,
      JSON.stringify(exchanges),
    ]);
    await sendPlanRequest(ctx, db, { ...d, exchanges });
    return toDto(ctx, db, (await one(db, 'SELECT * FROM project_plan_drafts WHERE id=$1', [d.id])) as Row);
  });
}

export async function retryPlanDraft(ctx: Ctx, user: User, org: PlanOrg): Promise<PlanDraftDto> {
  assertManager(org);
  return inTx(ctx, async (db) => {
    const d = await openDraft(db, user, org);
    if (d.state !== 'failed') throw conflict('plan_not_failed', 'the plan has not failed');
    const source = PlanSourceSchema.safeParse(d.source);
    if (source.success && isDirectPlanSource(source.data)) {
      const { plan, workstationId } = await directPlan(
        db,
        user,
        org,
        source.data,
        d.workstation_id as string | null,
      );
      await exec(
        db,
        `UPDATE project_plan_drafts SET state='ready', plan=$2, workstation_id=$3, phase=NULL, failure=NULL,
           question=NULL, command_id=NULL, request_id=NULL, version=version+1, updated_at=now() WHERE id=$1`,
        [d.id, JSON.stringify(plan), workstationId],
      );
      return toDto(ctx, db, (await one(db, 'SELECT * FROM project_plan_drafts WHERE id=$1', [d.id])) as Row);
    }
    await sendPlanRequest(ctx, db, d);
    return toDto(ctx, db, (await one(db, 'SELECT * FROM project_plan_drafts WHERE id=$1', [d.id])) as Row);
  });
}

export async function redraftPlan(
  ctx: Ctx,
  user: User,
  org: PlanOrg,
  input: { version: number; source: PlanSource },
): Promise<PlanDraftDto> {
  assertManager(org);
  assertNoSecret(...sourceTexts(input.source));
  const source = input.source;
  return inTx(ctx, async (db) => {
    const d = await openDraft(db, user, org, input.version);
    if (source.kind === 'upload') await checkUploadSource(db, user.id, org.id, source);
    await cancelCommand(db, d);
    if (isDirectPlanSource(source)) {
      const { plan, workstationId } = await directPlan(
        db,
        user,
        org,
        source,
        d.workstation_id as string | null,
      );
      await exec(
        db,
        `UPDATE project_plan_drafts SET source=$2, exchanges='[]', state='ready', plan=$3, workstation_id=$4,
           phase=NULL, failure=NULL, question=NULL, command_id=NULL, request_id=NULL,
           version=version+1, updated_at=now() WHERE id=$1`,
        [d.id, JSON.stringify(source), JSON.stringify(plan), workstationId],
      );
      return toDto(ctx, db, (await one(db, 'SELECT * FROM project_plan_drafts WHERE id=$1', [d.id])) as Row);
    }
    await exec(db, `UPDATE project_plan_drafts SET source=$2, exchanges='[]' WHERE id=$1`, [
      d.id,
      JSON.stringify(input.source),
    ]);
    await sendPlanRequest(ctx, db, { ...d, source: input.source, exchanges: [] });
    return toDto(ctx, db, (await one(db, 'SELECT * FROM project_plan_drafts WHERE id=$1', [d.id])) as Row);
  });
}

/** Checks an edited plan against the type, the rules and the organization (key free, computer the user's own). */
async function checkPlan(
  db: Queryable,
  user: User,
  org: PlanOrg,
  plan: unknown,
  source: unknown,
): Promise<ProjectPlan> {
  const parsed = ProjectPlanSchema.safeParse(plan);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    if (first?.message === 'Remove the password or key from the text.')
      throw unprocessable('plan_secret', PLAN_SECRET_MESSAGE);
    throw badRequest('invalid_plan', first?.message ?? 'the plan is not valid', parsed.error.issues);
  }
  const p = parsed.data;
  assertPlanOnSource(p, source);
  if (await one(db, 'SELECT 1 FROM projects WHERE org_id=$1 AND key=$2', [org.id, p.key]))
    throw conflict('project_key_taken', `project key ${p.key} is already in use`);
  const computers = await userComputers(db, user.id, org.id);
  if (!computers.some((c) => c.id === p.runsOn.workstationId))
    throw badRequest('unknown_computer', 'choose one of your computers');
  return p;
}

export async function editPlanDraft(
  ctx: Ctx,
  user: User,
  org: PlanOrg,
  input: { version: number; plan: unknown },
): Promise<PlanDraftDto> {
  assertManager(org);
  return inTx(ctx, async (db) => {
    const d = await openDraft(db, user, org, input.version);
    if (d.state !== 'ready') throw conflict('plan_not_ready', 'the plan is not ready');
    const p = await checkPlan(db, user, org, input.plan, d.source);
    await exec(
      db,
      `UPDATE project_plan_drafts SET plan=$2, version=version+1, updated_at=now() WHERE id=$1`,
      [d.id, JSON.stringify(p)],
    );
    return toDto(ctx, db, (await one(db, 'SELECT * FROM project_plan_drafts WHERE id=$1', [d.id])) as Row);
  });
}

/** Cancels a queued or delivered planning command and blanks its payload (the sentence does not stay in the queue). */
async function cancelCommand(db: Queryable, d: Row): Promise<void> {
  if (!d.command_id) return;
  await exec(db, `UPDATE runner_commands SET payload='{}'::jsonb WHERE id=$1`, [d.command_id]);
  if (d.state === 'drafting' && d.workstation_id && d.request_id)
    await enqueueRunnerCommand(db, d.workstation_id as string, 'project.plan.cancel', {
      requestId: d.request_id,
    });
}

/** Throws the draft away: the row is deleted and a running request is cancelled. Nothing is left behind. */
export async function discardPlanDraft(ctx: Ctx, user: User, org: PlanOrg): Promise<void> {
  assertManager(org);
  const ws = await inTx(ctx, async (db) => {
    const d = await loadOpen(db, user.id, org.id, true);
    if (!d) return null;
    await cancelCommand(db, d);
    await exec(db, 'DELETE FROM project_plan_drafts WHERE id=$1', [d.id]);
    return d.workstation_id as string | null;
  });
  if (ws) void Promise.resolve(ctx.services.gateway.deliverPending(ws)).catch(() => undefined);
}

/**
 * "Start the project": the hand-over. The final plan is checked again and becomes one bootstrap job (its own eight steps
 * make the project, the code, the tools, the team and the first cards). The draft keeps the new project id, and a
 * second click or a concurrent request answers with the same job.
 */
export async function startFromPlan(
  ctx: Ctx,
  user: User,
  org: PlanOrg,
  input: { version: number },
): Promise<{ projectId: string; jobId: string }> {
  assertManager(org);
  const out = await withAppendTx(ctx.pool, async (tx) => {
    const d = await oneOrNull(
      tx,
      `SELECT * FROM project_plan_drafts WHERE org_id=$1 AND user_id=$2 ORDER BY created_at DESC LIMIT 1 FOR UPDATE`,
      [org.id, user.id],
    );
    if (!d) throw notFound('there is no plan draft', 'no_plan_draft');
    if (d.state === 'started') {
      const job = await one(tx, 'SELECT id, project_id FROM bootstrap_jobs WHERE draft_id=$1', [d.id]);
      if (job && input.version === (d.version as number) - 1)
        return { projectId: job.project_id as string, jobId: job.id as string, fresh: false };
      throw notFound('there is no plan draft', 'no_plan_draft');
    }
    if (d.version !== input.version) throw conflict('plan_changed', 'the plan changed; reload it');
    if (d.state !== 'ready') throw conflict('plan_not_ready', 'the plan is not ready');
    const p = await checkPlan(tx, user, org, d.plan, d.source);
    const jobId = randomUUID();
    const projectId = randomUUID();
    const source = PlanSourceSchema.safeParse(d.source);
    const upload =
      source.success && source.data.kind === 'upload'
        ? await takeUploadAtStart(tx, user.id, org.id, p, source.data, {
            projectId,
            jobId,
            now: ctx.clock.now(),
          })
        : undefined;
    const spec = specFromPlan(p, upload ? { upload } : {});
    await assertWithinLimit(ctx, tx, org.id, 'projects');
    const notApplicable = stepsNotApplicable(spec);
    const needsRunner = BOOTSTRAP_STEPS.some((k) => STEP_WHERE[k] === 'runner' && !notApplicable.includes(k));
    if (needsRunner) {
      const caps = await one(
        tx,
        `SELECT 1 FROM workstation_capabilities c WHERE c.workstation_id=$1 AND $2 = ANY(c.capabilities)`,
        [spec.workstationId, upload ? BOOTSTRAP_UPLOAD_CAPABILITY : BOOTSTRAP_CAPABILITY],
      );
      if (!caps)
        throw conflict('runner_too_old', 'the Guildwise app on that computer is too old: update it first');
    }
    await ctx.store.append(
      [
        {
          streamId: streamId.bootstrap(jobId),
          event: {
            type: 'BootstrapJobStarted',
            payload: {
              jobId,
              orgId: org.id,
              projectId,
              startedBy: user.id,
              workstationId: spec.workstationId,
              draftId: d.id as string,
              spec,
              notApplicable,
            },
          },
          actor: userActor(user.id),
          scope: orgScope(org.id),
        },
      ],
      { tx },
    );
    await exec(
      tx,
      `UPDATE project_plan_drafts SET state='started', project_id=$2, version=version+1, updated_at=now() WHERE id=$1`,
      [d.id, projectId],
    );
    return { projectId, jobId, fresh: true };
  });
  if (out.fresh) await advanceBootstrap(ctx, out.jobId);
  return { projectId: out.projectId, jobId: out.jobId };
}

/** Applies a `project.plan` result. A late result (an older request) is ignored; anything not valid is `bad_output`. */
export async function applyPlanResult(
  ctx: Ctx,
  payload: unknown,
  ok: boolean,
  result: unknown,
): Promise<void> {
  const draftId = (payload as { draftId?: unknown })?.draftId;
  const requestId = (payload as { requestId?: unknown })?.requestId;
  if (typeof draftId !== 'string' || typeof requestId !== 'string') return;
  const d = await one(ctx.pool, 'SELECT * FROM project_plan_drafts WHERE id=$1', [draftId]);
  if (!d || d.state !== 'drafting' || d.request_id !== requestId) return;
  const parsed = ProjectPlanRunResultSchema.safeParse(result);
  if (!ok || !parsed.success || parsed.data.requestId !== requestId) {
    await setFailed(ctx.pool, draftId, ok ? 'bad_output' : 'error');
  } else if (parsed.data.outcome === 'failed') {
    await setFailed(ctx.pool, draftId, parsed.data.code);
  } else if (parsed.data.outcome === 'question') {
    await exec(
      ctx.pool,
      `UPDATE project_plan_drafts SET state='question', question=$2, phase=NULL, version=version+1, updated_at=now()
        WHERE id=$1`,
      [draftId, parsed.data.question],
    );
  } else {
    // the key may have been taken since the request was sent: take the next free one, else the result is not usable
    const plan = { ...parsed.data.plan };
    const key = freeKey(plan.key, await takenKeys(ctx.pool, d.org_id as string));
    const again = key && PLAN_KEY_PATTERN.test(key) ? ProjectPlanSchema.safeParse({ ...plan, key }) : null;
    let onSource = !!again?.success;
    if (again?.success)
      try {
        assertPlanOnSource(again.data, d.source);
      } catch {
        onSource = false;
      }
    if (!again?.success || !onSource) await setFailed(ctx.pool, draftId, 'bad_output');
    else
      await exec(
        ctx.pool,
        `UPDATE project_plan_drafts SET state='ready', plan=$2, phase=NULL, version=version+1, updated_at=now()
          WHERE id=$1`,
        [draftId, JSON.stringify(again.data)],
      );
  }
  if (d.command_id)
    await exec(ctx.pool, `UPDATE runner_commands SET payload='{}'::jsonb WHERE id=$1`, [d.command_id]);
}

/** The computer went offline: its drafts still waiting for Ada fail as `offline`. */
export async function failPlanDraftsOffline(db: Queryable, workstationId: string): Promise<void> {
  await exec(
    db,
    `UPDATE project_plan_drafts SET state='failed', failure='offline', phase=NULL, version=version+1, updated_at=now()
      WHERE workstation_id=$1 AND state='drafting'`,
    [workstationId],
  );
}
