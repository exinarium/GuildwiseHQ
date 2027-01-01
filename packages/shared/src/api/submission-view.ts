import { z } from 'zod';

/**
 * Reading the form submission that started a journey run, next to the gate decision (docs/investigations/APP-5, 4.5).
 * The answers come from the answers JSON in the firm's storage (read through the computer that holds it); the server
 * itself keeps no answer value and no file name.
 */

export type SubmissionAnswerValue = string | number | string[] | null;

export interface SubmissionViewAnswer {
  fieldId: string;
  label: string;
  type: string;
  value: SubmissionAnswerValue;
}

export type SubmissionAnswersUnavailableReason =
  | 'runner_offline'
  | 'timeout'
  | 'failed'
  | 'changed'
  | 'too_old';

export type SubmissionViewAnswers =
  | { state: 'ok'; items: SubmissionViewAnswer[] }
  | { state: 'unavailable'; reason: SubmissionAnswersUnavailableReason };

export interface SubmissionViewFile {
  fileId: string;
  fieldId: string;
  label: string;
  /** The name the sender gave the file, from the answers JSON; null when the storage could not be read. */
  name: string | null;
  contentType: string;
  size: number;
  scan: 'clean' | 'not_scanned';
  /** An inline type and not larger than the inline limit. */
  viewable: boolean;
  /** Not larger than the read limit. */
  downloadable: boolean;
}

export interface SubmissionViewDto {
  submissionId: string;
  formTitle: string;
  submittedAt: string;
  answers: SubmissionViewAnswers;
  files: SubmissionViewFile[];
  storage: { online: boolean };
}

/** One line of the "Opened" list on the run page (project owners). */
export interface SubmissionOpeningDto {
  at: string;
  actorKind: 'member' | 'agent';
  actorId: string;
  actorName: string | null;
  shiftId: string | null;
  action: 'list' | 'view' | 'download' | 'agent_copy';
  outcome: string;
  fileId: string | null;
  fieldId: string | null;
}

/** Strict reading of the answers JSON (`v: 1`) the server wrote at submission. Anything else is treated as unreadable. */
export const SubmissionAnswersDocSchema = z.object({
  v: z.literal(1),
  submission: z.object({
    id: z.string(),
    submittedAt: z.string(),
    form: z.object({ id: z.string(), title: z.string(), version: z.number() }),
  }),
  answers: z
    .array(
      z.object({
        id: z.string().max(100),
        label: z.string().max(500),
        type: z.string().max(40),
        value: z.union([z.string(), z.number(), z.array(z.string()), z.null()]),
      }),
    )
    .max(500),
  files: z
    .array(z.object({ id: z.string().max(100), name: z.string().max(300), sha256: z.string() }).loose())
    .max(500),
});
export type SubmissionAnswersDoc = z.infer<typeof SubmissionAnswersDocSchema>;
