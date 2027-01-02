import { createHash } from 'node:crypto';
import {
  DESK_SUBKIND,
  FORM_START_HOLD_CAUSES,
  type FormStartDto,
  type FormStartHoldCause,
  type FormStartTargetInput,
  getJourneyStep,
  isPlainMailbox,
  type JourneySendMessageStep,
  streamId,
} from '@aom/shared';
import { orgRoleOf, type Who } from '../auth/org-context.ts';
import { decryptFor, encryptFor } from '../auth/secrets.ts';
import type { AuthSession } from '../auth/sessions.ts';
import { loadVisibleProject } from '../authz/scope.ts';
import { resolveWorkflow } from '../catalogue/loader.ts';
import { enabledWorkflows } from '../catalogue/project-workflows.ts';
import type { Ctx } from '../context.ts';
import { one, type Queryable, type Row, rows } from '../db/sql.ts';
import { type Tx, withAppendTx } from '../db/tx.ts';
import { closeDeskNotice, upsertDeskNotice } from '../delivery/notices.ts';
import { badRequest, conflict, forbidden, HttpError, notFound } from '../errors.ts';
import { enterServerStepIn } from '../journeys/enter.ts';
import { JOURNEY_CONTACT_PURPOSE } from '../journeys/messages.ts';
import { createCardIn } from './cards.ts';
import { orgScope, projectScope, SYSTEM_ACTOR, userActor } from './common.ts';
import { loadDefinition } from './journey-runtime.ts';
import { startInstanceIn, validationFor } from './journeys.ts';

/** Attempts of an unexpected error before a submission is held as `failed`. */
const MAX_ATTEMPTS = 5;

// ------------------------------------------------------------------------------------------------ rights

/**
 * May this member still start a run of this journey (or a card in this project)? The org role must allow writing forms
 * (Owner or Admin, only for form links) and the member must own the project. Shared by the form link (at submission
 * time) and the inbound hook route (at call time). Returns the hold cause, or null when the member may.
 */
export async function starterMayStart(
  db: Queryable,
  userId: string,
  orgId: string,
  projectId: string,
  opts: { needFormWriter: boolean },
): Promise<{ cause: 'setter_left' | 'target_off'; project?: undefined } | { cause: null; project: Row }> {
  if (opts.needFormWriter) {
    const role = await orgRoleOf(db, userId, orgId);
    if (role !== 'owner' && role !== 'admin') return { cause: 'setter_left' };
  }
  let project: Row;
  try {
    project = await loadVisibleProject(db, userId, projectId);
  } catch (err) {
    if (err instanceof HttpError) return { cause: 'setter_left' };
    throw err;
  }
  if (project.org_id !== orgId || project.my_role !== 'owner') return { cause: 'setter_left' };
  if (project.status !== 'active') return { cause: 'target_off' };
  return { cause: null, project };
}

type Target =
  | { kind: 'journey'; journeyId: string; projectId: string }
  | { kind: 'workflow'; projectId: string; workflowKey: string; cardType: string };

/** Checks a target for this member: the rights, the target on and valid. The cause, or the loaded rows. */
async function checkTarget(
  db: Queryable,
  userId: string,
  orgId: string,
  t: Row,
  mail: { ready: boolean },
): Promise<
  | { cause: FormStartHoldCause }
  | { cause: null; project: Row; journey?: Row; def?: Awaited<ReturnType<typeof loadDefinition>> }
> {
  const who = await starterMayStart(db, userId, orgId, t.project_id, { needFormWriter: true });
  if (who.cause) return { cause: who.cause };
  const project = who.project;
  if (t.kind === 'journey') {
    const journey = await one(db, 'SELECT * FROM journeys WHERE id=$1', [t.journey_id]);
    if (!journey || journey.project_id !== project.id || journey.status !== 'active')
      return { cause: 'target_off' };
    const def = await loadDefinition(db as Tx, journey.id, journey.current_version);
    const v = await validationFor(db, project, def, mail);
    if (v.errors.length) return { cause: 'target_invalid' };
    return { cause: null, project, journey, def };
  }
  if (!(await enabledWorkflows(db, project)).some((e) => e.workflowKey === t.workflow_key))
    return { cause: 'target_off' };
  const wf = await resolveWorkflow(db, project.org_id, String(t.workflow_key), project.id);
  if (!wf || !wf.definition.cardTypes.includes(t.card_type as never)) return { cause: 'target_invalid' };
  return { cause: null, project };
}

