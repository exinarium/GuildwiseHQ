import { randomUUID } from 'node:crypto';
import {
  APP_IDENTITY_FAILED_CODE,
  allowedOutcomes,
  BRIEF_STAGE_ID,
  BuildEvidenceInputSchema,
  buildEvidenceProblem,
  type ClaimReleaseReason,
  capDiff,
  checkEvidenceProblem,
  DEFAULT_OWNER_APPROVAL_POLICY,
  DESIGN_GATE_STAGE,
  DESIGN_REVIEW_STAGE,
  DESK_SUBKIND,
  type DesignApprovalReviewData,
  type DesignSizing,
  type DiffStats,
  type DigestData,
  getOutcome,
  getStage,
  highRiskNotice,
  highRiskPaths,
  highRiskSummary,
  type InvestigationData,
  isBriefWorkflowKey,
  isSuiteCard,
  isValidReportPath,
  type LedgerMatch,
  NO_COMMIT_IDENTITY_CODE,
  NO_COMMIT_IDENTITY_MESSAGE,
  OWNER_APPROVAL_REASON_TEXT,
  type OwnerApprovalPolicy,
  type OwnerApprovalReason,
  outcomeDataSchema,
  ownerApprovalDecision,
  ownerApprovalSwitchesOf,
  parseTargetLine,
  pathListText,
  REVIEW_STAGES,
  RequirementChecklistSchema,
  type RunnerToServerOf,
  requiredMissing,
  resolveOutcome,
  SHIFT_LIMIT_SOURCE_LABEL,
  type ShiftCapacity,
  type ShiftEndOutcome,
  type StoredBuildEvidence,
  type StoredNeedsSplitProposal,
  shiftLimitSourceOf,
  sizingLine,
  streamId,
  type TestEvidence,
  UNLIMITED_SHIFTS,
  UNREPORTED_REJECTION_LIMIT,
  unfinishedAcceptedNote,
  unfinishedOnly,
  unfinishedRefusalText,
  VERDICT_HEAD_MISSING,
  type VerdictKind,
  verdictKindOf,
  type WorkflowDefinition,
  WorkflowResolveError,
  workflowHasDesignGate,
} from '@aom/shared';
import { loadWorkflowById } from '../catalogue/loader.ts';
import { involvementLevelOf } from '../ceo/involvement.ts';
import { applyCeoReport } from '../ceo/report.ts';
import { endCeoShift, rejectionText } from '../ceo/shift.ts';
import type { Ctx } from '../context.ts';
import { exec, one, type Row } from '../db/sql.ts';
import { afterCommit, type Tx } from '../db/tx.ts';
import { dependencyStates } from '../dispatcher/dependencies.ts';
import type { AppendInput } from '../eventstore/types.ts';
import { applyReleasePrepReport, endReleasePrepShift } from '../release/docs-prep-tasks.ts';
import { appIdentityAlertEvents } from './app-identity-alert.ts';
import { baFinalizeEvents } from './ba-finalize.ts';
import { applyBaTaskReport, endBaTaskShift } from './ba-tasks.ts';
import { checkBriefNote } from './brief-check.ts';
import { cancelCardIn, cardView, workflowView } from './cards.ts';
import { markAccountOut } from './claude-accounts.ts';
import { agentActor, cardMessage, orgScope, projectScope, runnerActor, SYSTEM_ACTOR } from './common.ts';
import { cardConflictAttemptEvents } from './conflict-attempts.ts';
import { applyConsultReport, recordConsultationRefusal, recordConsultShiftMissed } from './consultations.ts';
import { continueAllowedAt } from './continue.ts';
import {
  applyDesignReview,
  designHandoffEvents,
  designHandoffRoute,
  workflowHasDesignReview,
} from './design-approval.ts';
import { decideDesignGate, designGateMessage } from './design-gate.ts';
import {
  checkedProposal,
  designModeOf,
  designSizeStep,
  needsSplitQuestionEvents,
  needsSplitStateOf,
  needsSplitTakenFor,
  needsSplitTakenIn,
  splitDecision,
} from './design-size.ts';
import { raiseOrCoalesce } from './desk-coalesce.ts';
import { applyDevopsReport, endDevopsShift } from './devops.ts';
import { cancelDevopsRequestIn } from './devops-cancel.ts';
import { classifyDevopsRejection, parkOnRejection, resumeOnAccepted, resumePark } from './devops-park.ts';
import { runtimeRefusalOf } from './devops-refusal.ts';
import { e2eResolvedEvents, routedE2eChangeEvents } from './e2e-changes.ts';
import { applyQuestionReport, endQuestionShift } from './escalation.ts';
import { buildDigestEvents } from './feeds.ts';
import { recordGameFilesStarted, rejectGameFilesForCard } from './game-files.ts';
import {
  handoffRefusalEvents,
  passedAfterOverloadNote,
  runnerHasChecksPolicy,
  unfinishedRefusalEvent,
  unfinishedRefusals,
} from './handoff-checks.ts';
import { workingBranchQuestionEvents } from './hygiene.ts';
import { loopBreakerPlan, rejectionBackoffEvents } from './loop-breaker.ts';
import { approvalCarry } from './owner-approval-carry.ts';
import { qaStepsEvents } from './qa.ts';
import { QA_STEPS_STAGE } from './qa-flow.ts';
import { affinityEvent } from './question-flow.ts';
import { raiseQuestion } from './questions.ts';
import { isRealConflict, rebaseConflictEvents, rebaseErrorText } from './rebase.ts';
import { buildPublicationEvents } from './research.ts';
import { mergeRisk, riskFields, type StoredRisk, withoutRisk } from './review-risk.ts';
import { cardMissing } from './spec-card.ts';
import { returnToSpecIn } from './spec-return.ts';
import { cardUsage, limitReached, stopLossBudget, stopLossEvents, usageWithRejection } from './stop-loss.ts';
import {
  endTestEnvironmentForShiftIn,
  endTestEnvironmentIn,
  openHandoffUnfinishedOf,
  openSuitesOf,
  openUnitSuitesOf,
  reviewApprovedPlan,
  runProblemEvents,
  stageEnvironmentOf,
} from './test-environments.ts';
import { environmentNotReadyEvents, suiteOutcomeEvents, testFailedEvents } from './testing.ts';
import {
  classicBound,
  POST_REVIEW_STAGES,
  reviewCarry,
  testCarry,
  testerCommitCarry,
  type VerdictCarry,
  verdictLapse,
  verdictLapsedEvents,
} from './verdict-binding.ts';
import { deliver, emptyRepoNoticeEvents, environmentRequestEvents } from './workstation-setup.ts';

/** The refusal of a regression failure report without a target line on a regression-loop project (P4). */
export const TARGET_LINE_REQUIRED =
  'This project reruns regression automatically, so the failure report must say which commit the app under test runs. Start the note with `Target commit: <sha> (contains <commit under test>)`, `Target commit: unknown` or `Target mismatch: <what it runs> (tests <commit under test>)` and report again.';

export interface WsRef {
  id: string;
  userId: string;
}

export interface ReportResult {
  accepted: boolean;
  error?: string;
  /** A stable reason code of a refusal (for example `verdict_head_missing`). */
  code?: string;
  /** Shown to the agent on acceptance. */
  message?: string;
  /** Ledger entries that matched a question. */
  matches?: LedgerMatch[];
  /** Accepted, but not terminal: the runner keeps the shift going. */
  continueShift?: boolean;
}

const ZERO_USAGE = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
const ZERO_DIFF: DiffStats = { files: 0, added: 0, removed: 0, architecturalPaths: [] };

const lastHandoffId = async (tx: Tx, cardId: string): Promise<string | undefined> =>
  (
    await one<{ id: string }>(
      tx,
      'SELECT id FROM card_handoffs WHERE card_id=$1 ORDER BY created_at DESC, event_seq DESC LIMIT 1',
      [cardId],
    )
  )?.id;

const shiftEnded = (
  s: Row,
  outcome: ShiftEndOutcome,
  extra: {
    reportOutcome?: string;
    durationMs?: number;
    usage?: typeof ZERO_USAGE;
    exitCode?: number | null;
    guardViolations?: { rule: string; detail: string }[];
  } = {},
): AppendInput => ({
  streamId: streamId.shift(s.id),
  event: {
    type: 'ShiftEnded',
    payload: {
      shiftId: s.id,
      agentId: s.agent_id,
      cardId: s.card_id ?? undefined,
      outcome,
      reportOutcome: extra.reportOutcome,
      durationMs: extra.durationMs ?? 0,
      usage: extra.usage ?? ZERO_USAGE,
      exitCode: extra.exitCode,
      guardViolations: extra.guardViolations ?? [],
    },
  },
  actor: runnerActor(s.workstation_id),
  scope: s.card_id ? { orgId: s.org_id, projectId: null, audience: 'org' } : orgScope(s.org_id),
});

/** ShiftEnded scope: project when the shift has a card (needs the card's project). */
async function shiftEndedFor(
  tx: Tx,
  s: Row,
  outcome: ShiftEndOutcome,
  extra: Parameters<typeof shiftEnded>[2] = {},
): Promise<AppendInput> {
  const e = shiftEnded(s, outcome, extra);
  if (s.card_id) {
    const c = await one<{ project_id: string }>(tx, 'SELECT project_id FROM cards WHERE id=$1', [s.card_id]);
    if (c) e.scope = projectScope(s.org_id, c.project_id);
  }
  return e;
}

/**
 * Events that release a card's current claim and close its shift (server-side detection: lease expiry, lost shift,
 * runner rejection, ...). The caller appends them in its own transaction.
 */
export async function releaseClaimEvents(
  tx: Tx,
  card: Row,
  reason: ClaimReleaseReason,
  message: string | null,
  shiftOutcome: ShiftEndOutcome | null,
  extraEvents: AppendInput[] = [],
  rejection?: { reason: string; detail: string; kind?: 'branch'; repoId?: string },
): Promise<AppendInput[]> {
  const events: AppendInput[] = [...extraEvents];
  events.push({
    streamId: streamId.card(card.id),
    event: {
      type: 'ClaimReleased',
      payload: {
        cardId: card.id,
        claimId: card.claim_id,
        agentId: card.claimed_by_agent_id,
        reason,
        lastHandoffId: await lastHandoffId(tx, card.id),
        ...(rejection ? { rejection } : {}),
      },
    },
    actor: SYSTEM_ACTOR,
    scope: projectScope(card.org_id, card.project_id),
  });
  if (message !== null) events.push(cardMessage(card, { kind: 'system' }, 'system', message));
  if (shiftOutcome && card.claim_shift_id) {
    const s = await one(tx, `SELECT * FROM shifts WHERE id=$1 AND status <> 'ended'`, [card.claim_shift_id]);
    if (s) events.push(await shiftEndedFor(tx, s, shiftOutcome));
  }
  return events;
}

// ------------------------------------------------------------------------------------- reports

/**
 * `aom continue`: a builder's unfinished shift. The note goes on the thread and the claim is released; the card stays
 * queued in its build stage on the same branch, so the next shift goes on. No question, no desk item, no handoff.
 */
async function continueCard(ctx: Ctx, tx: Tx, card: Row, agent: Row, note: string): Promise<ReportResult> {
  const wf = await loadWorkflowById(tx, card.workflow_version_id);
  if (!wf) return { accepted: false, error: 'workflow definition is missing' };
  if (!continueAllowedAt(getStage(wf.definition, card.stage)))
    return { accepted: false, error: '`aom continue` is for a build stage only: hand off or ask instead' };
  const message = cardMessage(
    card,
    { kind: 'agent', agentId: agent.id },
    'comment',
    `Not finished; the next build shift goes on on this branch.\n\n${note}`,
  );
  await ctx.store.append(await releaseClaimEvents(tx, card, 'continue', null, null, [message]), { tx });
  return { accepted: true, message: 'The card stays in Build; the next shift continues on this branch.' };
}

