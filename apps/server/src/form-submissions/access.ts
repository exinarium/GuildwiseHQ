import { createHash } from 'node:crypto';
import { type FormDefinition, type StorageReference, submissionFileIdInput } from '@aom/shared';
import { loadDefinition } from '../commands/journey-runtime.ts';
import { one, type Queryable, type Row } from '../db/sql.ts';
import { mayDecideGate } from '../journeys/approvers.ts';

/** One stored file of the submission, in upload order, with its derived id. */
export interface SubmissionFile {
  fileId: string;
  index: number;
  fieldId: string;
  label: string;
  ext: string;
  reference: StorageReference;
}

export interface SubmissionContext {
  inst: Row;
  wait: Row | null;
  submission: Row;
  files: SubmissionFile[];
  answersRef: StorageReference | null;
  /** The field labels of the form version the submission was sent with (written by the firm, not the sender). */
  labels: Map<string, string>;
  formTitle: string;
}

/**
 * Why a request gets nothing. `missing` (no such gate, another org, not a form-started run) and `refused` (no rights)
 * are answered the same way; only `refused` is recorded, on the run of the caller's own organization.
 */
export type SubmissionDenied =
  | { denied: 'missing' }
  | { denied: 'refused'; inst: Row; wait: Row | null; submissionId: string }
  | { denied: 'expired'; inst: Row; wait: Row | null; submissionId: string };

/** `sha256(submissionId:index:fileSha256)`, first 32 hex characters: unguessable without the server-only content hash. */
export const submissionFileId = (submissionId: string, index: number, fileSha256: string): string =>
  createHash('sha256')
    .update(submissionFileIdInput(submissionId, index, fileSha256))
    .digest('hex')
    .slice(0, 32);

interface StoredPart {
  field: string;
  index: number;
  ext: string;
  state: string;
  reference?: StorageReference;
}

/** The submission that started a run, with its files and labels. Null when the run did not come from a form. */
export async function startSubmissionOf(
  db: Queryable,
  inst: Row,
): Promise<{ submission: Row; expired: boolean } | null> {
  const start = await one(
    db,
    `SELECT submission_id FROM form_starts WHERE instance_id=$1 AND kind='journey' AND status='started' AND org_id=$2`,
    [inst.id, inst.org_id],
  );
  if (!start) return null;
  const submission = await one(db, `SELECT * FROM form_submissions WHERE id=$1 AND org_id=$2`, [
    start.submission_id,
    inst.org_id,
  ]);
  if (!submission) return null;
  if (submission.status === 'expired') return { submission, expired: true };
  if (submission.status !== 'complete') return null;
  return { submission, expired: false };
}

/** Builds the file list and labels of a complete submission. */
export async function describeSubmission(
  db: Queryable,
  submission: Row,
): Promise<Pick<SubmissionContext, 'files' | 'answersRef' | 'labels' | 'formTitle'>> {
  const v = await one(
    db,
    `SELECT definition FROM form_versions WHERE form_id=$1 AND org_id=$2 AND version=$3`,
    [submission.form_id, submission.org_id, submission.form_version],
  );
  const def = (v?.definition ?? null) as FormDefinition | null;
  const labels = new Map<string, string>((def?.fields ?? []).map((f) => [f.id, f.label]));
  const parts = (submission.parts ?? []) as StoredPart[];
  const files: SubmissionFile[] = [];
  parts.forEach((p, index) => {
    if (p.state !== 'stored' || !p.reference) return;
    files.push({
      fileId: submissionFileId(submission.id as string, index, p.reference.sha256),
      index,
      fieldId: p.field,
      label: labels.get(p.field) ?? p.field,
      ext: p.ext,
      reference: p.reference,
    });
  });
  const refs = (submission.answers_refs ?? {}) as { json?: StorageReference };
  return { files, answersRef: refs.json ?? null, labels, formTitle: def?.settings?.title ?? '' };
}

/** A project owner of the run's project (the org Owner and Admins hold that role on projects). */
export async function isProjectOwner(db: Queryable, userId: string, projectId: string): Promise<boolean> {
  return !!(await one(
    db,
    `SELECT 1 FROM project_members WHERE project_id=$1 AND user_id=$2 AND role='owner' AND status='active'`,
    [projectId, userId],
  ));
}

/**
 * Resolves a gate to the submission that started its run and checks the caller: the approver of the gate while it is
 * open, or a project owner at any time. Everything else is denied, and the caller cannot tell why.
 */