// ------------------------------------------------------------------------------------------------ the setting

async function loadForm(db: Queryable, orgId: string, formId: string): Promise<Row> {
  const f = await one(db, 'SELECT id, status, latest_version FROM forms WHERE id=$1 AND org_id=$2', [
    formId,
    orgId,
  ]);
  if (!f) throw notFound('form not found');
  return f;
}

/** The project of the current target, when the member owns it (the right to change or remove someone's link). */
async function ownsTargetProject(db: Queryable, who: Who, projectId: string): Promise<boolean> {
  try {
    const p = await loadVisibleProject(db, who.userId, projectId);
    return p.my_role === 'owner';
  } catch (err) {
    if (err instanceof HttpError) return false;
    throw err;
  }
}

const isFormWriter = (role: string | null): boolean => role === 'owner' || role === 'admin';

/**
 * Sets "When someone fills in this form" inside the caller's transaction (Make it live sets it with the rest of going
 * live). Only a form writer (Owner or Admin) who owns the target project may set it; changing or removing an existing
 * link also needs ownership of that link's project.
 */
export async function setFormStartTargetIn(
  ctx: Ctx,
  tx: Tx,
  who: Who,
  formId: string,
  input: FormStartTargetInput,
): Promise<void> {
  const form = await loadForm(tx, who.orgId, formId);
  if (!isFormWriter(await orgRoleOf(tx, who.userId, who.orgId)))
    throw forbidden('only the organization Owner and Admins can change what a form starts');
  const current = await one(tx, 'SELECT * FROM form_start_targets WHERE form_id=$1 FOR UPDATE', [formId]);
  if (current && !(await ownsTargetProject(tx, who, current.project_id)))
    throw forbidden('only the owner of the project this form starts in can change it');
  let target: Target | { kind: 'none' };
  if (input.kind === 'none') {
    if (!current) return;
    target = { kind: 'none' };
  } else {
    if (form.status !== 'active') throw conflict('form_archived', 'an archived form cannot start anything');
    if (input.kind === 'journey') {
      const journey = await one(tx, 'SELECT * FROM journeys WHERE id=$1', [input.journeyId]);
      if (!journey) throw notFound('journey not found');
      const project = await loadVisibleProject(tx, who.userId, journey.project_id);
      if (project.org_id !== who.orgId) throw notFound('journey not found');
      if (project.my_role !== 'owner')
        throw forbidden(
          'only the project owner and the organization Owner and Admins can start journeys from a form',
        );
      if (journey.status !== 'active') throw conflict('journey_archived', 'the journey is archived');
      target = { kind: 'journey', journeyId: journey.id, projectId: project.id };
    } else {
      const project = await loadVisibleProject(tx, who.userId, input.projectId);
      if (project.org_id !== who.orgId) throw notFound('project not found');
      if (project.my_role !== 'owner') throw forbidden('only the project owner can make cards from a form');
      if (project.status !== 'active') throw conflict('project_archived', 'project is archived');
      if (!(await enabledWorkflows(tx, project)).some((e) => e.workflowKey === input.workflowKey))
        throw conflict(
          'workflow_not_enabled',
          `workflow '${input.workflowKey}' is not enabled in this project`,
        );
      const wf = await resolveWorkflow(tx, project.org_id, input.workflowKey, project.id);
      if (!wf) throw conflict('workflow_not_enabled', `workflow '${input.workflowKey}' is not available`);
      const types = wf.definition.cardTypes as readonly string[];
      const cardType = input.cardType ?? types[0];
      if (!cardType || !types.includes(cardType))
        throw badRequest('invalid_card_type', `workflow '${input.workflowKey}' does not run this card type`);
      target = { kind: 'workflow', projectId: project.id, workflowKey: input.workflowKey, cardType };
    }
  }
  await ctx.store.append(
    [
      {
        streamId: streamId.form(formId),
        event: { type: 'FormStartTargetSet', payload: { formId, orgId: who.orgId, target, by: who.userId } },
        actor: userActor(who.userId),
        scope: orgScope(who.orgId),
      },
    ],
    { tx },
  );
}