export async function applyShiftReport(
  ctx: Ctx,
  tx: Tx,
  ws: WsRef,
  msg: RunnerToServerOf<'shift.report'>,
): Promise<ReportResult> {
  const shift = await one(tx, 'SELECT * FROM shifts WHERE id=$1 AND workstation_id=$2', [msg.shiftId, ws.id]);
  if (!shift) return { accepted: false, error: 'unknown shift' };
  if (shift.status === 'ended') return { accepted: false, error: 'this shift has already ended' };
  if (shift.kind === 'devops') return applyDevopsReport(ctx, tx, ws, msg, shift);
  if (shift.kind === 'question') return applyQuestionReport(ctx, tx, ws, msg.report, shift);
  if (shift.kind === 'consult') return applyConsultReport(ctx, tx, msg.report, shift);
  if (shift.kind === 'ba_task') return applyBaTaskReport(ctx, tx, ws, msg, shift);
  if (shift.kind === 'ceo') return applyCeoReport(ctx, tx, ws, msg, shift);
  if (shift.kind === 'release_prep') return applyReleasePrepReport(ctx, tx, msg, shift);
  if (!shift.card_id) return { accepted: false, error: 'this shift has no card to report on' };
  const card = await one(tx, 'SELECT * FROM cards WHERE id=$1 FOR UPDATE', [shift.card_id]);
  if (!card) return { accepted: false, error: 'card not found' };
  const report = msg.report;

  if (report.kind !== 'comment') {
    const done = await one(tx, 'SELECT 1 FROM card_handoffs WHERE shift_id=$1', [shift.id]);
    if (done)
      return {
        accepted: false,
        error: 'already reported: exactly one terminal report is accepted per shift (409)',
      };
  }
  if (card.claim_shift_id !== shift.id) {
    return {
      accepted: false,
      error: `this shift no longer holds the claim on ${card.ref}; stop work and exit`,
    };
  }
  const agent = await one(tx, 'SELECT * FROM agents WHERE id=$1', [shift.agent_id]);
  if (!agent) return { accepted: false, error: 'agent not found' };

  if (report.kind === 'comment') {
    // A handoff the runner's checks refused: the comment carries the results (stored on the card, desk alert when broken).
    const events = msg.checks?.length
      ? await handoffRefusalEvents(tx, card, agent.id, ws.id, report.note, msg.checks, msg.headSha)
      : [cardMessage(card, { kind: 'agent', agentId: agent.id }, 'comment', report.note)];
    // A refused builder spec edit the runner left out of the branch: "E2E change required" entries for the tester.
    if (msg.e2eChanges?.length) {
      const project = await one(tx, 'SELECT e2e_globs FROM projects WHERE id=$1', [card.project_id]);
      events.push(
        ...routedE2eChangeEvents(
          card,
          msg.e2eChanges,
          agent.id,
          (project?.e2e_globs as string[] | undefined) ?? [],
        ),
      );
    }
    await ctx.store.append(events, { tx });
    return { accepted: true };
  }
  if (report.kind === 'question') return raiseQuestion(ctx, tx, shift, card, agent, report);
  if (report.kind === 'continue') return continueCard(ctx, tx, card, agent, report.note);
  if (report.kind !== 'outcome')
    return { accepted: false, error: '`aom answer` and `aom escalate` are for question shifts only' };

  const wf = await loadWorkflowById(tx, card.workflow_version_id);
  if (!wf) return { accepted: false, error: 'workflow definition is missing' };
  const stage = getStage(wf.definition, card.stage);
  const outcome = getOutcome(wf.definition, card.stage, report.outcomeId);
  if (!stage || !outcome) {
    const allowed = (stage?.outcomes ?? []).map((o) => o.id).join(', ') || 'none';
    return {
      accepted: false,
      error: `outcome '${report.outcomeId}' is not available on stage '${card.stage}' (allowed: ${allowed})`,
    };
  }
  const data = outcomeDataSchema(outcome.data).safeParse(report.data);
  if (!data.success) {
    return {
      accepted: false,
      error: `invalid data for outcome '${outcome.id}': ${data.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
    };
  }
  const payloadData = data.data as Record<string, any>;
  const workflowCard = workflowView(card);
  let resolved: ReturnType<typeof resolveOutcome>;
  try {
    resolved = resolveOutcome(wf.definition, workflowCard, card.stage, outcome.id);
  } catch (err) {
    if (err instanceof WorkflowResolveError && err.code === 'outcome_not_allowed') {
      const allowed = allowedOutcomes(wf.definition, workflowCard, card.stage)
        .map((o) => o.id)
        .join(', ');
      return {
        accepted: false,
        error: `outcome '${outcome.id}' does not apply to ${card.ref}${card.investigation_only ? ' (an investigation-only card ends with its report)' : ''}; allowed outcomes: ${allowed || 'none'}`,
      };
    }
    throw err;
  }
  // The stage the card moves to must be enterable: refuse a report that would leave the next stage without what it needs.
  if (outcome.kind === 'success' && stage.claimRole === 'planner') {
    // The planner cannot write card fields: a card that lacks any goes back to the BA's specify step, once.
    const lacking = await cardMissing(tx, card);
    if (lacking.length) {
      const r = await returnToSpecIn(ctx, tx, card, agent, { missing: lacking, note: report.note });
      return { accepted: true, message: r.message };
    }
  }
  if (outcome.kind === 'success') {
    const next = getStage(wf.definition, resolved.toStage);
    const missing = next?.kind === 'agent' ? requiredMissing(cardView(card), next) : [];
    if (missing.length)
      return {
        accepted: false,
        error: `${card.ref} cannot move to ${next?.label ?? resolved.toStage}: required fields are missing (${missing.join(', ')}); ask the manager or update the card`,
      };
  }

  const scope = projectScope(card.org_id, card.project_id);
  const actor = agentActor(agent.id);
  const handoffId = randomUUID();
  const cardId = card.id as string;
  const mk = (event: AppendInput['event']): AppendInput => ({
    streamId: streamId.card(cardId),
    event,
    actor,
    scope,
  });

  // Every review or test verdict names the commit it is for: one without a head is refused (lean and classic).
  const missingHead = verdictHeadMissing(
    card,
    verdictKindOf(wf.definition, card.stage, outcome.event),
    msg.headSha,
  );
  if (missingHead) return { accepted: false, code: VERDICT_HEAD_MISSING, error: missingHead };
  // lean team: a review verdict is for the commit the build evidence is bound to; a verdict for another commit is refused.
  if (outcome.kind === 'success' && REVIEW_STAGES.has(card.stage) && card.build_evidence) {
    const problem = reviewShaProblem(card, shift);
    if (problem) return { accepted: false, error: problem };
  }
  // A verdict names the commit it was given for: the head the runner measured at the report must be the one read.
  if (outcome.kind === 'success') {
    const problem = verdictHeadProblem(card, shift, msg.headSha);
    if (problem) return { accepted: false, error: problem };
    // After the test: the review and test verdicts must still be for the card's head before it moves on.
    const lapse = card.stage === 'docs' || card.stage === 'finalize' ? verdictLapse(card) : null;
    if (lapse)
      return {
        accepted: false,
        error: `the ${lapse.verdict} verdict is for ${lapse.boundSha.slice(0, 10)} but the card branch is at ${lapse.actualSha.slice(0, 10)}: the card cannot move on. Finish the shift; the card goes back to be ${lapse.verdict === 'review' ? 'reviewed' : 'tested'} again`,
      };
  }

  // The pre-review does not rate the risk (the Opus review does): whatever risk call it sent (a reviewer covering the
  // pre-review has been seen to attach an existing document, the architect's report) is neither stored on the card nor
  // kept on the handoff.
  let handoffData: Record<string, unknown> =
    card.stage === 'pre_review' ? withoutRisk(payloadData) : payloadData;
  let main: AppendInput | undefined;
  let mains: AppendInput[] | null = null;
  const after: AppendInput[] = [];
  /** Events that belong to the outcome and follow it (desk items, thread notes). */
  const followUps: AppendInput[] = [];
  /** Events projected before the outcome (the design gate decision the reactor reads when the card enters the gate). */
  const beforeMain: AppendInput[] = [];
  let acceptMessage: string | undefined;
  /** The outcome the card moves by when the server picks another one than reported (a design review's `to_ada`). */
  let mainOutcome: { id: string; rework: boolean } | undefined;
  /** Refs of the unlanded dependencies when this design is held for the assumption review. */
  let holdDesign: string[] | undefined;
  /** The design's size estimate and verdict (a design, not an investigation-only card). */
  let designSize:
    | { sizing: DesignSizing; split: 'none' | 'continued' | 'split'; proposal?: StoredNeedsSplitProposal }
    | undefined;
  /** Over budget: the design is not handed on while the needs split is decided. */
  let stopForSplit = false;
  /** Over budget on a card that already went to the BA once: GWP-208's owner route, after the handoff is appended. */
  let splitTaken: StoredNeedsSplitProposal | undefined;
  // The handoff checks of a tester's or writer's success handoff (and of a build stage that keeps no build evidence): the
  // runner refuses a failing one before it sends the report; this is the server's defence in depth (policy 2 runners only).
  // The results are kept on the handoff, so the card shows what was measured.
  const otherChecks =
    outcome.kind === 'success' &&
    !!msg.checks?.length &&
    !(outcome.event === 'ReviewRequested' && stage.requireBuildEvidence);
  if (otherChecks) {
    const problem = checkEvidenceProblem(msg.checks, msg.checksPolicy);
    if (problem) return { accepted: false, error: problem };
  }
  switch (outcome.event) {
    case 'ReviewRequested': {
      const diffStats = msg.diffStats ?? ZERO_DIFF;
      const riskTier =
        card.risk_tier_overridden && card.risk_tier ? card.risk_tier : (msg.riskTier ?? 'small');
      handoffData = { diffStats, riskTier };
      // lean team: the handoff carries build and unit test evidence bound to the commit the runner measured; the server
      // computes the high-risk flag from the paths of the diff (an agent cannot lower it) and keeps the diff for the owner.
      let lean: Extract<ReturnType<typeof leanHandoff>, { ok: true }> | undefined;
      if (stage.requireBuildEvidence) {
        // Unit runs that only ran out of time with no failing test (GWP-118): the first time on a card the handoff is refused
        // and recorded; a later time it goes on with a note and the suites run in full in Test. A failure never gets here.
        const unfinished = unfinishedOnly(msg.checks, msg.checksPolicy);
        const built = leanHandoff(ctx, agent.id, payloadData, msg, { allowUnfinished: !!unfinished });
        if (!built.ok) return { accepted: false, error: built.error };
        if (unfinished) {
          if ((await unfinishedRefusals(tx, cardId)) === 0) {
            const text = unfinishedRefusalText(unfinished);
            await ctx.store.append(
              [unfinishedRefusalEvent(card, agent.id, text, msg.checks ?? [], msg.headSha)],
              {
                tx,
              },
            );
            return { accepted: false, error: text };
          }
          followUps.push(cardMessage(card, { kind: 'system' }, 'system', unfinishedAcceptedNote(unfinished)));
        }
        lean = built;
        handoffData = { diffStats, riskTier, buildEvidence: built.evidence, highRisk: built.highRisk };
        await storeCardDiff(ctx, tx, cardId, built.evidence.sha, msg);
        // An older runner's check that could not be judged never passes silently: the handoff goes on, and the card says
        // so (policy 2 runners refuse it before they report, and the server refuses it in `leanHandoff`).
        const unjudged = (built.evidence.checks ?? []).filter(
          (c) => (c.status === 'error' || c.status === 'timeout') && !c.unfinished,
        );
        if (unjudged.length)
          followUps.push(
            cardMessage(
              card,
              { kind: 'system' },
              'system',
              `The handoff of ${card.ref} went on, but ${unjudged.length === 1 ? 'a check' : 'some checks'} could not run: ${unjudged
                .map((c) => `"${c.name}" (${c.summary || c.status})`)
                .join(
                  '; ',
                )}. The reviewers see ${unjudged.length === 1 ? 'it' : 'them'} as unverified. Check the command in Environments > Test copies > Tests and settings, or the workstation's tools.`,
            ),
          );
        if (built.highRisk)
          followUps.push(
            cardMessage(
              card,
              { kind: 'system' },
              'system',
              `${card.ref} touches high-risk paths (${highRiskNotice(built.highRiskPaths)}): it needs a second Opus review and the owner's approval.`,
            ),
          );
      }
      main = mk({
        type: 'ReviewRequested',
        payload: {
          cardId,
          fromStage: 'build',
          toStage: resolved.toStage,
          riskTier,
          diffStats,
          ...(lean
            ? {
                headSha: lean.evidence.sha,
                evidence: lean.evidence,
                highRisk: lean.highRisk,
                highRiskPaths: lean.highRiskPaths.slice(0, 50),
              }
            : {}),
        },
      });
      break;
    }
    case 'ReviewApproved': {
      followUps.push(...reviewerChecklistEvents(card, agent, payloadData.checklist));
      const tier = (card.risk_tier ?? 'small') as 'small' | 'large';
      // lean team: a high-risk change (paths computed by the server) needs a second Opus approval.
      const required = Math.max(stage.approvals?.[tier] ?? 1, card.high_risk === true ? 2 : 1);
      const soFar = Number(card.review_approvals) + 1;
      // The last approval: a card on an older `code` version moves to the one with the integration test guard, and a card
      // that never had `integrationTests` takes the project's setting now (docs/design/run-and-integration-tests.md D8).
      const plan = soFar >= required ? await reviewApprovedPlan(tx, card, wf, outcome.id) : null;
      let toStage = soFar >= required ? (plan?.toStage ?? resolved.toStage) : card.stage;
      // lean team: the owner approval decision of the last approval (policy, size, high risk), recorded with its reason.
      let ownerApproval: { required: boolean; reason: OwnerApprovalReason } | undefined;
      if (soFar >= required && getStage(wf.definition, 'owner_approval')) {
        const project = (await one(tx, 'SELECT * FROM projects WHERE id=$1', [card.project_id])) as Row;
        ownerApproval = ownerApprovalDecision({
          policy: (project.owner_approval_policy ?? DEFAULT_OWNER_APPROVAL_POLICY) as OwnerApprovalPolicy,
          highRisk: card.high_risk === true,
          reviewerHighRisk:
            mergeRisk(card.review_risk as StoredRisk | null, riskFields(payloadData)).level === 'high',
          riskTier: tier,
          switches: ownerApprovalSwitchesOf(project),
        });
        toStage = resolveOutcome(
          wf.definition,
          { ...workflowCard, ownerApproval: ownerApproval.required },
          card.stage,
          outcome.id,
        ).toStage;
        followUps.push(
          cardMessage(
            card,
            { kind: 'system' },
            'system',
            ownerApproval.required
              ? `Owner approval required for ${card.ref}: ${OWNER_APPROVAL_REASON_TEXT[ownerApproval.reason]}.`
              : `Owner approval not required for ${card.ref}: ${OWNER_APPROVAL_REASON_TEXT[ownerApproval.reason]}.`,
          ),
        );
      }
      // The second approval of a high-risk card comes from another reviewer when one is hired.
      const another =
        soFar < required && card.high_risk === true
          ? await one(
              tx,
              `SELECT 1 AS ok FROM agents a WHERE a.org_id=$1 AND a.status='active' AND a.paused_at IS NULL AND NOT a.is_devops
                  AND a.role_key=$2 AND a.id <> $3 AND NOT (a.id = ANY ($5::uuid[])) AND a.seniority='senior'
                  AND (a.allowed_project_ids IS NULL OR $4::uuid = ANY (a.allowed_project_ids)) LIMIT 1`,
              [card.org_id, agent.role_key, agent.id, card.project_id, card.excluded_agent_ids ?? []],
            )
          : null;
      main = mk({
        type: 'ReviewApproved',
        payload: {
          cardId,
          reviewerAgentId: agent.id,
          score: payloadData.score,
          comments: report.note,
          ...(card.stage === 'pre_review' ? {} : riskFields(payloadData)),
          approvalsSoFar: soFar,
          approvalsRequired: required,
          ...withSha(verdictSha(card, shift)),
          toStage,
          ...(plan?.workflowVersionId ? { workflowVersionId: plan.workflowVersionId } : {}),
          ...(plan?.integrationTests !== undefined ? { integrationTests: plan.integrationTests } : {}),
          ...(soFar < required && card.high_risk === true && !another ? { excludeReviewer: false } : {}),
          ...(ownerApproval ? { ownerApproval } : {}),
        },
      });
      break;
    }
    case 'ChangesRequested': {
      followUps.push(...reviewerChecklistEvents(card, agent, payloadData.checklist));
      if (resolved.toStage !== 'build')
        return { accepted: false, error: `unsupported transition to '${resolved.toStage}'` };
      main = mk({
        type: 'ChangesRequested',
        payload: {
          cardId,
          fromStage: card.stage === 'pre_review' || card.stage === 'merge_review' ? card.stage : 'review',
          toStage: 'build',
          reviewerAgentId: agent.id,
          reasons: payloadData.reasons ?? [],
          score: payloadData.score,
          criteriaMissed: payloadData.criteriaMissed ?? [],
          comments: report.note,
          ...(card.stage === 'pre_review' ? {} : riskFields(payloadData)),
        },
      });
      // Stop-loss (design 11): a card that used its review rounds or build passes is parked for the architect;
      // otherwise the findings go back to the builder, who keeps affinity to the card (and resumes its session).
      const usage = await cardUsage(tx, cardId);
      const budget = await stopLossBudget(tx, card);
      // The pre-review (lean team) is not an Opus review round: only the build passes cap its loop.
      const limit = limitReached(
        usage,
        budget,
        card.stage === 'pre_review' ? { preReview: true } : { reviewRound: true },
      );
      if (limit) {
        followUps.push(
          ...(await stopLossEvents(ctx, tx, card, limit, usageWithRejection(usage, card.stage), budget)),
        );
      } else {
        const builderId =
          (
            await one<{ agent_id: string }>(
              tx,
              `SELECT agent_id FROM card_handoffs WHERE card_id=$1 AND stage='build' AND agent_id IS NOT NULL
                ORDER BY created_at DESC, event_seq DESC LIMIT 1`,
              [cardId],
            )
          )?.agent_id ?? card.original_builder_agent_id;
        if (builderId) followUps.push(affinityEvent(ctx, card, builderId, 'review'));
      }
      break;
    }
    case 'TestPassed':
    case 'TestFailed': {
      const ev = payloadData as TestEvidence;
      if (agent.role_key === 'tester') followUps.push(...e2eResolvedEvents(card, ev, agent.id));
      if (isSuiteCard(card.card_type, card.origin)) {
        // P4: the regression loop redeploys and reruns on the tester's word, so a failure must say what the target runs.
        if (
          outcome.event === 'TestFailed' &&
          card.origin === 'regression' &&
          !parseTargetLine(report.note) &&
          (await one(tx, 'SELECT regression_loop FROM projects WHERE id=$1', [card.project_id]))
            ?.regression_loop
        )
          return { accepted: false, error: TARGET_LINE_REQUIRED };
        // The unit suites the runner runs on a suite card: no pass while one failed, is still running or is unreported.
        // A runner without `checks:2` cannot run them: its pass goes through as today, with a note on the card.
        if (outcome.event === 'TestPassed' && !(await runnerHasChecksPolicy(tx, ws.id))) {
          const skipped = await openUnitSuitesOf(tx, card, shift);
          if (skipped.length > 0)
            followUps.push(
              cardMessage(
                card,
                { kind: 'system' },
                'system',
                `The unit ${skipped.length === 1 ? 'suite' : 'suites'} ${skipped.join(', ')} did not run on ${card.ref}: the workstation's runner is older than the release that runs them. Update the runner.`,
              ),
            );
        } else if (outcome.event === 'TestPassed') {
          const openUnits = await openUnitSuitesOf(tx, card, shift);
          if (openUnits.length > 0)
            return {
              accepted: false,
              error: `the unit ${openUnits.length === 1 ? 'suite' : 'suites'} ${openUnits.join(', ')} ${openUnits.length === 1 ? 'has' : 'have'} no passing result measured by the runner in this shift: a failing unit suite is reported with \`aom test fail\` (the runner adds a bug section per failing test file); a running one is waited for.`,
            };
        }
        mains = await suiteOutcomeEvents(
          ctx,
          tx,
          card,
          ws,
          agent.id,
          outcome.event === 'TestPassed',
          report.note,
          ev,
          shift.start_sha ?? null,
        );
        break;
      }
      if (outcome.event === 'TestFailed') {
        mains = await testFailedEvents(ctx, tx, card, agent.id, report.note, ev, shift.start_sha ?? null, {
          id: shift.id as string,
          start_sha: (shift.start_sha as string | null) ?? null,
        });
        break;
      }
      // The unit suites the builder's handoff did not finish (no failures) run in full here: no pass while one has no
      // passing result measured by the runner in this shift. A runner without `checks:2` cannot run them: a card note.
      if (outcome.event === 'TestPassed') {
        const unfinished = await openHandoffUnfinishedOf(tx, card, shift);
        if (unfinished.length > 0) {
          if (await runnerHasChecksPolicy(tx, ws.id))
            return {
              accepted: false,
              error: `the unit ${unfinished.length === 1 ? 'suite' : 'suites'} ${unfinished.join(', ')} did not finish at the builder's handoff and ${unfinished.length === 1 ? 'has' : 'have'} no passing result measured by the runner in this shift: the runner runs ${unfinished.length === 1 ? 'it' : 'them'} in full and reports ${unfinished.length === 1 ? 'it' : 'them'} itself; a failing unit suite is reported with \`aom test fail\` (the runner adds a bug section per failing test file); a running one is waited for.`,
            };
          followUps.push(
            cardMessage(
              card,
              { kind: 'system' },
              'system',
              `The unit ${unfinished.length === 1 ? 'suite' : 'suites'} ${unfinished.join(', ')} did not finish at the builder's handoff and did not run in full on ${card.ref}: the workstation's runner is older than the release that runs them. Update the runner.`,
            ),
          );
        }
      }
      // Integration tests: the pass is refused while a confirmed suite of the project has no passing result in this shift.
      const open = await openSuitesOf(tx, card, shift);
      if (open.length > 0)
        return {
          accepted: false,
          error: `${open.length === 1 ? 'a suite has' : 'suites have'} no passing result yet: ${open.join(', ')}. Run ${open.length === 1 ? 'it' : 'them'} and report each with \`aom test suite --name <suite> --status passed|failed|timeout|skipped\`; a failure is reported with \`aom test fail\`.`,
        };
      main = mk({
        type: 'TestPassed',
        payload: {
          cardId,
          testerAgentId: agent.id,
          evidence: payloadData as never,
          toStage: resolved.toStage,
          ...withSha(testedSha(card, shift)),
          ...(shaOrNull(msg.headSha) ? { headSha: shaOrNull(msg.headSha) as string } : {}),
        },
      });
      break;
    }
    case 'StageCompleted':
      if (card.stage === DESIGN_REVIEW_STAGE) {
        // code v9: another architect's design review (approve, send back with reasons; the 2nd send-back goes to Ada).
        const applied = applyDesignReview({
          card,
          agent,
          outcomeId: outcome.id,
          data: payloadData as DesignApprovalReviewData,
          note: report.note,
          startSha: shaOrNull(shift.start_sha),
          headSha: shaOrNull(msg.headSha),
          mk,
          level: await involvementLevelOf(tx, card.org_id),
        });
        if (!applied.ok) return { accepted: false, error: applied.error };
        resolved = { ...resolved, toStage: applied.toStage };
        mainOutcome = { id: applied.outcomeId, rework: applied.rework };
        followUps.push(...applied.events);
        acceptMessage = applied.message;
      }
      if (isBriefWorkflowKey(wf.definition.key) && card.stage === BRIEF_STAGE_ID) {
        // A brief is checked before it is accepted: the cap, and only cards and rules of this organization.
        const problem = await checkBriefNote(tx, card, report.note);
        if (problem) return { accepted: false, error: problem };
      }
      if (card.stage === QA_STEPS_STAGE) {
        // Manual QA: the note is the agent's test steps; they are posted on the card for the person who tests it.
        if (!report.note.trim())
          return { accepted: false, error: 'the QA steps are empty: write the steps and report again' };
        followUps.push(...qaStepsEvents(card, agent.id, report.note.trim()));
        acceptMessage = 'Recorded. The steps are on the card for the person who tests it. Finish now.';
      }
      if (outcome.data === 'investigation') {
        const inv = payloadData as InvestigationData;
        const pending = card.design_review?.state === 'waiting';
        const states = await dependencyStates(tx, cardId);
        // Only 'needs the code' dependencies count: an 'only the order' card's design goes straight on to Build (unless
        // its workflow cannot build ahead, where 'only the order' acts as 'needs the code').
        const unlanded = states.filter((d) => !d.landed && d.actsAs === 'code');
        // A design made before the dependencies landed (no card branch yet): its assumptions are recorded and the card
        // is held in the design stage until they land (backlog #80).
        const early =
          !pending &&
          !card.investigation_only &&
          unlanded.length > 0 &&
          !card.worktree_path &&
          String(card.stage).startsWith('investigate');
        const total = ((card.investigation?.assumptions ?? []) as unknown[]).length;
        if (inv.review && !pending)
          return { accepted: false, error: 'no assumption review is pending on this card: use `aom design`' };
        if (pending && !inv.review)
          return {
            accepted: false,
            error:
              'this is the assumption review of a design made before its dependencies landed: finish with `aom design confirm` or `aom design revise`',
          };
        if (early && !inv.assumptions?.length && !inv.noAssumptions)
          return {
            accepted: false,
            error: `${card.ref} is designed before ${unlanded.map((d) => d.ref).join(', ')} landed: record the assumptions you made about them (\`--assumption "<assumption> | <dependency ref> | <what changes if wrong>"\`, repeatable) or say there are none with \`--no-assumptions "<why>"\``,
          };
        // A tests-only card (`aom design --tests-only`): its build stage is worked by the tester (BLOCKERS.md section 2).
        if (inv.testsOnly) {
          if (card.investigation_only)
            return {
              accepted: false,
              error:
                '--tests-only is for a card that will be built: an investigation-only card has no build stage',
            };
          const tester = await one(
            tx,
            `SELECT 1 FROM agents fa WHERE fa.org_id = $1 AND fa.status = 'active' AND fa.role_key = 'tester'
                AND (fa.allowed_project_ids IS NULL OR $2 = ANY (fa.allowed_project_ids)) LIMIT 1`,
            [card.org_id, card.project_id],
          );
          if (!tester)
            return {
              accepted: false,
              error:
                '--tests-only hands the build to the tester, but no active tester may work this project: hand off without --tests-only (a builder builds it) or ask the manager to hire a tester',
            };
        }
        const review = inv.review;
        const confirming = pending && review?.decision === 'confirm';
        // The size estimate and the risk class of a design (not of an investigation-only card), and the verdict.
        if (!card.investigation_only && String(card.stage).startsWith('investigate')) {
          const project = (await one(tx, 'SELECT * FROM projects WHERE id=$1', [card.project_id])) as Row;
          const wsRow = await one(tx, 'SELECT runner_version FROM workstations WHERE id=$1', [ws.id]);
          const step = designSizeStep({
            card,
            project,
            inv,
            mode: designModeOf(inv),
            runnerVersion: wsRow?.runner_version ?? null,
          });
          if ('error' in step) return { accepted: false, error: step.error };
          const split = splitDecision(step.sizing, await needsSplitStateOf(tx, card));
          let proposal: StoredNeedsSplitProposal | undefined;
          if (split === 'split') {
            const checked = checkedProposal(step.sizing, inv.summary);
            if ('error' in checked) return { accepted: false, error: checked.error };
            proposal = checked.proposal;
          }
          designSize = { sizing: step.sizing, split, ...(proposal ? { proposal } : {}) };
        }
        const sizeLine = designSize ? `\n\n${sizingLine(designSize.sizing)}` : '';
        // A revised design keeps the tests-only flag of the design it revises (`aom design revise` cannot repeat it).
        const testsOnly =
          !!inv.testsOnly || (review?.decision === 'revise' && card.investigation?.testsOnly === true);
        if (review) {
          const revised = [...new Set(review.revised)];
          if (revised.some((n) => n > total))
            return {
              accepted: false,
              error: `the design has ${total} recorded assumptions: --revised numbers them 1..${total}`,
            };
          if (review.decision === 'confirm' && revised.length > 0)
            return {
              accepted: false,
              error:
                '`aom design confirm` confirms every assumption: use `aom design revise --revised <numbers>`',
            };
          if (review.decision === 'revise' && revised.length === 0)
            return {
              accepted: false,
              error: '`aom design revise` needs --revised <numbers> (the assumptions that did not hold)',
            };
          followUps.push(
            mk({
              type: 'DesignReviewed',
              payload: {
                cardId,
                decision: review.decision,
                confirmed: total - revised.length,
                revised: revised.length,
                note: review.note,
                agentId: agent.id,
              },
            }),
            cardMessage(
              card,
              { kind: 'agent', agentId: agent.id },
              'comment',
              `Assumption review: ${total - revised.length} confirmed, ${revised.length} revised.${review.note ? `\n\n${review.note}` : ''}`,
            ),
          );
        }
        if (!confirming) {
          if (!isValidReportPath(inv.reportPath))
            return {
              accepted: false,
              error: `the report path '${inv.reportPath}' is not a valid relative path`,
            };
          followUps.push(
            {
              streamId: streamId.card(cardId),
              event: {
                type: 'InvestigationReported',
                payload: {
                  cardId,
                  reportPath: inv.reportPath,
                  location: inv.location,
                  summary: inv.summary,
                  ...(inv.commit ? { commit: inv.commit } : {}),
                  ...(inv.body ? { body: inv.body } : {}),
                  ...(inv.reportText ? { reportText: inv.reportText } : {}),
                  ...(inv.assumptions?.length ? { assumptions: inv.assumptions } : {}),
                  investigationOnly: !!card.investigation_only,
                  ...(testsOnly ? { testsOnly: true } : {}),
                },
              },
              actor,
              scope,
            },
            cardMessage(
              card,
              { kind: 'agent', agentId: agent.id },
              'comment',
              `Investigation report ${inv.location === 'vault' ? 'in the vault' : inv.body ? 'carried on the card (committed when Build starts)' : 'on the card branch'}: ${inv.reportPath}\n\n${inv.summary}${inv.assumptions?.length ? `\n\nAssumptions about ${unlanded.map((d) => d.ref).join(', ')}:\n${inv.assumptions.map((a, i) => `${i + 1}. ${a.assumption} (${a.dependency}); if wrong: ${a.ifWrong}`).join('\n')}` : ''}${testsOnly ? '\n\nTests-only: the change is only in end-to-end test files, so the tester works the build stage.' : ''}${sizeLine}`,
            ),
          );
        } else if (designSize) {
          followUps.push(
            cardMessage(card, { kind: 'agent', agentId: agent.id }, 'comment', sizingLine(designSize.sizing)),
          );
        }
        // After InvestigationReported: that projector rewrites the report JSON.
        if (designSize)
          followUps.push(mk({ type: 'DesignSized', payload: { cardId, sizing: designSize.sizing } }));
        if (early && inv.assumptions?.length) holdDesign = unlanded.map((d) => d.ref);
        // code v7: the design gate is decided at every design hand-off (high-risk paths > card switch > project).
        // Needs-split comes first: an over-budget design stops for the split question and does not enter the gate now,
        // but the decision is still recorded so "build it as designed" later goes through the gate when it applies.
        let gated = false;
        let designRoute: 'owner' | 'architect' | 'ada' | undefined;
        const splitStop = designSize?.split === 'split' && !!designSize.proposal;
        if (
          !holdDesign &&
          !card.investigation_only &&
          outcome.id === 'handoff' &&
          workflowHasDesignGate(wf.definition)
        ) {
          const gate = await decideDesignGate(tx, card, inv.summary ?? card.investigation?.summary);
          if (!splitStop) {
            // code v9: with the switch "Design approval" at "Ada decides", another architect (or Ada) decides it first.
            const route =
              gate.required && workflowHasDesignReview(wf.definition)
                ? await designHandoffRoute(tx, card, agent.id)
                : null;
            resolved = resolveOutcome(
              wf.definition,
              { ...workflowCard, designGate: gate.required, designReview: route?.route === 'architect' },
              card.stage,
              outcome.id,
            );
            if (route) {
              designRoute = route.route;
              followUps.push(...designHandoffEvents(card, route, mk));
            }
            if (resolved.toStage === DESIGN_GATE_STAGE || resolved.toStage === DESIGN_REVIEW_STAGE) {
              // The owner's approval at the gate does not check Build's fields: check them now.
              const build = getStage(wf.definition, 'build');
              const missing = build ? requiredMissing(cardView(card), build) : [];
              if (missing.length)
                return {
                  accepted: false,
                  error: `${card.ref} cannot move to ${build?.label ?? 'build'}: required fields are missing (${missing.join(', ')}); ask the manager or update the card`,
                };
              gated = true;
            }
          }
          beforeMain.push(
            mk({
              type: 'DesignGateDecided',
              payload: { cardId, required: gate.required, reason: gate.reason, highRiskPaths: gate.paths },
            }),
          );
          followUps.push(designGateMessage(card, gate));
        }
        acceptMessage = holdDesign
          ? 'Recorded. The card waits until its dependencies have landed; you review the assumptions then. Finish now.'
          : card.investigation_only
            ? 'Recorded. The BA records the result next. Finish now.'
            : gated && designRoute === 'architect'
              ? 'Recorded. Another architect reviews your design next. Finish now.'
              : gated && designRoute === 'ada'
                ? 'Recorded. Ada decides the design at the design gate. Finish now.'
                : gated
                  ? testsOnly
                    ? "Recorded. The card waits at the design gate for the owner's approval; after it the tester works the build stage (tests-only). Finish now."
                    : "Recorded. The card waits at the design gate for the owner's approval. Finish now."
                  : testsOnly
                    ? 'Recorded. The card is tests-only: the tester works the build stage with your design. Finish now.'
                    : 'Recorded. The card goes to the builder with your design. Finish now.';
        // Over budget (not held, the owner has not kept it as one card): the design is not handed on. The first time the
        // architect's needs-split question is raised; a card that already went to the BA once goes to the owner.
        if (!holdDesign && designSize?.split === 'split' && designSize.proposal) {
          if (await needsSplitTakenFor(tx, card)) {
            splitTaken = designSize.proposal;
          } else {
            after.push(
              ...(await needsSplitQuestionEvents(
                ctx,
                tx,
                card,
                agent,
                shift.id,
                designSize.sizing,
                designSize.proposal,
                outcome.id,
              )),
            );
          }
          stopForSplit = true;
          acceptMessage =
            "Recorded. The estimate is over the project's size budget: the needs-split question is raised in your name. Finish now.";
        } else if (!holdDesign && designSize?.split === 'continued') {
          followUps.push(
            cardMessage(
              card,
              { kind: 'agent', agentId: agent.id },
              'comment',
              'Over budget; the owner kept the card as one card.',
            ),
          );
        }
      }
      main = holdDesign
        ? mk({ type: 'DesignHeld', payload: { cardId, dependencies: holdDesign, agentId: agent.id } })
        : stopForSplit
          ? undefined
          : mk({
              type: 'StageCompleted',
              payload: {
                cardId,
                fromStage: card.stage,
                toStage: resolved.toStage,
                outcome: mainOutcome?.id ?? outcome.id,
                ...((mainOutcome ? mainOutcome.rework : outcome.rework) ? { rework: true } : {}),
                ...mergeReviewedSha(card, shift, outcome.kind),
              },
            });
      if (outcome.effect === 'resume_parent' && card.parent_card_id) {
        const parent = await one(tx, 'SELECT * FROM cards WHERE id=$1 FOR UPDATE', [card.parent_card_id]);
        if (parent && parent.status === 'waiting') {
          after.push({
            streamId: streamId.card(parent.id),
            event: {
              type: 'ChildCardResolved',
              payload: { cardId: parent.id, childCardId: cardId, toStage: 'test' },
            },
            actor,
            scope,
          });
          after.push(
            cardMessage(
              parent,
              { kind: 'system' },
              'system',
              `${card.ref} (${card.title}) passed review: ${parent.ref} is back in the Test queue.`,
            ),
          );
        }
      }
      break;
    case 'DigestPosted': {
      const project = await one(tx, 'SELECT * FROM projects WHERE id=$1', [card.project_id]);
      const digest = await buildDigestEvents(tx, {
        card,
        agent,
        project: project as Row,
        note: report.note,
        data: payloadData as DigestData,
        now: ctx.clock.now(),
      });
      if (!digest.ok) return { accepted: false, error: digest.error };
      main = digest.events[0] as AppendInput;
      followUps.push(...digest.events.slice(1));
      acceptMessage = `${digest.summary} Finish now.`;
      break;
    }
    case 'CardFinalized': {
      // The BA's finalize queue: the completion action goes to the card's workstation (a large merge to the desk).
      const fin = await baFinalizeEvents(tx, {
        card,
        agent,
        action: payloadData.action,
        note: report.note,
        checklist: RequirementChecklistSchema.safeParse(payloadData.checklist).data,
        now: ctx.clock.now(),
      });
      if (!fin.ok) return { accepted: false, error: fin.error };
      mains = fin.events;
      handoffData = { action: fin.action };
      acceptMessage = fin.message;
      break;
    }
    case 'ResearchPublished': {
      const project = await one(tx, 'SELECT * FROM projects WHERE id=$1', [card.project_id]);
      const pub = buildPublicationEvents({ card, agent, project: project as Row, data: payloadData });
      if (!pub.ok) return { accepted: false, error: pub.error };
      main = pub.events[0] as AppendInput;
      followUps.push(...pub.events.slice(1));
      handoffData = pub.handoffData;
      acceptMessage = `${pub.summary} Finish now.`;
      break;
    }
    default:
      return {
        accepted: false,
        error: `outcome '${outcome.id}' (${outcome.event}) is not supported by this server version yet`,
      };
  }

  // GWP-744: a check that timed out at first because the machine was overloaded and passed on its retry: the card says so
  const overloadNote = outcome.kind === 'success' ? passedAfterOverloadNote(msg.checks ?? []) : null;
  if (overloadNote) followUps.push(cardMessage(card, { kind: 'system' }, 'system', overloadNote));
  if (otherChecks) handoffData = { ...handoffData, handoffChecks: msg.checks };

  await ctx.store.append(
    [
      mk({
        type: 'HandoffWritten',
        payload: {
          cardId,
          handoffId,
          shiftId: shift.id,
          agentId: agent.id,
          stage: card.stage,
          outcome: outcome.id,
          note: report.note,
          data: handoffData,
        },
      }),
      ...beforeMain,
      ...(mains ?? (main ? [main] : [])),
      ...followUps,
      mk({
        type: 'ClaimReleased',
        payload: {
          cardId,
          claimId: card.claim_id,
          agentId: agent.id,
          reason: 'handoff',
          lastHandoffId: handoffId,
        },
      }),
      ...after,
    ],
    { tx },
  );
  if (splitTaken) await needsSplitTakenIn(ctx, tx, card, agent, splitTaken, outcome.id);
  // A stage that ran against the project's environment is over: stop it (kept for a while after a failure).
  if ((await stageEnvironmentOf(tx, card)) === 'project') {
    const nudge = await endTestEnvironmentIn(ctx, tx, card, outcome.kind === 'failure');
    // after the commit, or the runner may fetch its queue before the run.stop is visible
    if (nudge) afterCommit(tx, () => deliver(ctx, [nudge]));
  }
  return { accepted: true, ...(acceptMessage ? { message: acceptMessage } : {}) };
}

