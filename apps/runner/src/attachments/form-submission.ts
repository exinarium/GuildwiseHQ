import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  type FormSubmissionCopyAnswer,
  type FormSubmissionCopyFile,
  renderFormSubmissionCopy,
  safeAttachmentName,
} from '@aom/shared';

/** The folder of the copy, next to the card attachments in the agent's private temp dir (outside the worktree). */
export const FORM_SUBMISSION_DIR = 'form-submission';
export const formSubmissionDir = (agentTmp: string): string => join(agentTmp, FORM_SUBMISSION_DIR);

/** What the server answers for the answers of the submission a shift may read. */
export interface SubmissionAnswersReply {
  answers:
    | { state: 'ok'; items: Array<{ label: string; value: FormSubmissionCopyAnswer['value'] }> }
    | { state: string };
  files: Array<{
    fileId: string;
    fieldId: string;
    label: string;
    ext: string;
    name: string | null;
    contentType: string;
    size: number;
    scan: 'clean' | 'not_scanned';
  }>;
}

/** The server calls the copy needs (the runner's own token, never the agent's). */
export interface SubmissionHttp {
  submissionAnswers(shiftId: string): Promise<SubmissionAnswersReply>;
  submissionFile(fileId: string, shiftId: string): Promise<{ bytes: Buffer; sha256: string | null }>;
}

const lockDown = (path: string, mode: number) => {
  try {
    chmodSync(path, mode);
  } catch {
    // not supported on every platform
  }
};

/** Removes the copy (at the end of a shift, and before the next one starts, in case a crash left one). */
export function removeFormSubmissionCopy(dir: string): void {
  try {
    lockDown(dir, 0o755);
    lockDown(join(dir, 'files'), 0o755);
  } catch {
    // nothing there
  }
  rmSync(dir, { recursive: true, force: true });
}

/**
 * Copies the form submission of the run into `dest` for one shift: `answers.json` and `files/<label>-<n>.<ext>`, each
 * checked against the server's checksum and made read-only. Failures are collected, never thrown (the shift starts
 * without the file), and name the field only. Returns the prompt text, in untrusted blocks, with no file content.
 */
export async function syncFormSubmission(opts: {
  dest: string;
  shiftId: string;
  http: SubmissionHttp;
}): Promise<{ text: string; copied: number; errors: string[] }> {
  const { dest } = opts;
  removeFormSubmissionCopy(dest);
  const errors: string[] = [];
  const reply = await opts.http.submissionAnswers(opts.shiftId);
  mkdirSync(join(dest, 'files'), { recursive: true, mode: 0o755 });
  const answers =
    reply.answers.state === 'ok'
      ? (reply.answers as Extract<SubmissionAnswersReply['answers'], { state: 'ok' }>).items
      : null;
  const answersPath = join(dest, 'answers.json');
  writeFileSync(answersPath, `${JSON.stringify({ answers: answers ?? null }, null, 2)}\n`, { mode: 0o444 });
  lockDown(answersPath, 0o444);
  const files: FormSubmissionCopyFile[] = [];
  const counts = new Map<string, number>();
  for (const f of reply.files) {
    const n = (counts.get(f.label) ?? 0) + 1;
    counts.set(f.label, n);
    const copyName = safeAttachmentName(`${f.label}-${n}${f.ext ? `.${f.ext}` : ''}`);
    try {
      const got = await opts.http.submissionFile(f.fileId, opts.shiftId);
      const sum = createHash('sha256').update(got.bytes).digest('hex');
      if (got.sha256 && sum !== got.sha256) throw new Error('the file does not match its checksum');
      const path = join(dest, 'files', copyName);
      writeFileSync(path, got.bytes, { mode: 0o444 });
      lockDown(path, 0o444);
      files.push({
        copyName,
        originalName: f.name,
        contentType: f.contentType,
        size: got.bytes.length,
        scan: f.scan,
      });
    } catch (err) {
      errors.push(`field ${f.fieldId}: ${err instanceof Error ? err.message.slice(0, 200) : 'failed'}`);
    }
  }
  lockDown(join(dest, 'files'), 0o555);
  lockDown(dest, 0o555);
  return { text: renderFormSubmissionCopy(dest, files, answers), copied: files.length, errors };
}

/**
 * The start of a shift: a leftover copy of a crashed shift is removed, then a fresh copy is made only for a card shift
 * whose brief says its journey step may read the form submission (and only when the runner can reach the server).
 * Returns the prompt text ('' when nothing was copied); failures are logged by field, never thrown.
 */
export async function startFormSubmissionCopy(opts: {
  agentTmp: string;
  shiftId: string;
  kind: string;
  formSubmission: unknown;
  http: SubmissionHttp | undefined;
  warn: (message: string) => void;
}): Promise<string> {
  const dest = formSubmissionDir(opts.agentTmp);
  removeFormSubmissionCopy(dest);
  if (opts.kind !== 'card' || !opts.http || !opts.formSubmission) return '';
  const copy = await syncFormSubmission({ dest, shiftId: opts.shiftId, http: opts.http }).catch(() => ({
    text: '',
    copied: 0,
    errors: ['the form submission could not be copied'],
  }));
  for (const e of copy.errors) opts.warn(`form submission file not copied: ${e}`);
  return copy.text;
}

/** The end of a shift, whatever its outcome: the read-only copy lasts this shift only. */
export function endFormSubmissionCopy(agentTmp: string): void {
  removeFormSubmissionCopy(formSubmissionDir(agentTmp));
}
