/**
 * The app draft (Describe an app). Ada drafts a form and a journey on the user's own computer (runner command
 * `app.draft`); the server only keeps the draft, relays the request and checks the result again. It makes no model call.
 * Nothing exists outside the draft until "Open in designer" (a normal unpublished designer draft) or "Make it live"
 * (the form, its publication and the journey, in one transaction, with the pressing user's rights).
 */
import { randomUUID } from 'node:crypto';
import {
  APP_DRAFT_CAPABILITY,
  APP_DRAFT_STALE_MS,
  type AppDraft,
  type AppDraftAnswer,
  type AppDraftAnswers,
  type AppDraftDto,
  type AppDraftListItem,
  type AppDraftPayload,
  type AppDraftQuestion,
  AppDraftRunResultSchema,
  type AppDraftState,
  type AppLiveResponse,
  applyAppDraftAnswers,
  CEO_ROLE_KEY,
  type CreateJourneyBody,
  canDescribeApp,
  carryAnswers,
  checkAppDraft,
  getJourneyStep,
  type JourneyDefinition,
  PLAN_QUESTION_PREFIX,
  type PlanExchange,
  type PlanFailure,
} from '@aom/shared';
import type { Who } from '../auth/org-context.ts';
import { loadVisibleProject } from '../authz/scope.ts';
import { enabledWorkflows } from '../catalogue/project-workflows.ts';
import type { Ctx } from '../context.ts';
import { exec, iso, one, type Queryable, type Row, rows } from '../db/sql.ts';
import { type Tx, withAppendTx } from '../db/tx.ts';
import { conflict, forbidden, notFound, unprocessable } from '../errors.ts';
import { enqueueRunnerCommand } from '../runner-gateway/commands-queue.ts';
import { setFormStartTargetIn } from './form-starts.ts';
import { createFormIn } from './forms.ts';
import { assertAuthor, createJourneyIn, validationFor } from './journeys.ts';
import { assertNoSecret, userComputers } from './project-plan.ts';
import { getPublication, publishFormIn } from './public-forms.ts';

const MAX_TWEAKS = 10;
const MAX_EXCHANGES = 10;
const MAX_OPEN_DRAFTS = 10;

function assertManager(who: Who): void {
  if (!canDescribeApp({ orgRole: who.role, projectRole: 'owner' }))
    throw forbidden('only the organization Owner and Admins can describe an app');
}

const answersOf = (d: Row): AppDraftAnswers => (d.answers ?? {}) as AppDraftAnswers;
const draftOf = (d: Row): AppDraft | null => (d.draft as AppDraft | null) ?? null;
const userTexts = (d: Row): string[] => [
  d.description as string,
  ...(d.tweaks as string[]),
  ...(d.exchanges as PlanExchange[]).map((e) => e.answer),
];

async function setFailed(db: Queryable, id: string, failure: PlanFailure): Promise<void> {
  await exec(
    db,
    `UPDATE app_drafts SET state='failed', failure=$2, phase=NULL, version=version+1, updated_at=now() WHERE id=$1`,
    [id, failure],
  );
}

/** What the draft may name: the organization's active members, the project's workflows, its storage connections. */
async function choicesFor(db: Queryable, d: Row) {
  const project = await one(db, 'SELECT * FROM projects WHERE id=$1', [d.project_id]);
  const members = (
    await rows<{ user_id: string; display_name: string }>(
      db,
      `SELECT m.user_id, u.display_name FROM org_members m JOIN users u ON u.id=m.user_id
        WHERE m.org_id=$1 AND m.status='active' AND u.status='active' ORDER BY u.display_name`,
      [d.org_id],
    )
  ).map((r) => ({ userId: r.user_id, name: r.display_name }));
  const workflows = project
    ? (await enabledWorkflows(db, project)).map((w) => ({ key: w.workflowKey, name: w.workflowKey }))
    : [];
  const storage = (
    await rows<{ id: string; label: string }>(
      db,
      `SELECT id, label FROM storage_connections WHERE org_id=$1 AND status='active' ORDER BY label`,
      [d.org_id],
    )
  ).map((r) => ({ id: r.id, name: r.label }));
  return { project: project as Row | null, members, workflows, storage };
}