/** Why a review verdict cannot be taken: the evidence, the branch and the commit the reviewer read must be one commit. */
export function reviewShaProblem(card: Row, shift: Row): string | null {
  const ev = card.build_evidence as { sha?: string } | null;
  const head = card.head_sha as string | null;
  if (!ev?.sha || !head) return null;
  if (ev.sha !== head)
    return `the build evidence is for commit ${ev.sha.slice(0, 10)} but the card branch is at ${head.slice(0, 10)}: the code changed after the builder's evidence. Request changes so the builder runs the build and tests again and hands off`;
  const read = shift.start_sha as string | null;
  if (read && read !== head)
    return `you read commit ${read.slice(0, 10)} but the card branch is at ${head.slice(0, 10)} now: this verdict is not for the commit that will merge. Finish the shift without a verdict; the card is reviewed again`;
  return null;
}

const SHA_RE = /^[0-9a-f]{7,64}$/;
const shaOrNull = (v: unknown): string | null => (typeof v === 'string' && SHA_RE.test(v) ? v : null);
const withSha = (sha: string | null): { sha?: string } => (sha ? { sha } : {});

/**
 * A merge review that approves a resolved merge makes the merge it read the reviewed commit (the earlier approvals stand
 * for the card's own changes; the review of the resolution covers what the merge brought in). Every other completion
 * leaves the reviewed commit as it is.
 */