export async function setFormStartTarget(
  ctx: Ctx,
  who: Who,
  formId: string,
  input: FormStartTargetInput,
): Promise<FormStartDto> {
  await withAppendTx(ctx.pool, (tx) => setFormStartTargetIn(ctx, tx, who, formId, input));
  return getFormStart(ctx, who, formId);
}

/** The setting of a form, for its Share tab. Any member of the organization may read it. */
export async function getFormStart(ctx: Ctx, who: Who, formId: string): Promise<FormStartDto> {
  await loadForm(ctx.pool, who.orgId, formId);
  const t = await one(
    ctx.pool,
    `SELECT t.*, j.name AS journey_name, p.name AS project_name, u.display_name AS set_by_name
       FROM form_start_targets t
       LEFT JOIN journeys j ON j.id = t.journey_id
       LEFT JOIN projects p ON p.id = t.project_id
       LEFT JOIN users u ON u.id = t.set_by
      WHERE t.form_id=$1`,
    [formId],
  );
  const writer = isFormWriter(await orgRoleOf(ctx.pool, who.userId, who.orgId));
  const held = await rows(
    ctx.pool,
    `SELECT hold_cause, count(*)::int AS n FROM form_starts WHERE form_id=$1 AND status='held' GROUP BY hold_cause`,
    [formId],
  );
  const workflowName =
    t?.kind === 'workflow'
      ? (await resolveWorkflow(ctx.pool, who.orgId, String(t.workflow_key), t.project_id))?.definition.name
      : undefined;
  return {
    target: !t
      ? { kind: 'none' }
      : t.kind === 'journey'
        ? {
            kind: 'journey',
            journeyId: t.journey_id,
            journeyName: String(t.journey_name ?? ''),
            projectId: t.project_id,
          }
        : {
            kind: 'workflow',
            projectId: t.project_id,
            projectName: String(t.project_name ?? ''),
            workflowKey: t.workflow_key,
            ...(workflowName ? { workflowName } : {}),
            cardType: t.card_type,
          },
    setBy: t ? { userId: t.set_by, name: String(t.set_by_name ?? '') } : null,
    setAt: t ? new Date(t.set_at).toISOString() : null,
    canChange: writer && (!t || (await ownsTargetProject(ctx.pool, who, t.project_id))),
    limitPerHour: ctx.config.publicForms.startsPerFormPerHour,
    held: held
      .filter((h) => (FORM_START_HOLD_CAUSES as readonly string[]).includes(h.hold_cause))
      .map((h) => ({ cause: h.hold_cause as FormStartHoldCause, count: h.n as number })),
  };
}

// ------------------------------------------------------------------------------------------------ queue

export const formStartOriginKey = (nonce: string): string =>
  createHash('sha256').update(`form-start|${nonce}`).digest('hex');

/**
 * Called inside the transaction that appends `FormSubmitted`, right after it. Reads and one INSERT ... ON CONFLICT DO
 * NOTHING only: this can never make the visitor's submission fail. A personal link (a form wait or one made by hand), or
 * an offline case that came from one, never queues anything. The key is the page session that produced the answers, so
 * a retried original and the secure link of the same session give one start.
 */