export async function gateSubmission(
  db: Queryable,
  userId: string,
  orgId: string,
  waitId: string,
): Promise<SubmissionContext | SubmissionDenied> {
  const wait = await one(db, `SELECT * FROM journey_waits WHERE id=$1 AND kind='gate'`, [waitId]);
  if (!wait) return { denied: 'missing' };
  const inst = await one(db, 'SELECT * FROM journey_instances WHERE id=$1 AND org_id=$2', [
    wait.instance_id,
    orgId,
  ]);
  if (!inst) return { denied: 'missing' };
  const start = await startSubmissionOf(db, inst);
  if (!start) return { denied: 'missing' };
  const submissionId = start.submission.id as string;
  const approver =
    (wait.status === 'open' || wait.status === 'escalated') && (await mayDecideGate(db, userId, inst, wait));
  if (!approver && !(await isProjectOwner(db, userId, inst.project_id as string)))
    return { denied: 'refused', inst, wait, submissionId };
  if (start.expired) return { denied: 'expired', inst, wait, submissionId };
  return { inst, wait, submission: start.submission, ...(await describeSubmission(db, start.submission)) };
}

export const isDenied = (x: SubmissionContext | SubmissionDenied): x is SubmissionDenied => 'denied' in x;

export interface ShiftSubmissionContext
  extends Pick<SubmissionContext, 'inst' | 'submission' | 'files' | 'answersRef'> {
  shift: Row;
  stepId: string;
}

/**
 * The submission a shift's agent may copy: an active shift of this workstation, working the step card of a journey run,
 * whose step has `readsSubmission` on, in a run a form submission started. Anything else is null (the same 404).
 */
export async function shiftSubmission(
  db: Queryable,
  workstationId: string,
  shiftId: string,
): Promise<ShiftSubmissionContext | null> {
  const shift = await one(
    db,
    `SELECT * FROM shifts WHERE id=$1 AND workstation_id=$2 AND status <> 'ended'`,
    [shiftId, workstationId],
  );
  if (!shift?.card_id) return null;
  const run = await one(db, 'SELECT instance_id, step_id FROM journey_step_runs WHERE card_id=$1', [
    shift.card_id,
  ]);
  if (!run) return null;
  const inst = await one(db, 'SELECT * FROM journey_instances WHERE id=$1', [run.instance_id]);
  if (!inst) return null;
  const def = await loadDefinition(db, inst.journey_id as string, inst.journey_version as number).catch(
    () => null,
  );
  const step = def?.steps.find((s) => s.id === run.step_id);
  if (!step || step.kind !== 'workflow' || step.readsSubmission !== true) return null;
  const start = await startSubmissionOf(db, inst);
  if (!start || start.expired) return null;
  const d = await describeSubmission(db, start.submission);
  return {
    shift,
    stepId: run.step_id as string,
    inst,
    submission: start.submission,
    files: d.files,
    answersRef: d.answersRef,
  };
}

/**
 * What the brief says about the submission a step may read: ids, labels, types, sizes and scan status only (briefs are
 * kept: never a name, a path or an answer). Undefined unless the card is the step card of a reading workflow step.
 */
export async function briefFormSubmission(
  db: Queryable,
  cardId: string,
): Promise<
  | {
      files: Array<{
        fileId: string;
        label: string;
        contentType: string;
        size: number;
        scan: 'clean' | 'not_scanned';
      }>;
    }
  | undefined
> {
  const run = await one(db, 'SELECT instance_id, step_id FROM journey_step_runs WHERE card_id=$1', [cardId]);
  if (!run) return undefined;
  const inst = await one(db, 'SELECT * FROM journey_instances WHERE id=$1', [run.instance_id]);
  if (!inst) return undefined;
  const def = await loadDefinition(db, inst.journey_id as string, inst.journey_version as number).catch(
    () => null,
  );
  const step = def?.steps.find((s) => s.id === run.step_id);
  if (!step || step.kind !== 'workflow' || step.readsSubmission !== true) return undefined;
  const start = await startSubmissionOf(db, inst);
  if (!start || start.expired) return undefined;
  const d = await describeSubmission(db, start.submission);
  return {
    files: d.files.map((f) => ({
      fileId: f.fileId,
      label: f.label,
      contentType: f.reference.contentType,
      size: f.reference.size,
      scan: f.reference.scan === 'clean' ? 'clean' : 'not_scanned',
    })),
  };
}