export function mergeReviewedSha(card: Row, shift: Row, kind: string): { reviewedSha?: string } {
  if (card.stage !== 'merge_review' || kind !== 'success') return {};
  const sha = verdictSha(card, shift);
  return sha ? { reviewedSha: sha } : {};
}

/** The commit a review verdict is for: the one the review shift started at (lean team), else the card's head. */
export function verdictSha(card: Row, shift: Row): string | null {
  return shaOrNull(shift.start_sha) ?? shaOrNull(card.head_sha);
}

/**
 * The commit a test pass is for: the one the test shift started at, which the server observed and the review is bound
 * to. Commits the tester made during the shift (spec edits) are not taken on the tester's word: the pass also records
 * the head the runner measured at the report (`TestPassed.headSha`), and the next shift keeps the pass at exactly that
 * commit when its changes since the start are tests and documents only (`testerCommitCarry`). A fresh pass therefore
 * never lapses at the next gate just because the tester committed, while anyone else's later commit still lapses it.
 */
export function testedSha(card: Row, shift: Row): string | null {
  return verdictSha(card, shift);
}

export { type VerdictKind, verdictKindOf };

/** A review or test verdict must name the commit it is for: no head, no verdict (fail closed, never filled in here). */
export function verdictHeadMissing(
  card: Row,
  kind: VerdictKind | null,
  reported: string | undefined,
): string | null {
  if (!kind || shaOrNull(reported)) return null;
  return `${VERDICT_HEAD_MISSING}: the ${kind} verdict for ${card.ref} arrived without the head commit it is for, so it is not recorded and ${card.ref} stays in ${card.stage}. Send the verdict again; the runner attaches the head of the card branch (if it keeps failing, update the runner on this workstation)`;
}