export async function queueFormStartIn(
  tx: Tx,
  s: {
    orgId: string;
    formId: string;
    version: number;
    submissionId: string;
    linkId: string | null;
    sessionNonce: string | null;
    at: Date;
  },
  /** The submission's answers: the e-mail field and picked answers of the journey's Send a message steps are kept, encrypted. */
  contact?: { ctx: Ctx; answers: Record<string, unknown> },
): Promise<boolean> {
  let nonce: string | null = s.sessionNonce;
  if (s.linkId) {
    const l = await one(tx, 'SELECT purpose, offline_request_id FROM form_client_links WHERE id=$1', [
      s.linkId,
    ]);
    if (l?.purpose !== 'offline' || !l.offline_request_id) return false;
    const r = await one(
      tx,
      'SELECT session_nonce, origin_link_id, journey_wait_id FROM form_offline_requests WHERE id=$1',
      [l.offline_request_id],
    );
    if (!r || r.origin_link_id || r.journey_wait_id) return false;
    nonce = r.session_nonce ?? null;
  }
  if (!nonce) return false;
  const t = await one(tx, 'SELECT * FROM form_start_targets WHERE form_id=$1', [s.formId]);
  if (!t) return false;
  const n = await tx.query(
    `INSERT INTO form_starts (submission_id, org_id, form_id, form_version, origin_key, kind, journey_id, project_id,
       workflow_key, card_type, set_by, status, submitted_at, created_at, updated_at, contact_enc)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'pending',$12,$12,$12,$13) ON CONFLICT DO NOTHING`,
    [
      s.submissionId,
      s.orgId,
      s.formId,
      s.version,
      formStartOriginKey(nonce),
      t.kind,
      t.journey_id,
      t.project_id,
      t.workflow_key,
      t.card_type,
      t.set_by,
      s.at,
      contact && t.kind === 'journey' && t.journey_id
        ? await captureContact(contact.ctx, tx, t.journey_id, s.formId, s.submissionId, contact.answers)
        : null,
    ],
  );
  return (n.rowCount ?? 0) > 0;
}

/**
 * The only writer of `journey_run_contacts`: the contact kept with the submission moves to the run it started, encrypted
 * again with the instance id, in the transaction that creates the run. A contact that does not open is dropped.
 */
async function moveContactToRun(ctx: Ctx, tx: Tx, s: Row, instanceId: string, now: Date): Promise<void> {
  if (!s.contact_enc) return;
  let plain: string;
  try {
    plain = await decryptFor(ctx, FORM_START_CONTACT_PURPOSE, s.submission_id, s.contact_enc);
  } catch {
    return;
  }
  await tx.query(
    `INSERT INTO journey_run_contacts (instance_id, org_id, form_id, submission_id, data_enc, created_at)
     VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (instance_id) DO NOTHING`,
    [
      instanceId,
      s.org_id,
      s.form_id,
      s.submission_id,
      await encryptFor(ctx, JOURNEY_CONTACT_PURPOSE, instanceId, plain),
      now,
    ],
  );
}

/** Purpose of the contact kept on a form start until its run starts (the submission id is the associated data). */
export const FORM_START_CONTACT_PURPOSE = 'form-start-contact';

/**
 * The encrypted contact for the journey's Send a message steps that name this form: the address of each e-mail field
 * they use, by field id (only a plain mailbox), and the answers they picked. null when no step needs it. Never throws: a failure here must not
 * fail the visitor's submission (the step later stops with "no address").
 */
export async function captureContact(
  ctx: Ctx,
  tx: Tx,
  journeyId: string,
  formId: string,
  submissionId: string,
  answers: Record<string, unknown>,
): Promise<string | null> {
  try {
    const j = await one(tx, 'SELECT current_version FROM journeys WHERE id=$1', [journeyId]);
    if (!j) return null;
    const def = await loadDefinition(tx, journeyId, Number(j.current_version));
    const steps = def.steps.filter(
      (x): x is JourneySendMessageStep => x.kind === 'send_message' && x.formId === formId,
    );
    if (!steps.length) return null;
    // each step sends to its own e-mail field: keep every picked field's address, by field id
    const emails: Record<string, string> = {};
    for (const f of new Set(steps.map((x) => x.emailField).filter((x): x is string => !!x))) {
      const raw = answers[f];
      if (isPlainMailbox(raw)) emails[f] = raw.trim();
    }
    const picked: Record<string, string> = {};
    for (const f of new Set(steps.flatMap((x) => x.fields))) {
      const v = answers[f];
      if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean')
        picked[f] = String(v).slice(0, 1000);
      else if (Array.isArray(v) && v.every((x) => typeof x === 'string'))
        picked[f] = v.join(', ').slice(0, 1000);
    }
    const blob = { formId, emails, answers: picked };
    return await encryptFor(ctx, FORM_START_CONTACT_PURPOSE, submissionId, JSON.stringify(blob));
  } catch (err) {
    ctx.log.warn(
      { err: { name: (err as Error)?.name }, formStart: { submissionId } },
      'form start contact not kept',
    );
    return null;
  }
}