/** Queues `app.draft` for the draft's computer, or marks the draft failed (offline, outdated, Ada paused). */
async function sendAppDraftRequest(ctx: Ctx, db: Queryable, d: Row): Promise<void> {
  const ws = d.workstation_id as string | null;
  const org = d.org_id as string;
  const ada = await one<{ id: string; name: string; runtime: string; model: string; status: string }>(
    db,
    `SELECT id, name, runtime, model, status FROM agents WHERE org_id=$1 AND role_key=$2 AND status <> 'retired'
      ORDER BY hired_at LIMIT 1`,
    [org, CEO_ROLE_KEY],
  );
  const attempt = (d.attempt as number) + 1;
  const requestId = randomUUID();
  // The current draft stays while a Tweak redrafts, so a failure never loses it.
  await exec(
    db,
    `UPDATE app_drafts SET state='drafting', phase=NULL, failure=NULL, question=NULL, attempt=$2, request_id=$3,
       command_id=NULL, sent_at=$4, version=version+1, updated_at=now() WHERE id=$1`,
    [d.id, attempt, requestId, ctx.clock.now()],
  );
  if (!ada) return setFailed(db, d.id as string, 'error');
  if (ada.status === 'paused') return setFailed(db, d.id as string, 'ada_paused');
  if (!ws || !ctx.services.runners.isOnline(ws)) return setFailed(db, d.id as string, 'offline');
  const capable = await one(
    db,
    `SELECT 1 FROM workstation_capabilities c WHERE c.workstation_id=$1 AND $2 = ANY(c.capabilities)`,
    [ws, APP_DRAFT_CAPABILITY],
  );
  if (!capable) return setFailed(db, d.id as string, 'outdated');
  const computer = await one<{ name: string }>(db, 'SELECT name FROM workstations WHERE id=$1', [ws]);
  const ch = await choicesFor(db, d);
  const payload: AppDraftPayload = {
    requestId,
    draftId: d.id as string,
    attempt,
    ada: { agentId: ada.id, name: ada.name, runtime: ada.runtime, model: ada.model },
    description: d.description as string,
    tweaks: d.tweaks as string[],
    exchanges: d.exchanges as PlanExchange[],
    previous: draftOf(d),
    facts: {
      workstationId: ws,
      computerName: computer?.name ?? 'this computer',
      formId: d.form_id as string,
      project: { id: d.project_id as string, name: (ch.project?.name as string | undefined) ?? 'Project' },
      members: ch.members.slice(0, 500),
      workflows: ch.workflows.slice(0, 200),
    },
  };
  const commandId = await enqueueRunnerCommand(
    db,
    ws,
    'app.draft',
    payload as unknown as Record<string, unknown>,
  );
  await exec(db, `UPDATE app_drafts SET command_id=$2, phase='sent' WHERE id=$1`, [d.id, commandId]);
}

async function cancelCommand(db: Queryable, d: Row): Promise<void> {
  if (!d.command_id) return;
  await exec(db, `UPDATE runner_commands SET payload='{}'::jsonb WHERE id=$1`, [d.command_id]);
  if (d.state === 'drafting' && d.workstation_id && d.request_id)
    await enqueueRunnerCommand(db, d.workstation_id as string, 'app.draft.cancel', {
      requestId: d.request_id,
    });
}

function deliver(ctx: Ctx, dto: AppDraftDto): AppDraftDto {
  const ws = dto.computer?.id;
  if (ws && dto.state === 'drafting')
    void Promise.resolve(ctx.services.gateway.deliverPending(ws)).catch(() => undefined);
  return dto;
}

async function load(db: Queryable, who: Who, id: string, lock = false): Promise<Row> {
  const d = await one(
    db,
    `SELECT * FROM app_drafts WHERE id=$1 AND org_id=$2 AND user_id=$3 ${lock ? 'FOR UPDATE' : ''}`,
    [id, who.orgId, who.userId],
  );
  if (!d) throw notFound('app draft not found');
  return d;
}

async function reload(ctx: Ctx, db: Queryable, id: string): Promise<AppDraftDto> {
  return toDto(ctx, db, (await one(db, 'SELECT * FROM app_drafts WHERE id=$1', [id])) as Row);
}