/**
 * A review verdict is refused when the runner measured another head at the report than the review read (the branch
 * moved during the review); a test pass is refused when the review it builds on is for another commit than the tests
 * started at. A verdict without a reported head never gets here (`verdictHeadMissing` refuses it first); a card with no
 * recorded head yet only skips the comparison.
 */
export function verdictHeadProblem(card: Row, shift: Row, reported: string | undefined): string | null {
  if (!card.head_sha) return null;
  const read = verdictSha(card, shift);
  if (REVIEW_STAGES.has(card.stage)) {
    const now = shaOrNull(reported);
    if (now && read && now !== read)
      return `the card branch moved during the review (you read ${read.slice(0, 10)}, it is at ${now.slice(0, 10)}): no verdict is recorded. Finish the shift without a verdict; the card is reviewed again`;
    return null;
  }
  if (card.stage === 'test') {
    const reviewed = shaOrNull(card.reviewed_sha);
    if (reviewed && read && reviewed !== read)
      return `the review is for ${reviewed.slice(0, 10)} but the tests started at ${read.slice(0, 10)}: the code changed after the review, so this test pass is not recorded. Finish the shift; the card goes back to Build`;
  }
  return null;
}

/** A lean team build handoff: the evidence the builder passed, bound to the commit the runner measured, and the high-risk flag. */
function leanHandoff(
  ctx: Ctx,
  agentId: string,
  data: Record<string, any>,
  msg: RunnerToServerOf<'shift.report'>,
  opts?: { allowUnfinished?: boolean },
):
  | { ok: true; evidence: StoredBuildEvidence; highRisk: boolean; highRiskPaths: string[] }
  | { ok: false; error: string } {
  const parsed = BuildEvidenceInputSchema.safeParse(data.buildEvidence);
  const problem = buildEvidenceProblem(parsed.success ? parsed.data : undefined);
  if (problem) return { ok: false, error: problem };
  if (!parsed.success) return { ok: false, error: 'the build evidence is not valid' };
  // The runner already refuses a failed check before it sends the report; this is the server's defence in depth. A report
  // without `checks` (an older runner) is never refused for it.
  const checkProblem = checkEvidenceProblem(msg.checks, msg.checksPolicy, opts);
  if (checkProblem) return { ok: false, error: checkProblem };
  if (!msg.headSha)
    return {
      ok: false,
      error:
        'the runner did not report the commit of this handoff, so the evidence cannot be bound to it: update the runner on this workstation',
    };
  const paths = highRiskPaths(msg.changedPaths ?? []);
  return {
    ok: true,
    evidence: {
      ...parsed.data,
      sha: msg.headSha,
      at: ctx.clock.now().toISOString(),
      agentId,
      ...(msg.checks?.length ? { checks: msg.checks } : {}),
    },
    highRisk: paths.length > 0,
    highRiskPaths: paths,
  };
}

/** Keeps the diff the runner uploaded (capped at 2 MB, cut with a note) for the owner's approval view. */
async function storeCardDiff(
  ctx: Ctx,
  tx: Tx,
  cardId: string,
  sha: string,
  msg: RunnerToServerOf<'shift.report'>,
): Promise<void> {
  if (!msg.diff) return;
  const capped = capDiff(msg.diff.text);
  await exec(
    tx,
    `INSERT INTO card_diffs (card_id, sha, base, body, bytes, truncated, files, created_at, paths)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb)
     ON CONFLICT (card_id) DO UPDATE SET sha=EXCLUDED.sha, base=EXCLUDED.base, body=EXCLUDED.body, bytes=EXCLUDED.bytes,
       truncated=EXCLUDED.truncated, files=EXCLUDED.files, created_at=EXCLUDED.created_at, paths=EXCLUDED.paths`,
    [
      cardId,
      sha,
      msg.diff.base,
      capped.text,
      Math.max(msg.diff.bytes, capped.bytes),
      msg.diff.truncated || capped.truncated,
      msg.diffStats?.files ?? 0,
      ctx.clock.now(),
      JSON.stringify(msg.changedPaths ?? []),
    ],
  );
}

// ----------------------------------------------------------------------------- shift lifecycle

export async function markShiftAccepted(ctx: Ctx, ws: WsRef, shiftId: string) {
  await exec(
    ctx.pool,
    'UPDATE shifts SET accepted_at=$3 WHERE id=$1 AND workstation_id=$2 AND accepted_at IS NULL',
    [shiftId, ws.id, ctx.clock.now()],
  );
  // A20: a DevOps shift the runner accepted passed its grant gate: parked work of that key resumes. The runner's hold
  // path (holdDevopsShift) sends its accept only after the gate and the box route passed (refusals return earlier), so
  // a held shift proves the grant and the box too.
  await resumeOnAccepted(ctx, ws, shiftId);
}

export async function applyShiftStarted(ctx: Ctx, tx: Tx, ws: WsRef, msg: RunnerToServerOf<'shift.started'>) {
  const s = await one(tx, 'SELECT * FROM shifts WHERE id=$1 AND workstation_id=$2', [msg.shiftId, ws.id]);
  if (!s || s.status === 'ended') return;
  const card = s.card_id ? await one(tx, 'SELECT * FROM cards WHERE id=$1', [s.card_id]) : undefined;
  await exec(
    tx,
    'UPDATE shifts SET accepted_at = COALESCE(accepted_at, $2), local_hold_at = NULL WHERE id=$1',
    [s.id, ctx.clock.now()],
  );
  if (s.kind === 'devops') {
    const p = await one(
      tx,
      `SELECT * FROM devops_parks WHERE workstation_id=$1 AND org_id=$2 AND agent_id=$3 AND resumed_at IS NULL FOR UPDATE`,
      [ws.id, s.org_id, s.agent_id],
    );
    if (p) await resumePark(ctx, tx, p, 'shift_accepted');
  }
  const created = msg.branchCreated;
  // The upload step of a later game-files version: its commit is recorded once (a rebuild reports the same one).
  const gameFilesNew =
    card && msg.gameFiles ? await recordGameFilesStarted(tx, card.id, msg.gameFiles) : false;
  await ctx.store.append(
    [
      ...(card && msg.gameFiles && gameFilesNew ? [gameFilesStartedMessage(card, msg.gameFiles)] : []),
      ...(card?.repo_id && msg.originBranches
        ? [
            {
              streamId: streamId.project(card.project_id),
              event: {
                type: 'ProjectRepoBranchesObserved' as const,
                payload: { projectId: card.project_id, repoId: card.repo_id, branches: msg.originBranches },
              },
              actor: runnerActor(ws.id),
              scope: projectScope(card.org_id, card.project_id),
            },
          ]
        : []),
      ...(card && msg.syncMain ? await mainSyncEvents(tx, ws, card, msg.syncMain) : []),
      // The card branch could not be brought up to date with the working branch (a conflict): a note on the card.
      ...(card && msg.branchUpdate?.result === 'conflict' ? [branchUpdateConflictMessage(card, msg)] : []),
      // The runner could not fully prepare the new card worktree (submodules, dependencies): a note on the card.
      ...(card && msg.worktreePrep && !msg.worktreePrep.ok
        ? [
            cardMessage(
              card,
              { kind: 'system' },
              'system',
              `The runner could not fully prepare the new worktree of ${card.ref}: ${msg.worktreePrep.steps
                .filter((x) => x.status === 'failed')
                .map((x) => `${x.name}${x.detail ? ` (${x.detail.slice(0, 300)})` : ''}`)
                .join('; ')}. The agent was told; it asks DevOps for what is missing if it needs it.`,
              { worktreePrep: msg.worktreePrep },
            ),
          ]
        : []),
      ...(card && created
        ? [
            cardMessage(
              card,
              { kind: 'system' },
              'system',
              `Created working branch ${created.base} from ${created.from}${created.pushed ? ' and pushed it to origin' : ''}: it did not exist in the repository.${created.mainBranchSet === false ? ` The main branch is not set for this repository, so the runner used the host's default (${created.from}).` : ''}`,
              { branchCreated: created },
            ),
            ...(card.repo_id
              ? [
                  {
                    streamId: streamId.project(card.project_id),
                    event: {
                      type: 'ProjectRepoWorkingBranchCreated' as const,
                      payload: {
                        projectId: card.project_id,
                        repoId: card.repo_id,
                        workingBranch: created.base,
                        from: created.from,
                        pushed: created.pushed,
                      },
                    },
                    actor: runnerActor(ws.id),
                    scope: projectScope(card.org_id, card.project_id),
                  },
                ]
              : []),
            ...(created.mainBranchSet === false ? [mainBranchUnsetNotice(card, created.from)] : []),
          ]
        : []),
      {
        streamId: streamId.shift(s.id),
        event: {
          type: 'ShiftStarted',
          payload: {
            shiftId: s.id,
            agentId: s.agent_id,
            workstationId: s.workstation_id,
            cardId: s.card_id ?? undefined,
            kind: s.kind,
            stage: s.stage ?? undefined,
            runtime: s.runtime,
            model: s.model,
            overflow: s.overflow,
            runtimeSessionId: msg.runtimeSessionId,
            worktree: msg.worktree,
          },
        },
        actor: runnerActor(ws.id),
        scope: card ? projectScope(card.org_id, card.project_id) : orgScope(s.org_id),
      },
      // Build ahead: the runner cut the card branch from its base card's reviewed commit (or verified it contains it).
      ...(card && msg.worktree?.stackedOn ? await stackedEvents(tx, ws, card, msg.worktree.stackedOn) : []),
      ...(card && msg.worktree
        ? await leanHeadEvents(
            tx,
            ws,
            card,
            s,
            msg.worktree,
            msg.approvalDiff,
            msg.verdictDiffs,
            await classicBound(tx, card),
          )
        : []),
    ],
    { tx },
  );
}

/**
 * Build ahead: `CardStacked` the first time a card's branch is confirmed on its base card's commit (the base card is
 * named by its ref in the card's organization). A card that is already stacked on that card is not stacked again.
 */
export async function stackedEvents(
  tx: Tx,
  ws: WsRef,
  card: Row,
  stackedOn: { baseCardRef: string; baseSha: string },
): Promise<AppendInput[]> {
  const base = await one<{ id: string; stack_chain: string[] | null }>(
    tx,
    'SELECT id, stack_chain FROM cards WHERE org_id=$1 AND ref=$2 AND id <> $3',
    [card.org_id, stackedOn.baseCardRef, card.id],
  );
  if (!base || card.stack_base_card_id) return [];
  return [
    {
      streamId: streamId.card(card.id),
      event: {
        type: 'CardStacked',
        payload: {
          cardId: card.id,
          baseCardId: base.id,
          baseSha: stackedOn.baseSha,
          chain: [base.id, ...(base.stack_chain ?? [])],
        },
      },
      actor: runnerActor(ws.id),
      scope: projectScope(card.org_id, card.project_id),
    },
  ];
}

/**
 * lean team: the commit a card shift started at against the commit the server knows. A clean rebase, a documentation commit
 * and a builder's own commits move the head and are recorded (the evidence and the approvals follow a rebase and a
 * documentation commit). A review shift that finds the branch at another commit than the build evidence is not for the
 * commit that will merge: the card goes back to Build for fresh evidence and the shift is released (the runner stops it).
 * Lean team: only a card that already has a recorded head is looked at. Classic workflows with verdicts (code v1 to v5 and
 * variants on them, `classic`): a card with no recorded head yet is observed for the first time (no `from`), and its
 * review and test verdicts are carried or lapsed by the same rules.
 */