// ------------------------------------------------------------------------------------------------ processor

const CAUSE_TEXT: Record<FormStartHoldCause, string> = {
  limit: 'the form reached its limit of starts per hour',
  setter_left: 'the member who set what this form starts may no longer do so',
  target_off: 'the journey, workflow or project it starts is off or archived',
  target_invalid: 'the journey or workflow it starts has a problem that needs fixing',
  failed: 'starting failed several times',
};

export async function formTitle(db: Queryable, formId: string, version: number): Promise<string> {
  const v = await one(db, 'SELECT definition FROM form_versions WHERE form_id=$1 AND version=$2', [
    formId,
    version,
  ]);
  const title = (v?.definition as { settings?: { title?: unknown } } | undefined)?.settings?.title;
  return typeof title === 'string' && title.trim() ? title.trim() : 'Form';
}

/** The value-free name of a run's record or a card: the form title, a running number and the date. */
export const formStartName = (title: string, seq: number, submittedAt: Date): string =>
  `${title.slice(0, 150)} #${seq} · ${submittedAt.toISOString().slice(0, 10)}`;

/** One open Desk notice per form and cause, with the count of held submissions, updated in place. */
async function noticeHeld(ctx: Ctx, s: Row, cause: FormStartHoldCause): Promise<void> {
  const held = await one(
    ctx.pool,
    `SELECT count(*)::int AS n FROM form_starts WHERE form_id=$1 AND status='held' AND hold_cause=$2`,
    [s.form_id, cause],
  );
  const n = (held?.n as number | undefined) ?? 0;
  if (!n) return;
  const title = await formTitle(ctx.pool, s.form_id, s.form_version);
  await upsertDeskNotice(ctx, {
    orgId: s.org_id,
    projectId: s.project_id,
    subkind: cause === 'limit' ? DESK_SUBKIND.formStartHeld : DESK_SUBKIND.formStartRefused,
    subjectKey: `form-start:${s.form_id}:${cause}`,
    title: `${title}: ${n} submission${n === 1 ? '' : 's'} started nothing`,
    body: [
      `Filled-in forms are kept, but nothing was started because ${CAUSE_TEXT[cause]}.`,
      'Open the form, Share tab, to start them now or discard them.',
    ].join('\n'),
    data: { formId: s.form_id, cause, held: n },
  }).catch((err) =>
    ctx.log.warn({ err, formStart: { formId: s.form_id, cause } }, 'form start notice failed'),
  );
}

type Outcome = { started: 'journey' | 'workflow' } | { held: FormStartHoldCause } | null;

/**
 * Starts what one queued submission should start, in its own transaction: the row is claimed (skip locked), the form
 * serialised, the rights and the target checked at this moment, the hourly limit counted in the database, then the
 * existing start path runs (`startInstanceIn` as the hook route does, or `createCardIn`).
 */
