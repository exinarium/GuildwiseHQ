/**
 * The runner's checks on a reviewer's verdict at the card Review stage, before anything is sent to the server: a review
 * carries the reviewer's risk call, and an approval at the review stage carries the requirement checklist. Used by the
 * shift supervisor and by any other caller that must refuse exactly what a card Review shift refuses.
 */

export const RISK_CALL_REQUIRED =
  'A review needs your risk call: add `--risk low|medium|high` and `--risk-file <your risk analysis markdown>` (blast radius, failure scenarios, verified, unverified, mitigations), and `--qa-focus "<what a person should test>"` for a medium or high risk. Run the command again.';

export const CHECKLIST_REQUIRED =
  'An approval needs the requirement checklist: list every requirement and acceptance criterion of the card with its class (required or optional), its verdict (met, not_met or deferred) and a one-line reason, write it as JSON in your scratch directory and add `--checklist-file <checklist.json>`. Run the command again.';

export interface ReviewReportInput {
  roleKey: string;
  stage: string;
  outcomes: ReadonlyArray<{ id: string; data: string }>;
  report: { kind: string; outcomeId?: string };
  /** The data that would be sent with the outcome. */
  data: Record<string, unknown> | undefined;
}

/** The refusal message for a reviewer's outcome report, or null when it may go on. */
export function reviewReportRefusal(i: ReviewReportInput): string | null {
  if (i.report.kind !== 'outcome' || i.roleKey !== 'reviewer') return null;
  const outcome = i.outcomes.find((o) => o.id === i.report.outcomeId);
  // Reviewers must report the adversarial review's risk call (backlog #70); other roles never send one.
  // (The pre-review does not rate the risk, also when a reviewer covers it.)
  if (i.stage !== 'pre_review') {
    const d = (i.data ?? {}) as { risk?: string; riskAnalysis?: string };
    if (outcome?.data === 'review' && (!d.risk || !d.riskAnalysis?.trim())) return RISK_CALL_REQUIRED;
  }
  // The requirement checklist (GWP-114): a reviewer's approval at the review stage lists every requirement and
  // acceptance criterion with a verdict.
  if (i.stage === 'review' && outcome?.id === 'approve' && !i.data?.checklist) return CHECKLIST_REQUIRED;
  return null;
}