async function leanHeadEvents(
  tx: Tx,
  ws: WsRef,
  card: Row,
  s: Row,
  wt: NonNullable<RunnerToServerOf<'shift.started'>['worktree']>,
  approvalDiff?: RunnerToServerOf<'shift.started'>['approvalDiff'],
  verdictDiffs?: RunnerToServerOf<'shift.started'>['verdictDiffs'],
  classic = false,
): Promise<AppendInput[]> {
  const known = card.head_sha as string | null;
  if (known === wt.headSha) return [];
  // lean team: nothing before the first recorded head. Classic: the first observation, of a real commit only.
  if (!known && (!classic || !SHA_RE.test(wt.headSha))) return [];
  const scope = projectScope(card.org_id, card.project_id);
  const e2eGlobs =
    ((await one(tx, 'SELECT e2e_globs FROM projects WHERE id=$1', [card.project_id]))?.e2e_globs as
      | string[]
      | undefined) ?? [];
  // The owner's approval follows the changed paths, not the source: only tests, docs, changelog and what's-new keep it.
  const approvedSha = card.owner_approved_sha as string | null;
  const carry =
    card.owner_approval_required === true && approvedSha && approvedSha !== wt.headSha
      ? approvalCarry({ approvedSha, headSha: wt.headSha, diff: approvalDiff, e2eGlobs })
      : undefined;
  // The review and test verdicts follow the changed paths too: code lapses the review, a test change the test pass.
  const diffFrom = (from: string) => verdictDiffs?.find((d) => d.from === from);
  const reviewedSha = card.reviewed_sha as string | null;
  const review =
    reviewedSha && reviewedSha !== wt.headSha
      ? reviewCarry({ reviewedSha, headSha: wt.headSha, diff: diffFrom(reviewedSha), e2eGlobs })
      : undefined;
  const testedSha = card.tested_sha as string | null;
  const test =
    testedSha && testedSha !== wt.headSha
      ? testerCommitCarry(
          testCarry({ testedSha, headSha: wt.headSha, diff: diffFrom(testedSha), e2eGlobs }),
          {
            testedHeadSha: card.tested_head_sha as string | null,
            headSha: wt.headSha,
            diff: diffFrom(testedSha),
            e2eGlobs,
          },
        )
      : undefined;
  const testerCommit = !!test?.kept && !!testedSha && card.tested_head_sha === wt.headSha;
  const wire = (c: VerdictCarry) =>
    c.kept
      ? { kept: true, from: c.from, paths: c.paths.slice(0, 50), pathCount: c.paths.length }
      : {
          kept: false,
          from: c.from,
          codePaths: c.codePaths.slice(0, 50),
          ...(c.reason ? { reason: c.reason } : {}),
        };
  const observed = (source: 'rebase' | 'docs' | 'bugfix' | 'shift_start' | 'conflict'): AppendInput[] => [
    {
      streamId: streamId.card(card.id),
      event: {
        type: 'CardHeadObserved',
        payload: {
          cardId: card.id,
          sha: wt.headSha,
          source,
          ...(known ? { from: known } : {}),
          ...(review ? { review: wire(review) } : {}),
          ...(test ? { test: wire(test) } : {}),
          ...(carry
            ? {
                ownerApproval: carry.kept
                  ? {
                      kept: true,
                      from: carry.from,
                      paths: carry.paths.slice(0, 50),
                      pathCount: carry.paths.length,
                    }
                  : {
                      kept: false,
                      from: carry.from,
                      codePaths: carry.codePaths.slice(0, 50),
                      ...(carry.reason ? { reason: carry.reason } : {}),
                    },
              }
            : {}),
        },
      },
      actor: runnerActor(ws.id),
      scope,
    },
    ...(carry?.kept
      ? [
          cardMessage(
            card,
            { kind: 'system' },
            'system',
            carry.paths.length > 0
              ? `Owner approval kept: only tests/docs changed since ${carry.from.slice(0, 8)}: ${pathListText(carry.paths)}`
              : `Owner approval kept: no file changed since ${carry.from.slice(0, 8)} (the commit was rewritten)`,
          ),
        ]
      : []),
    ...(testerCommit && test?.kept
      ? [
          cardMessage(
            card,
            { kind: 'system' },
            'system',
            `Test pass kept at ${wt.headSha.slice(0, 10)}: the passing test shift reported this commit and only tests/docs changed since ${test.from.slice(0, 8)}: ${pathListText(test.paths)}`,
          ),
        ]
      : []),
    ...(review?.kept && (!test || test.kept) && !testerCommit
      ? [
          cardMessage(
            card,
            { kind: 'system' },
            'system',
            review.paths.length > 0
              ? `${test ? 'Review and test verdicts' : 'Review verdict'} kept: only ${test ? 'docs' : 'tests/docs'} changed since ${review.from.slice(0, 8)}: ${pathListText(review.paths)}`
              : `${test ? 'Review and test verdicts' : 'Review verdict'} kept: no file changed since ${review.from.slice(0, 8)} (the commit was rewritten)`,
          ),
        ]
      : []),
  ];
  // After the review: code changed since the reviewed commit sends the card back to Build, a test change since the
  // tested commit back to be tested. The head move is recorded first, with the decision.
  if (!REVIEW_STAGES.has(card.stage) && POST_REVIEW_STAGES.has(card.stage)) {
    const lapsed =
      review && !review.kept
        ? { verdict: 'review' as const, cause: review }
        : test && !test.kept && card.stage !== 'test'
          ? { verdict: 'test' as const, cause: test }
          : undefined;
    if (lapsed && !lapsed.cause.kept)
      return [
        ...observed(wt.rebased ? 'rebase' : card.stage === 'docs' ? 'docs' : 'bugfix'),
        ...(await verdictLapsedEvents(
          tx,
          card,
          { verdict: lapsed.verdict, boundSha: lapsed.cause.from, actualSha: wt.headSha },
          {
            codePaths: lapsed.cause.codePaths,
            ...(lapsed.cause.reason ? { reason: lapsed.cause.reason } : {}),
          },
        )),
        ...(await releaseClaimEvents(tx, card, 'runner_rejected', null, 'rejected')),
      ];
  }
  if (wt.rebased) return observed('rebase');
  // A merge review reads the commit DevOps resolved a conflict to: the branch moved on purpose, the approvals follow.
  if (card.stage === 'merge_review') return observed('conflict');
  // Never with no recorded head: only lean team cards have build evidence, and they always have a head by now.
  if (REVIEW_STAGES.has(card.stage) && card.build_evidence && known) {
    const text = `The review of ${card.ref} found the card branch at ${wt.headSha.slice(0, 10)} but the build evidence is for ${known.slice(0, 10)}: the code changed after the builder's evidence. The card goes back to Build; the builder runs the build and the unit tests again and hands off.`;
    return [
      {
        streamId: streamId.card(card.id),
        event: {
          type: 'EvidenceLapsed',
          payload: { cardId: card.id, stage: card.stage, expectedSha: known, actualSha: wt.headSha },
        },
        actor: runnerActor(ws.id),
        scope,
      },
      cardMessage(card, { kind: 'system' }, 'system', text),
      ...(await releaseClaimEvents(tx, card, 'runner_rejected', null, 'rejected')),
    ];
  }
  if (card.stage === 'docs') return observed('docs');
  if (card.stage === 'build' || card.stage === 'investigate') return observed('shift_start');
  return observed('bugfix');
}

/**
 * `shift.session`: Claude's session id (only known after `shift.started`), the session's context size and, once, what
 * the runner did with a resume request. Recorded as an event so a replay rebuilds `shifts.runtime_session_id`.
 */
export async function applyShiftSession(
  ctx: Ctx,
  tx: Tx,
  ws: WsRef,
  msg: {
    shiftId: string;
    runtimeSessionId?: string | undefined;
    contextTokens?: number | undefined;
    resume?: RunnerToServerOf<'shift.session'>['resume'];
  },
) {
  const s = await one(tx, 'SELECT * FROM shifts WHERE id=$1 AND workstation_id=$2', [msg.shiftId, ws.id]);
  if (!s) return;
  const card = s.card_id
    ? await one(tx, 'SELECT org_id, project_id FROM cards WHERE id=$1', [s.card_id])
    : undefined;
  await ctx.store.append(
    [
      {
        streamId: streamId.shift(s.id),
        event: {
          type: 'ShiftSessionRecorded',
          payload: {
            shiftId: s.id,
            ...(msg.runtimeSessionId ? { runtimeSessionId: msg.runtimeSessionId } : {}),
            ...(msg.contextTokens !== undefined ? { contextTokens: msg.contextTokens } : {}),
            ...(msg.resume ? { resumeState: msg.resume.state } : {}),
          },
        },
        actor: runnerActor(ws.id),
        scope: card ? projectScope(card.org_id, card.project_id) : orgScope(s.org_id),
      },
    ],
    { tx },
  );
}

/** `shift.started.branchUpdate` with a conflict: the card thread says which files and that the builder resolves it first. */
/** `shift.started.gameFiles`, once per version: what the runner did with the person's new game files. */
export function gameFilesStartedMessage(
  card: Row,
  g: NonNullable<RunnerToServerOf<'shift.started'>['gameFiles']>,
): AppendInput {
  const files = g.files ?? [];
  const text =
    g.result === 'merging'
      ? `The runner built the commit of the new game files (${g.commitSha.slice(0, 9)}) and started merging it into the card branch; ${files.length} file(s) changed on both sides are left for the builder to resolve.`
      : g.result === 'merged'
        ? `The runner built the commit of the new game files (${g.commitSha.slice(0, 9)}) and merged it into the card branch.`
        : `The card branch already holds the commit of the new game files (${g.commitSha.slice(0, 9)}).`;
  return cardMessage(card, { kind: 'system' }, 'system', text, {
    gameFiles: { versionId: g.versionId, result: g.result, commitSha: g.commitSha, fileCount: files.length },
  });
}

export function branchUpdateConflictMessage(card: Row, msg: RunnerToServerOf<'shift.started'>): AppendInput {
  const u = msg.branchUpdate!;
  const files = u.files ?? [];
  const working = msg.worktree?.baseBranch ?? 'the working branch';
  return cardMessage(
    card,
    { kind: 'system' },
    'system',
    `The card branch could not be brought up to date with origin's ${working}${u.tip ? ` ${u.tip.slice(0, 9)}` : ''}: the merge conflicts${files.length ? ` in ${files.slice(0, 10).join(', ')}${files.length > 10 ? ` and ${files.length - 10} more` : ''}` : ''}. The branch was left${u.from ? ` at ${u.from.slice(0, 9)}` : ' as it was'}; the builder resolves the conflict first.`,
    { branchUpdate: u },
  );
}

const SYNC_NOTES: Record<NonNullable<RunnerToServerOf<'shift.started'>['syncMain']>['result'], string> = {
  merged_into_working:
    'The latest main branch was merged into the working branch and pushed before work started.',
  merged_into_card:
    'The working branch could not take the main branch directly (protected or moved), so the latest main branch was merged into the card branch.',
  conflict_in_card:
    'Merging the latest main branch conflicts: the merge is left in the card worktree for the architect to resolve.',
  skipped_conflict:
    'The latest main branch conflicts with the working branch and no architect is on this card: it was not merged, the work goes ahead on the working branch as it is.',
};

/** `shift.started.syncMain`: records what the "merge latest main first" step did, as a thread note and, when skipped, a desk notice. */
async function mainSyncEvents(
  tx: Tx,
  ws: WsRef,
  card: Row,
  sync: NonNullable<RunnerToServerOf<'shift.started'>['syncMain']>,
): Promise<AppendInput[]> {
  if (!card.repo_id) return [];
  const repo = await one(tx, 'SELECT name, main_branch, working_branch FROM project_repos WHERE id=$1', [
    card.repo_id,
  ]);
  const project = await one(tx, 'SELECT working_branch FROM projects WHERE id=$1', [card.project_id]);
  const files = sync.files ?? [];
  const events: AppendInput[] = [
    {
      streamId: streamId.card(card.id),
      event: {
        type: 'CardMainSynced',
        payload: {
          cardId: card.id,
          repoId: card.repo_id,
          result: sync.result,
          ...(repo?.main_branch ? { mainBranch: repo.main_branch } : {}),
          workingBranch: repo?.working_branch ?? project?.working_branch,
          ...(sync.commit ? { commit: sync.commit } : {}),
          ...(files.length ? { files } : {}),
        },
      },
      actor: runnerActor(ws.id),
      scope: projectScope(card.org_id, card.project_id),
    },
    cardMessage(
      card,
      { kind: 'system' },
      'system',
      `${SYNC_NOTES[sync.result]}${files.length ? ` Files: ${files.slice(0, 10).join(', ')}.` : ''}`,
    ),
  ];
  if (sync.result === 'skipped_conflict') {
    const deskItemId = randomUUID();
    events.push({
      streamId: streamId.desk(deskItemId),
      event: {
        type: 'DeskItemCreated',
        payload: {
          deskItemId,
          kind: 'alert',
          subkind: DESK_SUBKIND.mainMergeSkipped,
          title: `${card.ref}: main could not be merged into the working branch`,
          body: `The latest main branch conflicts with the working branch${repo?.name ? ` of ${repo.name}` : ''}${files.length ? ` in ${files.slice(0, 10).join(', ')}` : ''}. ${card.ref} was built on the working branch without it; merge main into the working branch by hand or switch on Investigate & design so the architect can resolve it.`,
          options: [],
          blocking: false,
          pinned: false,
          cardId: card.id,
          projectId: card.project_id,
          affectedCardIds: [],
          askedBy: { kind: 'system' },
        },
      },
      actor: SYSTEM_ACTOR,
      scope: projectScope(card.org_id, card.project_id),
    });
  }
  return events;
}

/** A working branch was created from the host's default because the project has no main branch set: tell the owner. */
function mainBranchUnsetNotice(card: Row, from: string): AppendInput {
  const deskItemId = randomUUID();
  return {
    streamId: streamId.desk(deskItemId),
    event: {
      type: 'DeskItemCreated',
      payload: {
        deskItemId,
        kind: 'alert',
        subkind: DESK_SUBKIND.mainBranchUnset,
        title: `${card.ref}: working branch created without a main branch set`,
        body: `The working branch was created from ${from}, the host's default, because no main branch is set for the repository. If ${from} is not your main branch, set it in Project settings.`,
        options: [],
        blocking: false,
        pinned: false,
        cardId: card.id,
        projectId: card.project_id,
        affectedCardIds: [],
        askedBy: { kind: 'system' },
      },
    },
    actor: SYSTEM_ACTOR,
    scope: projectScope(card.org_id, card.project_id),
  };
}

/** One open alert per workstation and project when the runner refuses to commit for lack of an identity (backlog #65). */
async function noCommitIdentityNotice(tx: Tx, ws: WsRef, card: Row): Promise<AppendInput[]> {
  const w = await one<{ name: string }>(tx, 'SELECT name FROM workstations WHERE id=$1', [ws.id]);
  const title = `Nothing can be committed on ${w?.name ?? 'a computer'}: no commit identity is set`;
  const open = await one(
    tx,
    `SELECT id FROM desk_items WHERE project_id=$1 AND subkind=$2 AND status='open' AND title=$3`,
    [card.project_id, DESK_SUBKIND.noCommitIdentity, title],
  );
  if (open) return [];
  const deskItemId = randomUUID();
  return [
    {
      streamId: streamId.desk(deskItemId),
      event: {
        type: 'DeskItemCreated',
        payload: {
          deskItemId,
          kind: 'alert',
          subkind: DESK_SUBKIND.noCommitIdentity,
          title,
          body: NO_COMMIT_IDENTITY_MESSAGE,
          options: [],
          blocking: false,
          pinned: false,
          cardId: card.id,
          projectId: card.project_id,
          affectedCardIds: [],
          askedBy: { kind: 'system' },
        },
      },
      actor: SYSTEM_ACTOR,
      scope: projectScope(card.org_id, card.project_id),
    },
  ];
}