export async function processFormStart(ctx: Ctx, submissionId: string): Promise<Outcome> {
  const box: { held: Row | null } = { held: null };
  let out: Outcome;
  try {
    out = await withAppendTx(ctx.pool, async (tx): Promise<Outcome> => {
      const s = await one(
        tx,
        `SELECT * FROM form_starts WHERE submission_id=$1 AND status='pending' FOR UPDATE SKIP LOCKED`,
        [submissionId],
      );
      if (!s) return null;
      await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`form-start:${s.form_id}`]);
      const now = ctx.clock.now();
      const hold = async (cause: FormStartHoldCause): Promise<Outcome> => {
        await tx.query(
          `UPDATE form_starts SET status='held', hold_cause=$2, updated_at=$3 WHERE submission_id=$1`,
          [submissionId, cause, now],
        );
        box.held = s;
        return { held: cause };
      };
      const checked = await checkTarget(tx, s.set_by, s.org_id, s, ctx.config.journeyMail);
      if (checked.cause) return hold(checked.cause);
      if (!s.released_by) {
        const c = await one(
          tx,
          `SELECT count(*)::int AS n FROM form_starts
            WHERE form_id=$1 AND status='started' AND released_by IS NULL AND started_at > $2`,
          [s.form_id, new Date(now.getTime() - 3_600_000)],
        );
        if (((c?.n as number) ?? 0) >= ctx.config.publicForms.startsPerFormPerHour) return hold('limit');
      }
      const m = await one(
        tx,
        'SELECT COALESCE(MAX(seq),0)::int + 1 AS seq FROM form_starts WHERE form_id=$1',
        [s.form_id],
      );
      const seq = m?.seq as number;
      const name = formStartName(
        await formTitle(tx, s.form_id, s.form_version),
        seq,
        new Date(s.submitted_at),
      );
      if (s.kind === 'journey') {
        const { project, journey, def } = checked as Required<typeof checked> & { cause: null };
        const scope = projectScope(project.org_id, project.id);
        const started = await startInstanceIn(tx, ctx, {
          project,
          journey: journey as Row,
          def: def as NonNullable<typeof def>,
          record: { create: { type: (def as NonNullable<typeof def>).recordType, displayName: name } },
          startedBy: s.set_by,
          actor: SYSTEM_ACTOR,
          after: ({ instanceId, recordId }) => [
            {
              streamId: streamId.journeyInstance(instanceId),
              event: {
                type: 'JourneyStartedByForm',
                payload: { formId: s.form_id, submissionId, instanceId, recordId },
              },
              actor: SYSTEM_ACTOR,
              scope,
            },
            {
              streamId: streamId.journeyRecord(recordId),
              event: {
                type: 'JourneyRecordReferenceAdded',
                payload: { recordId, kind: 'form_submission', ref: submissionId, label: 'Form submission' },
              },
              actor: SYSTEM_ACTOR,
              scope,
            },
          ],
        });
        // Before the first step is entered: enterWaitStep looks the start submission up by instance.
        await tx.query(
          `UPDATE form_starts SET status='started', hold_cause=NULL, seq=$2, instance_id=$3, record_id=$4, started_at=$5,
             updated_at=$5, contact_enc=NULL WHERE submission_id=$1`,
          [submissionId, seq, started.id, started.recordId, now],
        );
        await moveContactToRun(ctx, tx, s, started.id, now);
        const d = def as NonNullable<typeof def>;
        const first = getJourneyStep(d, d.firstStepId);
        if (first?.kind === 'wait' && first.waitFor?.kind === 'form' && first.waitFor.formId === s.form_id)
          await enterServerStepIn(ctx, tx, started.id, 1);
        return { started: 'journey' };
      }
      const created = await createCardIn(
        ctx,
        tx,
        { id: s.set_by } as AuthSession['user'],
        {
          projectId: s.project_id,
          title: name.slice(0, 300),
          cardType: s.card_type,
          fields: {},
          specify: true,
          workflowKey: s.workflow_key,
        } as never,
        {
          origin: 'form',
          actor: SYSTEM_ACTOR,
          outside: { source: 'public_form', fields: [], title: true },
        },
      );
      await tx.query(
        `UPDATE form_starts SET status='started', hold_cause=NULL, seq=$2, card_id=$3, started_at=$4, updated_at=$4
          WHERE submission_id=$1`,
        [submissionId, seq, created.cardId, now],
      );
      return { started: 'workflow' };
    });
  } catch (err) {
    // A refusal of the start path after the checks (a race): hold it. Anything else: try again later, then hold.
    const refused = err instanceof HttpError && err.status < 500;
    const r = await one(
      ctx.pool,
      `UPDATE form_starts SET attempts = attempts + 1, updated_at=$2,
         status = CASE WHEN $3::boolean OR attempts + 1 >= $4 THEN 'held' ELSE status END,
         hold_cause = CASE WHEN $3::boolean THEN 'target_invalid' WHEN attempts + 1 >= $4 THEN 'failed' ELSE hold_cause END
        WHERE submission_id=$1 AND status='pending' RETURNING *`,
      [submissionId, ctx.clock.now(), refused, MAX_ATTEMPTS],
    ).catch(() => undefined);
    ctx.log.warn({ formStart: { submissionId, errName: (err as Error).name } }, 'form start failed');
    if (r?.status === 'held') {
      await noticeHeld(ctx, r, r.hold_cause);
      return { held: r.hold_cause };
    }
    return null;
  }
  if (box.held && out && 'held' in out) await noticeHeld(ctx, box.held, out.held);
  return out;
}