/** The draft as the web app sees it. A draft stuck in `drafting` past its time becomes `failed/timeout` when read. */
async function toDto(ctx: Ctx, db: Queryable, d: Row): Promise<AppDraftDto> {
  if (
    d.state === 'drafting' &&
    d.sent_at &&
    ctx.clock.now().getTime() - new Date(d.sent_at).getTime() > APP_DRAFT_STALE_MS
  ) {
    await setFailed(db, d.id as string, 'timeout');
    d = (await one(db, 'SELECT * FROM app_drafts WHERE id=$1', [d.id])) ?? d;
  }
  if (d.state === 'drafting' && d.phase === 'sent' && d.command_id) {
    const c = await one<{ status: string }>(db, 'SELECT status FROM runner_commands WHERE id=$1', [
      d.command_id,
    ]);
    if (c?.status === 'sent') {
      await exec(
        db,
        `UPDATE app_drafts SET phase='received' WHERE id=$1 AND state='drafting' AND phase='sent'`,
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
  const ch = await choicesFor(db, d);
  const draft = draftOf(d);
  const answers = answersOf(d);
  let live: AppDraftDto['live'] = null;
  if (d.state === 'live') {
    const pub = await getPublication(ctx, d.org_id as string, d.form_id as string).catch(() => null);
    const starts = await one(
      db,
      `SELECT 1 AS x FROM form_start_targets WHERE form_id=$1 AND kind='journey' AND journey_id=$2`,
      [d.form_id, d.journey_id],
    );
    live = {
      formId: d.form_id as string,
      journeyId: d.journey_id as string,
      publicUrl: pub?.url ?? null,
      startsJourney: !!starts,
    };
  }
  return {
    id: d.id as string,
    version: d.version as number,
    state: d.state as AppDraftState,
    phase: (d.phase as AppDraftDto['phase']) ?? null,
    failure: (d.failure as PlanFailure | null) ?? null,
    description: d.description as string,
    tweaks: d.tweaks as string[],
    question: (d.question as string | null) ?? null,
    project: { id: d.project_id as string, name: (ch.project?.name as string | undefined) ?? '' },
    draft,
    answers,
    open: draft ? blockingQuestions(d, applyAppDraftAnswers(draft, answers).open) : [],
    choices: { members: ch.members, workflows: ch.workflows, storage: ch.storage },
    opened: {
      formId: d.form_opened_at ? (d.form_id as string) : null,
      journeyId: d.journey_opened_at ? (d.journey_id as string) : null,
    },
    live,
    computer: w ? { id: w.id, name: w.name } : null,
    computers,
    offlineSince: d.failure === 'offline' && w ? iso(w.last_seen_at) : null,
    updatedAt: iso(d.updated_at as Date) ?? new Date(0).toISOString(),
  };
}

/**
 * The open questions that still block Make it live. A part opened in its designer belongs to the designer from then on:
 * its questions (storage for the form; approver and workflow for the journey) no longer block, the designer's own
 * checks apply instead.
 */
export function blockingQuestions(
  d: { form_opened_at?: unknown; journey_opened_at?: unknown },
  open: AppDraftQuestion[],
): AppDraftQuestion[] {
  return open.filter((q) => {
    if (q.kind === 'storage') return !d.form_opened_at;
    if (q.kind === 'text' && !q.stepId) return true;
    return !d.journey_opened_at;
  });
}

async function inTx<T>(ctx: Ctx, fn: (db: Queryable) => Promise<T>): Promise<T> {
  const client = await ctx.pool.connect();
  try {
    await client.query('BEGIN');
    const r = await fn(client);
    await client.query('COMMIT');
    if (r && typeof r === 'object' && 'state' in r && 'computer' in r)
      deliver(ctx, r as unknown as AppDraftDto);
    return r;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

export async function listAppDrafts(ctx: Ctx, who: Who): Promise<{ items: AppDraftListItem[] }> {
  assertManager(who);
  const list = await rows(
    ctx.pool,
    `SELECT id, state, draft->>'name' AS name, updated_at FROM app_drafts
      WHERE org_id=$1 AND user_id=$2 ORDER BY updated_at DESC LIMIT 50`,
    [who.orgId, who.userId],
  );
  return {
    items: list.map((r) => ({
      id: r.id as string,
      name: (r.name as string | null) ?? null,
      state: r.state as AppDraftState,
      updatedAt: iso(r.updated_at as Date) as string,
    })),
  };
}

export async function getAppDraft(ctx: Ctx, who: Who, id: string): Promise<AppDraftDto> {
  assertManager(who);
  return toDto(ctx, ctx.pool, await load(ctx.pool, who, id));
}

export async function startAppDraft(
  ctx: Ctx,
  who: Who,
  input: { description: string; projectId: string; workstationId?: string | undefined },
): Promise<AppDraftDto> {
  assertManager(who);
  assertNoSecret(input.description);
  return inTx(ctx, async (db) => {
    const project = await loadVisibleProject(db, who.userId, input.projectId);
    if (project.org_id !== who.orgId) throw notFound('project not found');
    assertAuthor(project);
    const computers = await userComputers(db, who.userId, who.orgId);
    const ws = input.workstationId ? computers.find((c) => c.id === input.workstationId) : computers[0];
    if (!ws) throw conflict('no_computer', 'connect a computer first');
    const open = await one<{ n: number }>(
      db,
      `SELECT count(*)::int AS n FROM app_drafts WHERE org_id=$1 AND user_id=$2 AND state <> 'live'`,
      [who.orgId, who.userId],
    );
    if ((open?.n ?? 0) >= MAX_OPEN_DRAFTS)
      throw conflict('too_many_drafts', 'you have too many drafts: finish or discard one first');
    const id = randomUUID();
    await exec(
      db,
      `INSERT INTO app_drafts (id, org_id, user_id, project_id, state, description, form_id, journey_id, workstation_id)
       VALUES ($1,$2,$3,$4,'drafting',$5,$6,$7,$8)`,
      [id, who.orgId, who.userId, project.id, input.description, randomUUID(), randomUUID(), ws.id],
    );
    await sendAppDraftRequest(ctx, db, (await one(db, 'SELECT * FROM app_drafts WHERE id=$1', [id])) as Row);
    return reload(ctx, db, id);
  });
}

function assertEditable(d: Row, version?: number): void {
  if (version !== undefined && d.version !== version)
    throw conflict('draft_changed', 'the draft changed; reload it');
  if (d.state === 'live') throw conflict('draft_live', 'the app is already live');
}

export async function tweakAppDraft(
  ctx: Ctx,
  who: Who,
  id: string,
  input: { version: number; text: string },
): Promise<AppDraftDto> {
  assertManager(who);
  assertNoSecret(input.text);
  return inTx(ctx, async (db) => {
    const d = await load(db, who, id, true);
    assertEditable(d, input.version);
    if (d.form_opened_at && d.journey_opened_at)
      throw conflict('draft_in_designer', 'both parts are in the designers: change them there');
    if (!draftOf(d) && d.state !== 'failed')
      throw conflict('draft_not_ready', 'there is no draft to change yet');
    const tweaks = [...(d.tweaks as string[]), input.text];
    if (tweaks.length > MAX_TWEAKS)
      throw unprocessable('too_many_tweaks', 'too many changes: start a new draft');
    await cancelCommand(db, d);
    await exec(db, 'UPDATE app_drafts SET tweaks=$2 WHERE id=$1', [id, JSON.stringify(tweaks)]);
    await sendAppDraftRequest(ctx, db, { ...d, tweaks, state: 'ready' });
    return reload(ctx, db, id);
  });
}

export async function retryAppDraft(ctx: Ctx, who: Who, id: string): Promise<AppDraftDto> {
  assertManager(who);
  return inTx(ctx, async (db) => {
    const d = await load(db, who, id, true);
    if (d.state !== 'failed') throw conflict('draft_not_failed', 'the draft has not failed');
    await sendAppDraftRequest(ctx, db, d);
    return reload(ctx, db, id);
  });
}

async function activeMember(db: Queryable, orgId: string, userId: string): Promise<boolean> {
  return !!(await one(db, `SELECT 1 FROM org_members WHERE org_id=$1 AND user_id=$2 AND status='active'`, [
    orgId,
    userId,
  ]));
}

export async function answerAppDraft(
  ctx: Ctx,
  who: Who,
  id: string,
  input: { version: number; key: string; answer: AppDraftAnswer },
): Promise<AppDraftDto> {
  assertManager(who);
  if (input.answer.kind === 'text') assertNoSecret(input.answer.text);
  return inTx(ctx, async (db) => {
    const d = await load(db, who, id, true);
    assertEditable(d, input.version);
    const exchanges = [...(d.exchanges as PlanExchange[])];
    if (d.state === 'question') {
      // The drafting question about a description too vague to draft: text only, and it redrafts.
      if (input.answer.kind !== 'text' || !d.question)
        throw conflict('draft_not_question', 'there is no question to answer');
      exchanges.push({ question: d.question as string, answer: input.answer.text });
      if (exchanges.length > MAX_EXCHANGES) throw unprocessable('too_many_questions', 'too many questions');
      await exec(db, 'UPDATE app_drafts SET exchanges=$2 WHERE id=$1', [id, JSON.stringify(exchanges)]);
      await sendAppDraftRequest(ctx, db, { ...d, exchanges });
      return reload(ctx, db, id);
    }
    const draft = draftOf(d);
    if (d.state !== 'ready' || !draft) throw conflict('draft_not_ready', 'the draft is not ready');
    const q = draft.questions.find((x) => x.key === input.key);
    if (!q || q.kind !== input.answer.kind)
      throw unprocessable('unknown_question', 'that question is not open');
    const a = input.answer;
    const ch = await choicesFor(db, d);
    if (
      a.kind === 'approver' &&
      a.approver.kind === 'member' &&
      !(await activeMember(db, who.orgId, a.approver.userId))
    )
      throw unprocessable('unknown_member', 'choose a member of the organization');
    if (a.kind === 'workflow' && !ch.workflows.some((w) => w.key === a.workflowKey))
      throw unprocessable('unknown_workflow', 'choose a workflow enabled in the project');
    if (a.kind === 'storage' && !ch.storage.some((s) => s.id === a.connectionId))
      throw unprocessable('unknown_storage', 'choose one of the storage connections');
    const answers = { ...answersOf(d), [q.key]: a };
    await exec(db, 'UPDATE app_drafts SET answers=$2, version=version+1, updated_at=now() WHERE id=$1', [
      id,
      JSON.stringify(answers),
    ]);
    if (a.kind === 'text') {
      if (d.form_opened_at && d.journey_opened_at)
        throw conflict('draft_in_designer', 'both parts are in the designers: change them there');
      const prefix = `${PLAN_QUESTION_PREFIX} `;
      const text = q.text.charAt(0).toLowerCase() + q.text.slice(1);
      exchanges.push({ question: `${prefix}${text}`.slice(0, 400), answer: a.text });
      if (exchanges.length > MAX_EXCHANGES) throw unprocessable('too_many_questions', 'too many questions');
      await exec(db, 'UPDATE app_drafts SET exchanges=$2 WHERE id=$1', [id, JSON.stringify(exchanges)]);
      await sendAppDraftRequest(ctx, db, { ...d, exchanges, answers });
    }
    return reload(ctx, db, id);
  });
}

/** Throws the draft away: the row is deleted and a running request is cancelled. A live draft is never deleted. */
export async function discardAppDraft(ctx: Ctx, who: Who, id: string): Promise<void> {
  assertManager(who);
  const ws = await inTx(ctx, async (db) => {
    const d = await load(db, who, id, true);
    if (d.state === 'live') throw conflict('draft_live', 'the app is already live');
    await cancelCommand(db, d);
    await exec(db, 'DELETE FROM app_drafts WHERE id=$1', [id]);
    return d.workstation_id as string | null;
  });
  if (ws) void Promise.resolve(ctx.services.gateway.deliverPending(ws)).catch(() => undefined);
}

/** The definition of a draft part with the answers put in. */
function applied(d: Row): { form: AppDraft['form']; journey: AppDraft['journey'] } {
  const draft = draftOf(d);
  if (!draft) throw conflict('draft_not_ready', 'the draft is not ready');
  const a = applyAppDraftAnswers(draft, answersOf(d));
  return { form: a.form, journey: a.journey };
}

async function openFormIn(ctx: Ctx, tx: Tx, who: Who, d: Row): Promise<void> {
  if (d.form_opened_at) return;
  await createFormIn(ctx, tx, who, applied(d).form, { formId: d.form_id as string });
  await exec(tx, 'UPDATE app_drafts SET form_opened_at=now() WHERE id=$1', [d.id]);
}

/**
 * "Open in designer": creates the part as a normal unpublished designer draft, with the reserved id, through the same
 * create path. A second call returns the same id. From then on the designer owns it.
 */
export async function openAppDraftPart(
  ctx: Ctx,
  who: Who,
  id: string,
  part: 'form' | 'journey',
): Promise<{ id: string }> {
  assertManager(who);
  return withAppendTx(ctx.pool, async (tx) => {
    const d = await load(tx, who, id, true);
    if (d.state !== 'ready' && d.state !== 'live')
      throw conflict('draft_not_ready', 'the draft is not ready');
    if (part === 'form') {
      await openFormIn(ctx, tx, who, d);
      return { id: d.form_id as string };
    }
    if (!d.journey_opened_at) {
      const { journey } = applied(d);
      const needsForm = journey.steps.some((s) => s.kind === 'wait' && s.waitFor?.kind === 'form');
      // the designer never shows a form wait that points at nothing
      if (needsForm) await openFormIn(ctx, tx, who, d);
      const body: CreateJourneyBody = { projectId: d.project_id as string, definition: journey };
      await createJourneyIn(ctx, tx, who, body, { journeyId: d.journey_id as string });
      await exec(tx, 'UPDATE app_drafts SET journey_opened_at=now() WHERE id=$1', [id]);
    }
    return { id: d.journey_id as string };
  });
}

/**
 * "Make it live": the form, its publication and the journey in ONE transaction, with the rights of the user who presses
 * it. Any failure leaves nothing. A second press returns the set that exists.
 */
export async function makeAppLive(
  ctx: Ctx,
  who: Who,
  id: string,
  input: { version: number },
): Promise<{ created: boolean; set: AppLiveResponse }> {
  assertManager(who);
  const out = await withAppendTx(ctx.pool, async (tx) => {
    const d = await load(tx, who, id, true);
    if (d.state === 'live')
      return { created: false, formId: d.form_id as string, journeyId: d.journey_id as string };
    if (d.version !== input.version) throw conflict('draft_changed', 'the draft changed; reload it');
    if (d.state !== 'ready') throw conflict('draft_not_ready', 'the draft is not ready');
    const draft = draftOf(d) as AppDraft;
    const { form, journey, open } = applyAppDraftAnswers(draft, answersOf(d));
    const blocking = blockingQuestions(d, open);
    if (blocking.length)
      throw conflict('questions_open', 'Answer every question first.', { keys: blocking.map((q) => q.key) });
    // the form (created here unless the designer already has it), then published with the existing publish rules
    if (!d.form_opened_at) await createFormIn(ctx, tx, who, form, { formId: d.form_id as string });
    await publishFormIn(ctx, tx, who, d.form_id as string);
    if (!d.journey_opened_at) {
      const body: CreateJourneyBody = { projectId: d.project_id as string, definition: journey };
      const made = await createJourneyIn(ctx, tx, who, body, { journeyId: d.journey_id as string });
      if (made.validation.errors.length)
        throw unprocessable('journey_invalid', 'the journey cannot run yet', {
          issues: made.validation.errors,
        });
    } else {
      // opened in the designer: the designer owns it; it must still be able to run
      const project = await loadVisibleProject(tx, who.userId, d.project_id as string);
      assertAuthor(project);
      const j = await one(
        tx,
        'SELECT v.definition FROM journeys j JOIN journey_versions v ON v.journey_id=j.id AND v.version=j.current_version WHERE j.id=$1',
        [d.journey_id],
      );
      if (!j) throw notFound('journey not found');
      const v = await validationFor(tx, project, j.definition, ctx.config.journeyMail);
      if (v.errors.length)
        throw unprocessable('journey_invalid', 'the journey cannot run yet', { issues: v.errors });
    }
    // When the journey's first step waits for this form, filling in the public link starts the journey: the link is
    // set here, in the same transaction, so a failure below leaves no link behind.
    if (await firstStepWaitsForForm(tx, d.journey_id as string, d.form_id as string))
      await setFormStartTargetIn(ctx, tx, who, d.form_id as string, {
        kind: 'journey',
        journeyId: d.journey_id as string,
      });
    await exec(
      tx,
      `UPDATE app_drafts SET state='live', live_at=now(), form_opened_at=COALESCE(form_opened_at, now()),
         journey_opened_at=COALESCE(journey_opened_at, now()), version=version+1, updated_at=now() WHERE id=$1`,
      [id],
    );
    return { created: true, formId: d.form_id as string, journeyId: d.journey_id as string };
  });
  const pub = await getPublication(ctx, who.orgId, out.formId).catch(() => null);
  const starts = await one(
    ctx.pool,
    `SELECT 1 AS x FROM form_start_targets WHERE form_id=$1 AND kind='journey' AND journey_id=$2`,
    [out.formId, out.journeyId],
  );
  return {
    created: out.created,
    set: {
      formId: out.formId,
      journeyId: out.journeyId,
      publicUrl: pub?.url ?? null,
      startsJourney: !!starts,
    },
  };
}

/** The current version of the journey starts with a wait for this form. */
async function firstStepWaitsForForm(db: Queryable, journeyId: string, formId: string): Promise<boolean> {
  const j = await one(
    db,
    'SELECT v.definition FROM journeys j JOIN journey_versions v ON v.journey_id=j.id AND v.version=j.current_version WHERE j.id=$1',
    [journeyId],
  );
  const def = j?.definition as JourneyDefinition | undefined;
  if (!def) return false;
  const first = getJourneyStep(def, def.firstStepId);
  return first?.kind === 'wait' && first.waitFor?.kind === 'form' && first.waitFor.formId === formId;
}

/** Applies an `app.draft` result. A late result is ignored; anything not valid is `bad_output`; the draft is checked again. */
export async function applyAppDraftResult(
  ctx: Ctx,
  payload: unknown,
  ok: boolean,
  result: unknown,
): Promise<void> {
  const draftId = (payload as { draftId?: unknown })?.draftId;
  const requestId = (payload as { requestId?: unknown })?.requestId;
  if (typeof draftId !== 'string' || typeof requestId !== 'string') return;
  const d = await one(ctx.pool, 'SELECT * FROM app_drafts WHERE id=$1', [draftId]);
  if (!d || d.state !== 'drafting' || d.request_id !== requestId) return;
  const parsed = AppDraftRunResultSchema.safeParse(result);
  if (!ok || !parsed.success || parsed.data.requestId !== requestId) {
    await setFailed(ctx.pool, draftId, ok ? 'bad_output' : 'error');
  } else if (parsed.data.outcome === 'failed') {
    await setFailed(ctx.pool, draftId, parsed.data.code);
  } else if (parsed.data.outcome === 'question') {
    await exec(
      ctx.pool,
      `UPDATE app_drafts SET state='question', question=$2, phase=NULL, version=version+1, updated_at=now() WHERE id=$1`,
      [draftId, parsed.data.question],
    );
  } else {
    // a member may have left or a workflow been turned off since the request went out: check again with fresh facts
    const ch = await choicesFor(ctx.pool, d);
    const ws = d.workstation_id as string;
    const computer = await one<{ name: string }>(ctx.pool, 'SELECT name FROM workstations WHERE id=$1', [ws]);
    const checked = checkAppDraft(
      parsed.data.draft,
      {
        workstationId: ws,
        computerName: computer?.name ?? 'this computer',
        formId: d.form_id as string,
        project: { id: d.project_id as string, name: (ch.project?.name as string | undefined) ?? 'Project' },
        members: ch.members.slice(0, 500),
        workflows: ch.workflows.slice(0, 200),
      },
      userTexts(d),
    );
    if (!checked.ok) await setFailed(ctx.pool, draftId, 'bad_output');
    else
      await exec(
        ctx.pool,
        `UPDATE app_drafts SET state='ready', draft=$2, answers=$3, phase=NULL, question=NULL, failure=NULL,
           version=version+1, updated_at=now() WHERE id=$1`,
        [draftId, JSON.stringify(checked.draft), JSON.stringify(carryAnswers(answersOf(d), checked.draft))],
      );
  }
  if (d.command_id)
    await exec(ctx.pool, `UPDATE runner_commands SET payload='{}'::jsonb WHERE id=$1`, [d.command_id]);
}

/** The computer went offline: its drafts still waiting for Ada fail as `offline`. */
export async function failAppDraftsOffline(db: Queryable, workstationId: string): Promise<void> {
  await exec(
    db,
    `UPDATE app_drafts SET state='failed', failure='offline', phase=NULL, version=version+1, updated_at=now()
      WHERE workstation_id=$1 AND state='drafting'`,
    [workstationId],
  );
}