/** One open alert per project and reason when a shift stopped because the project's selected app could not be used. */
async function appIdentityFailedNotice(tx: Tx, card: Row, detail: string): Promise<AppendInput[]> {
  return appIdentityAlertEvents(tx, {
    orgId: card.org_id as string,
    projectId: card.project_id as string,
    cardId: card.id as string,
    detail,
    what: 'Shifts',
  });
}

/** Workstations the rejection queued runner commands for: the handler delivers to them after the commit. */
export interface ShiftRejectedResult {
  deliverTo: string[];
}

export async function applyShiftRejected(
  ctx: Ctx,
  tx: Tx,
  ws: WsRef,
  msg: RunnerToServerOf<'shift.rejected'>,
): Promise<ShiftRejectedResult | undefined> {
  const deliverTo = new Set<string>();
  const s = await one(tx, 'SELECT * FROM shifts WHERE id=$1 AND workstation_id=$2', [msg.shiftId, ws.id]);
  // The person at the computer denied a held DevOps request (`guildwise-runner devops deny`): the same state as a web
  // cancel, also when the server had already ended that shift (re-queued between shifts).
  if (msg.cancelled && msg.refusedLocally && (s?.kind === 'devops' || msg.requestId)) {
    const r = await one(
      tx,
      `SELECT r.*, u.display_name AS ws_user_name FROM devops_requests r
         JOIN workstations w ON w.id = r.workstation_id JOIN users u ON u.id = w.user_id
        WHERE r.workstation_id=$1 AND r.status IN ('queued','running','needs_approval')
          AND (r.id = $2 OR (r.shift_id = $3 AND $2::uuid IS NULL)) FOR UPDATE OF r`,
      [ws.id, msg.requestId ?? null, msg.shiftId],
    );
    if (r) {
      await cancelDevopsRequestIn(
        ctx,
        tx,
        r,
        { kind: 'workstation', userId: ws.userId, name: r.ws_user_name },
        'workstation',
        { notifyRunner: false },
      );
      return;
    }
  }
  if (!s || s.status === 'ended') return;
  // An account that is out (or missing) is known to the dispatcher at once (docs/design/claude-accounts.md 2.4).
  const accountKey = msg.accountKey ?? s.account_key ?? undefined;
  if (accountKey && msg.reason === 'usage_limited')
    await markAccountOut(
      tx,
      ws.id,
      accountKey,
      {
        usage: 'limited',
        limitedUntil: msg.limitedUntil ?? new Date(ctx.clock.now().getTime() + 3_600_000).toISOString(),
      },
      s.runtime,
    );
  else if (accountKey && msg.reason === 'auth_expired')
    await markAccountOut(tx, ws.id, accountKey, { login: 'expired' }, s.runtime);
  else if (
    accountKey &&
    msg.reason === 'runtime_unavailable' &&
    (msg.detail ?? '').startsWith('account_missing:')
  )
    await markAccountOut(tx, ws.id, accountKey, { login: 'none' }, s.runtime);
  if (s.kind === 'devops') {
    // A20: a missing grant or box setup parks the work of that key instead of offering it again every 40 s
    const dShift = { id: s.id as string, org_id: s.org_id as string, agent_id: s.agent_id as string };
    const block = classifyDevopsRejection(msg, dShift);
    const park = block
      ? await parkOnRejection(
          ctx,
          tx,
          ws,
          dShift,
          block,
          ctx.services.runners.get(ws.id)?.pushesDevopsState === true,
        )
      : undefined;
    // GWP-562: refused for the DevOps runtime: the request is closed with the reason (a park keeps priority)
    const refusedWhy = block ? null : runtimeRefusalOf(msg);
    await ctx.store.append(
      await endDevopsShift(tx, s, 'rejected', {
        finalText: msg.detail,
        ...(park ? { parkedMessage: park.first ? park.text : '' } : {}),
        ...(refusedWhy ? { runtimeRefused: { runtime: String(s.runtime ?? ''), why: refusedWhy } } : {}),
        ...(msg.refusedLocally ? { refusedLocally: true } : {}),
        // T9: a usage limit or an expired login still reports what the card worktree check could not revert
        ...(msg.guardViolations?.length ? { guardViolations: msg.guardViolations } : {}),
      }),
      { tx },
    );
    return;
  }
  if (s.kind === 'question') {
    await ctx.store.append(endQuestionShift(s, 'rejected'), { tx });
    return;
  }
  if (s.kind === 'consult') {
    await ctx.store.append(endQuestionShift(s, 'rejected'), { tx });
    if (s.consultation_id) {
      await recordConsultationRefusal(ctx, tx, {
        consultationId: s.consultation_id,
        shiftId: s.id,
        rule: 'guard',
        detail: `the runner refused the consult shift: ${msg.reason}${msg.detail ? ` (${msg.detail})` : ''}`,
      });
      await recordConsultShiftMissed(ctx, tx, s.consultation_id, s.id);
    }
    return;
  }
  if (s.kind === 'ba_task') {
    await ctx.store.append(await endBaTaskShift(tx, s, 'rejected'), { tx });
    return;
  }
  if (s.kind === 'release_prep') {
    await endReleasePrepShift(ctx, tx, s, 'rejected', {
      rejection: { reason: msg.reason, ...(msg.detail ? { detail: msg.detail } : {}) },
    });
    return;
  }
  if (s.kind === 'ceo') {
    const error = rejectionText(msg.reason, msg.detail);
    ctx.log.warn(
      { shiftId: s.id, reason: msg.reason, detail: msg.detail },
      'the runner rejected the CEO shift',
    );
    await ctx.store.append(await endCeoShift(tx, s, 'rejected', { error, at: ctx.clock.now() }), { tx });
    return;
  }
  const card = s.card_id
    ? await one(tx, 'SELECT * FROM cards WHERE id=$1 FOR UPDATE', [s.card_id])
    : undefined;
  if (!card || card.claim_shift_id !== s.id) {
    await ctx.store.append([await shiftEndedFor(tx, s, 'rejected')], { tx });
    return;
  }
  const extra: AppendInput[] = [];
  // A conflict only with files. A `rebase_conflict` without them (an older runner) or a `worktree_failed` carrying
  // `rebaseError` is a workstation problem: the worktree_failed route (back-off, storm desk item), never Rework.
  const fileLessConflict = msg.reason === 'rebase_conflict' && !isRealConflict(msg.conflictedFiles);
  const rebaseFailed = fileLessConflict || (msg.reason === 'worktree_failed' && !!msg.rebaseError);
  if (msg.reason === 'rebase_conflict' && isRealConflict(msg.conflictedFiles)) {
    extra.push(
      ...rebaseConflictEvents(card, ws.id, card.stage, card.base_branch ?? '', msg.conflictedFiles),
      ...(await cardConflictAttemptEvents(
        ctx,
        tx,
        card,
        ws.id,
        card.stage,
        card.base_branch ?? '',
        msg.conflictedFiles,
      )),
    );
  } else if (msg.reason === 'environment_not_ready' && msg.environment) {
    if (['run_plan_missing', 'run_failed', 'target_unreachable'].includes(msg.environment.problem)) {
      const run = await runProblemEvents(ctx, tx, card, msg.environment);
      extra.push(...run.events);
      for (const id of run.workstationIds) deliverTo.add(id);
    } else extra.push(...(await environmentNotReadyEvents(ctx, tx, ws, card, msg.environment)));
  }
  let rejection: { reason: string; detail: string; kind?: 'branch'; repoId?: string } | undefined;
  // A capacity limit doing its work is no fault: no back-off, no streak toward the card's Desk item.
  const atLimit = rejectionLimitOf(msg, ctx.services.runners.get(ws.id)?.namesRejectLimits === true);
  if (atLimit) {
    // Parked and retried as before: only the storm counting differs.
  } else if (msg.reason === 'worktree_failed' && msg.branchProblem && card.repo_id) {
    const branch = await branchProblemEvents(ctx, tx, card, msg.branchProblem, ws.id);
    extra.push(...branch.events);
    rejection = branch.rejection;
  } else if (
    (fileLessConflict ||
      ['repo_missing', 'worktree_failed', 'runtime_unavailable', 'internal'].includes(msg.reason)) &&
    // An account the runner does not have is a race the next pass settles (the account is marked out above): no penalty.
    !(msg.reason === 'runtime_unavailable' && (msg.detail ?? '').startsWith('account_missing:'))
  ) {
    rejection = { reason: msg.reason, detail: msg.detail ?? msg.reason.replaceAll('_', ' ') };
    // Every kind of rejection that will not fix itself holds the card back (1 min, doubling, up to 1 h), not only a
    // missing branch: 958 rejections in 10 hours came from a card that was claimed again every tick.
    extra.push(...rejectionBackoffEvents(ctx, card));
  }
  // Three identical rejections in a row: one desk item for the manager (further ones only raise its counter).
  if (rejection) {
    const same =
      card.last_rejection?.reason === rejection.reason && card.last_rejection?.detail === rejection.detail;
    const streak = Number(card.retry_failures ?? 0) + 1;
    if (same && streak >= REJECTION_DESK_AT) await raiseRejectionStormItem(ctx, tx, card, rejection, streak);
  }
  ctx.log.warn(
    { shiftId: s.id, cardId: card.id, ref: card.ref, reason: msg.reason, detail: msg.detail },
    'the runner rejected the shift',
  );
  const noIdentity =
    msg.reason === 'internal' && (msg.detail ?? '').startsWith(`${NO_COMMIT_IDENTITY_CODE}:`);
  if (noIdentity) extra.push(...(await noCommitIdentityNotice(tx, ws, card)));
  const appFailed =
    msg.reason === 'internal' && (msg.detail ?? '').startsWith(`${APP_IDENTITY_FAILED_CODE}:`);
  if (appFailed) extra.push(...(await appIdentityFailedNotice(tx, card, msg.detail ?? '')));
  const text = noIdentity
    ? NO_COMMIT_IDENTITY_MESSAGE
    : appFailed
      ? `The shift was stopped instead of committing under another identity. ${(msg.detail ?? '').slice(`${APP_IDENTITY_FAILED_CODE}:`.length).trim().slice(0, 1000)}\nThe card is back in the queue.`
      : rebaseFailed
        ? `${rebaseErrorText(card.stage, card.base_branch ?? '', {
            rebaseError: msg.rebaseError ?? null,
            detail: msg.detail ?? null,
            fileLessConflict,
          })}\nThe card is back in the queue.`
        : accountKey && accountKey !== 'main' && msg.reason === 'usage_limited'
          ? `Paused: account \`${accountKey}\` reached its usage limit (resets ${(msg.detail ?? '').trim().slice(0, 100) || (msg.limitedUntil ? `${new Date(msg.limitedUntil).toISOString().slice(11, 16)} UTC` : 'at a later time')}). The card is back in the queue without penalty and goes on by itself once the account works again.`
          : accountKey && accountKey !== 'main' && msg.reason === 'auth_expired'
            ? `Paused: the login on account \`${accountKey}\` does not work, so the shift could not run. The card is back in the queue without penalty and resumes once the account is signed in again.`
            : msg.reason === 'usage_limited'
              ? `Paused: the model usage limit resets at ${(msg.detail ?? '').trim().slice(0, 100) || (msg.limitedUntil ? `${new Date(msg.limitedUntil).toISOString().slice(11, 16)} UTC` : 'a later time')}. The card is back in the queue without penalty and work resumes by itself.`
              : msg.reason === 'auth_expired'
                ? 'The Claude login on this computer has expired, so the shift could not run. The card is back in the queue without penalty and resumes once the login works again.'
                : msg.reason === 'busy' && msg.capacity
                  ? await shiftCapMessage(tx, ws.id, msg.capacity)
                  : `Shift rejected by the Guildwise app (${msg.reason}${msg.detail ? `: ${msg.detail}` : ''}); the card is back in the queue.`;
  const released = await releaseClaimEvents(tx, card, 'runner_rejected', text, 'rejected', extra, rejection);
  // The reason is stored on the shift itself (measurement): what the runner said, not only that it said no.
  // The structured code next to it: detectors and reports read the code, never the free text.
  for (const ev of released)
    if (ev.event.type === 'ShiftEnded' && ev.event.payload.shiftId === s.id) {
      ev.event.payload.rejectionReason = `${msg.reason}${msg.detail ? `: ${msg.detail}` : ''}`.slice(0, 600);
      ev.event.payload.rejectionCode = msg.reason;
      if (atLimit) ev.event.payload.rejectionLimit = atLimit;
    }
  await ctx.store.append(released, { tx });
  // The runner could not bring a person's game files in: the version is not added, with its plain reason, and the
  // card that was to bring them in is stopped (the person adds the files again).
  const filesRejected =
    msg.reason === 'internal'
      ? await rejectGameFilesForCard(tx, card.id, msg.detail ?? '', ctx.clock.now())
      : null;
  if (filesRejected) {
    const fresh = await one(tx, 'SELECT * FROM cards WHERE id=$1', [card.id]);
    if (fresh && filesRejected.userId && !['done', 'cancelled'].includes(fresh.status)) {
      const who = { id: filesRejected.userId, displayName: '' };
      const to = await cancelCardIn(ctx, tx, who, fresh, 'game files could not be added', {
        actor: SYSTEM_ACTOR,
        note: "The person's game files could not be added (the files changed on the way or are gone). They can add them again from the project page.",
      });
      if (to) deliverTo.add(to);
    }
  }
  return deliverTo.size ? { deliverTo: [...deliverTo] } : undefined;
}

/**
 * Which capacity limit turned the shift away, from the structured fields only (never the text); null when the refusal
 * is not a limit. A busy from a runner that does not name its limits keeps today's exemption: with its capacity it is
 * the shift limit, without it 'unreported'.
 */