/** The safety net: pending starts (a crash between the submission and its kick), oldest first. */
export async function sweepFormStarts(ctx: Ctx, limit = 50): Promise<number> {
  const pending = await rows(
    ctx.pool,
    `SELECT submission_id FROM form_starts WHERE status='pending' ORDER BY created_at LIMIT $1`,
    [limit],
  );
  let n = 0;
  for (const p of pending) if (await processFormStart(ctx, p.submission_id)) n++;
  return n;
}

// ------------------------------------------------------------------------------------------------ held starts

async function assertMayManage(db: Queryable, who: Who, formId: string): Promise<Row | null> {
  await loadForm(db, who.orgId, formId);
  if (!isFormWriter(await orgRoleOf(db, who.userId, who.orgId)))
    throw forbidden('only the organization Owner and Admins can manage what a form starts');
  const t = await one(db, 'SELECT * FROM form_start_targets WHERE form_id=$1', [formId]);
  if (t && !(await ownsTargetProject(db, who, t.project_id)))
    throw forbidden('only the owner of the project this form starts in can manage it');
  return t ?? null;
}

/**
 * The owner starts the held submissions of a form now, with the current setting (and its setter's rights). Released
 * rows skip the hourly limit, never the rights checks.
 */
export async function startHeldFormStarts(ctx: Ctx, who: Who, formId: string): Promise<FormStartDto> {
  const t = await assertMayManage(ctx.pool, who, formId);
  if (!t) throw conflict('no_target', 'choose what this form starts first');
  const released = await rows(
    ctx.pool,
    `UPDATE form_starts SET status='pending', hold_cause=NULL, attempts=0, released_by=$2, kind=$3, journey_id=$4,
       project_id=$5, workflow_key=$6, card_type=$7, set_by=$8, updated_at=$9
      WHERE submission_id IN (SELECT submission_id FROM form_starts WHERE form_id=$1 AND status='held'
                               ORDER BY submitted_at LIMIT 200)
      RETURNING submission_id, hold_cause`,
    [
      formId,
      who.userId,
      t.kind,
      t.journey_id,
      t.project_id,
      t.workflow_key,
      t.card_type,
      t.set_by,
      ctx.clock.now(),
    ],
  );
  for (const r of released) await processFormStart(ctx, r.submission_id);
  await closeEmptyNotices(ctx, formId, who.userId);
  return getFormStart(ctx, who, formId);
}

/** The owner discards the held submissions of a form: nothing is started; the answers stay in the firm's storage. */
export async function discardHeldFormStarts(ctx: Ctx, who: Who, formId: string): Promise<FormStartDto> {
  await assertMayManage(ctx.pool, who, formId);
  await ctx.pool.query(
    `UPDATE form_starts SET status='discarded', updated_at=$2, contact_enc=NULL WHERE form_id=$1 AND status='held'`,
    [formId, ctx.clock.now()],
  );
  await closeEmptyNotices(ctx, formId, who.userId);
  return getFormStart(ctx, who, formId);
}

async function closeEmptyNotices(ctx: Ctx, formId: string, by: string): Promise<void> {
  const left = await rows(
    ctx.pool,
    `SELECT DISTINCT hold_cause FROM form_starts WHERE form_id=$1 AND status='held'`,
    [formId],
  );
  const still = new Set(left.map((r) => r.hold_cause as string));
  for (const cause of FORM_START_HOLD_CAUSES)
    if (!still.has(cause)) await closeDeskNotice(ctx, `form-start:${formId}:${cause}`, by);
}