export function rejectionLimitOf(
  msg: { reason: string; atLimit?: string | undefined; capacity?: unknown },
  runnerNamesLimits: boolean,
): string | null {
  if (msg.atLimit) return msg.atLimit;
  if (msg.reason !== 'busy' || runnerNamesLimits) return null;
  return msg.capacity ? 'shifts' : UNREPORTED_REJECTION_LIMIT;
}

/**
 * The card message for a shift the runner turned away at its shift limit: the limit, its source and the shifts that
 * hold the slots (identifiers only, no paths).
 */
export async function shiftCapMessage(
  tx: Tx,
  workstationId: string,
  capacity: ShiftCapacity,
): Promise<string> {
  const ws = await one(tx, 'SELECT name FROM workstations WHERE id=$1', [workstationId]);
  const source = shiftLimitSourceOf(capacity.source);
  const label = source ? SHIFT_LIMIT_SOURCE_LABEL[source] : capacity.source.slice(0, 40);
  const limit = capacity.limit >= UNLIMITED_SHIFTS ? 'no limit' : String(capacity.limit);
  const holders = capacity.holders
    .map((h) => `${h.cardRef ?? h.kind}${h.agentName ? ` (${h.agentName})` : ''}`)
    .join(', ');
  return `Waiting: computer ${ws?.name ?? workstationId} is at its shift limit (${limit}, ${label}; ${capacity.running} running).${holders ? ` Slots held by ${holders}.` : ''} The card is back in the queue.`;
}

/** How many identical rejections of one card in a row raise a desk item. */
export const REJECTION_DESK_AT = 3;

/**
 * One desk item for a card whose shifts keep being rejected for the same reason (a broken worktree, a missing runtime):
 * the dispatcher backs off by itself, but somebody has to fix the cause. Coalesced by card and reason, so later rejections
 * only raise the counter of the open item.
 */
async function raiseRejectionStormItem(
  ctx: Ctx,
  tx: Tx,
  card: Row,
  rejection: { reason: string; detail: string },
  streak: number,
): Promise<void> {
  await raiseOrCoalesce(
    ctx,
    {
      subjectKey: `rejections:${card.id}:${rejection.reason}:${rejection.detail.slice(0, 120)}`,
      orgId: card.org_id,
      kind: 'alert',
      subkind: 'worktree_rejections',
      title: `${card.ref} keeps being turned away: ${rejection.reason.replaceAll('_', ' ')}`,
      body: `The Guildwise app turned down the shifts of ${card.ref} (${card.title}) ${streak} times in a row for the same reason: ${rejection.detail}. The dispatcher holds the card back for longer after each rejection. Fix the cause on the computer (the repository, its worktree, the runtime), or release the back-off on the card page to retry now.`,
      cardId: card.id,
      projectId: card.project_id,
      data: { reason: rejection.reason, detail: rejection.detail },
      actor: SYSTEM_ACTOR,
      scope: projectScope(card.org_id, card.project_id),
    },
    { tx },
  );
}

/**
 * The runner says the card's working branch does not exist in its clone. Asks the manager (one open working-branch
 * question per repository: later rejections add nothing) with the repository's branches as options and its default
 * branch preselected, and holds the card back with a growing pause so the queue is not hammered. A branch the manager
 * confirmed is never changed here: the question offers it, the manager decides.
 */
async function branchProblemEvents(
  ctx: Ctx,
  tx: Tx,
  card: Row,
  problem: {
    base: string;
    defaultBranch?: string | undefined;
    branches: string[];
    createFailed?: string | undefined;
    emptyRepository?: boolean | undefined;
  },
  workstationId: string,
): Promise<{
  events: AppendInput[];
  rejection: { reason: string; detail: string; kind: 'branch'; repoId: string };
}> {
  const repo = await one(tx, 'SELECT * FROM project_repos WHERE id=$1 AND removed_at IS NULL', [
    card.repo_id,
  ]);
  const project = await one(tx, 'SELECT * FROM projects WHERE id=$1', [card.project_id]);
  const where = repo?.name ?? 'the repository';
  const rejection = {
    reason: 'worktree_failed',
    detail: `working branch '${problem.base}' does not exist in ${where}${problem.defaultBranch ? ` (default branch is ${problem.defaultBranch})` : ''}`,
    kind: 'branch' as const,
    repoId: card.repo_id as string,
  };
  const events = rejectionBackoffEvents(ctx, card);
  if (problem.emptyRepository && repo && project) {
    // uat-runner-fixes-3 finding 5: no commit at all is not a wrong branch name. The environment is checked again (the
    // project's cards wait on it there, instead of one worktree_failed shift after another) and the owner is asked once
    // to create the first commit.
    rejection.detail = `${where} is empty: it has no commits yet`;
    events.push(
      ...(await environmentRequestEvents(ctx, tx, project.id, workstationId, 'manual')),
      ...(await emptyRepoNoticeEvents(tx, project, workstationId, {
        repoId: repo.id,
        name: repo.name,
        branch: problem.base,
      })),
    );
    return { events, rejection };
  }
  if (repo && project) {
    events.push(
      ...(await workingBranchQuestionEvents(ctx, tx, project, repo, {
        reason: repo.working_branch ? 'manual' : 'unconfirmed',
        branches: problem.branches,
        missing: {
          base: problem.base,
          defaultBranch: problem.defaultBranch ?? null,
          cardId: card.id,
          cardRef: card.ref,
          ...(problem.createFailed ? { createFailed: problem.createFailed } : {}),
        },
      })),
    );
  }
  return { events, rejection };
}

export async function applyShiftEnded(ctx: Ctx, tx: Tx, ws: WsRef, msg: RunnerToServerOf<'shift.ended'>) {
  const s = await one(tx, 'SELECT * FROM shifts WHERE id=$1 AND workstation_id=$2', [msg.shiftId, ws.id]);
  if (s?.status === 'ended') {
    // The server already ended this shift (a lost lease, a timeout) and priced it at zero; the runner now says what it
    // used (a crashed shift still burned tokens): record it once.
    const used =
      msg.usage.inputTokens + msg.usage.outputTokens + msg.usage.cacheReadTokens + msg.usage.cacheWriteTokens;
    const had =
      Number(s.tokens_input) +
      Number(s.tokens_output) +
      Number(s.tokens_cache_read) +
      Number(s.tokens_cache_write);
    if (used > 0 && had === 0)
      await ctx.store.append(
        [
          {
            streamId: streamId.shift(s.id),
            event: { type: 'ShiftUsageRecorded', payload: { shiftId: s.id, usage: msg.usage } },
            actor: runnerActor(ws.id),
            scope: { orgId: s.org_id, projectId: null, audience: 'org' },
          },
        ],
        { tx },
      );
    return;
  }
  if (!s) return;
  // What the shift took to find its way in the code (docs/design/project-graphs.md section 11): numbers beside the billed tokens.
  if (msg.context && msg.context.graphArm !== 'none' && s.kind === 'card' && s.card_id) {
    const c = await one(tx, 'SELECT project_id FROM cards WHERE id=$1', [s.card_id]);
    const projectId = s.project_id ?? c?.project_id;
    if (projectId)
      await ctx.store.append(
        [
          {
            streamId: streamId.shift(s.id),
            event: {
              type: 'ShiftContextMeasured',
              payload: {
                shiftId: s.id,
                cardId: s.card_id,
                projectId,
                orgId: s.org_id,
                billedInputTokens:
                  msg.usage.inputTokens + msg.usage.cacheReadTokens + msg.usage.cacheWriteTokens,
                outputTokens: msg.usage.outputTokens,
                ...msg.context,
              },
            },
            actor: runnerActor(ws.id),
            scope: { orgId: s.org_id, projectId, audience: 'project' } as never,
          },
        ],
        { tx },
      );
  }
  if (s.kind === 'devops') {
    await ctx.store.append(
      await endDevopsShift(tx, s, msg.outcome, {
        durationMs: msg.durationMs,
        usage: msg.usage,
        exitCode: msg.exitCode,
        finalText: msg.finalText,
        guardViolations: msg.guardViolations,
      }),
      { tx },
    );
    return;
  }
  if (s.kind === 'release_prep') {
    await endReleasePrepShift(ctx, tx, s, msg.outcome, {
      durationMs: msg.durationMs,
      usage: msg.usage,
      exitCode: msg.exitCode,
      guardViolations: msg.guardViolations,
    });
    return;
  }
  if (s.kind === 'ba_task') {
    await ctx.store.append(
      await endBaTaskShift(tx, s, msg.outcome, {
        durationMs: msg.durationMs,
        usage: msg.usage,
        exitCode: msg.exitCode,
        guardViolations: msg.guardViolations,
      }),
      { tx },
    );
    return;
  }
  if (s.kind === 'ceo') {
    await ctx.store.append(
      await endCeoShift(tx, s, msg.outcome, {
        durationMs: msg.durationMs,
        usage: msg.usage,
        exitCode: msg.exitCode,
        guardViolations: msg.guardViolations,
        at: ctx.clock.now(),
        ...(msg.finalText
          ? { error: `${msg.outcome}: ${msg.finalText.replace(/\s+/g, ' ').slice(0, 400)}` }
          : {}),
      }),
      { tx },
    );
    return;
  }
  if (s.kind === 'question') {
    await ctx.store.append(
      endQuestionShift(s, msg.outcome, {
        durationMs: msg.durationMs,
        usage: msg.usage,
        exitCode: msg.exitCode,
        guardViolations: msg.guardViolations,
      }),
      { tx },
    );
    return;
  }
  if (s.kind === 'consult') {
    await ctx.store.append(
      endQuestionShift(s, msg.outcome, {
        durationMs: msg.durationMs,
        usage: msg.usage,
        exitCode: msg.exitCode,
        guardViolations: msg.guardViolations,
      }),
      { tx },
    );
    if (s.consultation_id) {
      // Every guard finding of the read-only checkout (a written file, a moved ref) is kept on the consultation.
      for (const v of msg.guardViolations ?? [])
        await recordConsultationRefusal(ctx, tx, {
          consultationId: s.consultation_id,
          shiftId: s.id,
          rule: 'guard',
          detail: `${v.rule}: ${v.detail}`,
        });
      // A shift that ends without its report uses a round (the state machine ends it at the limit).
      await recordConsultShiftMissed(ctx, tx, s.consultation_id, s.id);
    }
    return;
  }
  const events: AppendInput[] = [];
  const card = s.card_id
    ? await one(tx, 'SELECT * FROM cards WHERE id=$1 FOR UPDATE', [s.card_id])
    : undefined;
  const handoff = await one<{ outcome: string }>(
    tx,
    'SELECT outcome FROM card_handoffs WHERE shift_id=$1 ORDER BY created_at DESC, event_seq DESC LIMIT 1',
    [s.id],
  );
  const asked = handoff
    ? undefined
    : await one(tx, 'SELECT 1 FROM desk_items WHERE shift_id=$1 AND blocking LIMIT 1', [s.id]);
  if (card && card.claim_shift_id === s.id) {
    const stopped = msg.outcome === 'stopped';
    const keep = stopped && s.stop_keep_card === true;
    if (keep) ctx.services.dispatcher.prefer(card.id, s.agent_id);
    const text = stopped
      ? keep
        ? 'Shift stopped; the card stays with the same agent, which starts a fresh shift.'
        : 'Shift stopped; the card is back in the queue.'
      : `Shift ended without a report (${msg.outcome}); the card is back in the queue.${msg.finalText ? `\n\n${msg.finalText}` : ''}`;
    // Loop breaker: repeated failures put the card in back-off and collapse the repeated thread message.
    const plan =
      stopped || handoff || asked
        ? { message: text, events: [] as AppendInput[] }
        : await loopBreakerPlan(ctx, tx, card, text, msg.finalText, msg.outcome);
    events.push(
      ...(await releaseClaimEvents(
        tx,
        card,
        stopped ? 'manual' : 'shift_failed',
        plan.message,
        null,
        plan.events,
      )),
    ); // No verdict: the test environment this shift used is over (not when the same agent picks the card up again at once).
    if (!handoff && !keep && (await stageEnvironmentOf(tx, card)) === 'project') {
      const nudge = await endTestEnvironmentForShiftIn(ctx, tx, card);
      // after the commit, or the runner may fetch its queue before the run.stop is visible
      if (nudge) afterCommit(tx, () => deliver(ctx, [nudge]));
    }
  }
  // A shift that reported (the report was accepted) and was then stopped did its work: it ended as reported, not stopped.
  const reportOutcome = handoff?.outcome ?? (asked ? 'question' : undefined);
  const endedAs = msg.outcome === 'stopped' && reportOutcome ? 'reported' : msg.outcome;
  events.push(
    await shiftEndedFor(tx, s, endedAs, {
      reportOutcome,
      durationMs: msg.durationMs,
      usage: msg.usage,
      exitCode: msg.exitCode,
      guardViolations: msg.guardViolations,
    }),
  );
  await ctx.store.append(events, { tx });
}

/** The reviewer's requirement checklist as an event (nothing when absent or invalid; a pre-review checks no requirements). */
function reviewerChecklistEvents(card: Row, agent: Row, raw: unknown): AppendInput[] {
  if (card.stage === 'pre_review') return [];
  const parsed = RequirementChecklistSchema.safeParse(raw);
  if (!parsed.success) return [];
  return [
    {
      streamId: streamId.card(card.id),
      event: {
        type: 'RequirementChecklistRecorded',
        payload: {
          cardId: card.id,
          stage: card.stage,
          agentId: agent.id,
          role: 'reviewer',
          items: parsed.data.items,
        },
      },
      actor: agentActor(agent.id),
      scope: projectScope(card.org_id, card.project_id),
    },
  ];
}
