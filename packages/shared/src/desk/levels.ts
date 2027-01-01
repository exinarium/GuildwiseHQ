import { z } from 'zod';
import { DESK_SUBKIND_DEFINITION } from '../api/org.ts';
import { DEPENDENCY_CANCELLED_SUBKIND } from '../cards/dependency-wait.ts';
import { NEEDS_SPLIT_DESK_SUBKIND, NEEDS_SPLIT_QUESTION_SUBKIND } from '../cards/needs-split.ts';
import { CEO_DECISION_SUBKIND } from '../ceo/policy.ts';
import { TOPICS_DESK_SUBKIND } from '../ceo/topics.ts';
import { CEO_PERMISSION_SUBKIND } from '../ceo/turns.ts';
import { RELEASE_SIGNATURE_SUBKIND } from '../delivery/release-signing.ts';
import { DeskItemKind } from '../events/desk.ts';
import { GATE_DESK_SUBKIND } from '../governance/index.ts';
import { HR_DESK_SUBKIND } from '../hr/index.ts';
import { WORKING_BRANCH_SUBKIND } from '../hygiene/index.ts';
import { BATCH_QUESTION_SUBKIND } from '../intake/batch.ts';
import { UNMAPPED_TICKET_SUBKIND } from '../intake/index.ts';
import { PHASE_DESK_SUBKIND } from '../phases/index.ts';
import { PLATFORM_DESK_SUBKIND } from '../platform/index.ts';
import { REPORT_DESK_SUBKIND } from '../reporter/index.ts';
import { OWNER_PENDING_REMINDER_SUBKIND } from '../review/owner-pending.ts';
import { PR_TIMED_OUT_TWICE_SUBKIND } from '../review/size-check.ts';
import { SIZE_EXCEPTION_SUBKIND } from '../review/size-exception.ts';
import { DESK_SUBKIND } from '../testing/index.ts';
import { IMAGE_DESK_SUBKIND } from '../video/render-jobs.ts';

/**
 * The two decision levels of a Desk item (GW2-01-SPEC D1, D2; owner decision 5). The server works the level out from
 * its own row on every read; a level, or anything that decides it, sent by a client is never read.
 */
export const DeskLevel = z.enum(['routine', 'passkey']);
export type DeskLevel = z.infer<typeof DeskLevel>;

/** Why an item has its level: one code per row of the table. The words below are keyed by it. */
export const DeskLevelReason = z.enum([
  // routine (owner decision 5, plus notices that only close)
  'question',
  'plan',
  'trusted_tool',
  'retry',
  'notice',
  // passkey
  'merge',
  'release',
  'secret_access',
  'grant',
  'spending',
  'deletion',
  'untrusted_tool',
  'step_up',
  // fail safe
  'unlisted',
  'unreadable',
]);
export type DeskLevelReason = z.infer<typeof DeskLevelReason>;

/** Screen words of the two levels (GW2-01-SPEC section 4). */
export const DESK_LEVEL_LABEL: Record<DeskLevel, string> = {
  routine: 'Routine',
  passkey: 'Needs your passkey',
};

const ROUTINE_TEXT = 'Easy to undo and stays inside the private space.';
const PASSKEY_TEXT = 'Changes your main code, your live site or what the team can reach.';

/** The one sentence that says why an item has its level. */
export const DESK_LEVEL_TEXT: Record<DeskLevelReason, string> = {
  question: ROUTINE_TEXT,
  plan: ROUTINE_TEXT,
  trusted_tool: ROUTINE_TEXT,
  retry: ROUTINE_TEXT,
  notice: 'For your information: marking it read changes nothing.',
  merge: PASSKEY_TEXT,
  release: PASSKEY_TEXT,
  secret_access: PASSKEY_TEXT,
  grant: PASSKEY_TEXT,
  step_up: PASSKEY_TEXT,
  spending: 'Spends money or changes a budget.',
  deletion: 'Deletes something that cannot be brought back.',
  untrusted_tool: 'Not on the trusted list.',
  unlisted: 'Only questions, plan approvals, tool installs from the trusted list and retries are routine.',
  unreadable: 'Could not tell what this changes, so it is treated as needing your passkey.',
};

const ROUTINE_REASONS: ReadonlySet<DeskLevelReason> = new Set([
  'question',
  'plan',
  'trusted_tool',
  'retry',
  'notice',
]);

export const levelOfReason = (r: DeskLevelReason): DeskLevel =>
  ROUTINE_REASONS.has(r) ? 'routine' : 'passkey';

/** Approvals that grant rights or access: approving one needs a fresh "Confirm it's you" (R5); rejecting does not. */
export const STEP_UP_APPROVALS: ReadonlySet<string> = new Set(['devops', PLATFORM_DESK_SUBKIND.grantRequest]);

/** The Desk item kind of a tool install (B2). Kept as a string so the rows exist before the kind is in DeskItemKind. */
export const DESK_TOOL_KIND = 'tool';

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object';

/** An approval step is a plan approval only at the design gate (`data.design`); otherwise it approves a card at a commit. */
const approvalStepReason = (data: unknown): DeskLevelReason =>
  isObject(data) && isObject(data.design) ? 'plan' : 'merge';

type Row = DeskLevelReason | ((data: unknown) => DeskLevelReason);

/**
 * The classification table, keyed by sub-kind value. `notice` rows are routine only while the item is an alert or a
 * rating whose Dismiss does nothing but close it (the owner's notice rule); otherwise they fall back to passkey.
 * Server-only sub-kind constants are written as their values, with the constant named in a comment.
 */
export const DESK_SUBKIND_LEVEL: Readonly<Record<string, Row>> = {
  // ---- question: answering changes no code, secret or money
  [BATCH_QUESTION_SUBKIND]: 'question',
  [UNMAPPED_TICKET_SUBKIND]: 'question',
  [NEEDS_SPLIT_QUESTION_SUBKIND]: 'question',
  [DESK_SUBKIND.environmentProblem]: 'question',
  [DESK_SUBKIND.repeatQuestion]: 'question',
  [DESK_SUBKIND.repeatLoop]: 'question',
  [DESK_SUBKIND.loopParked]: 'question',
  [DESK_SUBKIND.testerLoop]: 'question',
  [DESK_SUBKIND.stopLoss]: 'question',
  // a cancelled dependency: drop it, rebuild the card's own branch, wait for a replacement or cancel the card
  [DEPENDENCY_CANCELLED_SUBKIND]: 'question',
  [OWNER_PENDING_REMINDER_SUBKIND]: 'question',
  [DESK_SUBKIND.journeyWaitEscalated]: 'question',
  [DESK_SUBKIND.journeyMessageReview]: 'question',
  handoff_needs_ba: 'question',
  spec_needed: 'question',
  playbook_input_needed: 'question',

  // ---- plan approvals
  [PHASE_DESK_SUBKIND.proposal]: 'plan',
  [DESK_SUBKIND.approvalStep]: approvalStepReason,
  [NEEDS_SPLIT_DESK_SUBKIND]: 'plan',
  [TOPICS_DESK_SUBKIND]: 'plan',
  taste_rule: 'plan',
  project_skills_review: 'plan', // PROJECT_SKILLS_REVIEW_SUBKIND (server)
  pack_review_ready: 'plan', // PACK_REVIEW_READY_SUBKIND (server)
  // Ada's backlog triage: approving her plan sends backlog items to the board or drops them (a drop can be undone)
  [DESK_SUBKIND.backlogTriage]: 'plan',

  // ---- retries inside the private space
  [DESK_SUBKIND.testEnvironment]: 'retry',
  [DESK_SUBKIND.regressionLoop]: 'retry',
  [DESK_SUBKIND.runStopTimeout]: 'retry',
  [DESK_SUBKIND.flakySuite]: 'retry',
  [DESK_SUBKIND.handoffCheckBroken]: 'retry',
  [IMAGE_DESK_SUBKIND.failing]: 'retry',
  [DESK_SUBKIND.loopBackoff]: 'retry',
  ci_blocked: 'retry', // CI_BLOCKED_SUBKIND (server): Run CI now
  merge_check_paused: 'retry', // MERGE_CHECK_PAUSED_SUBKIND (server): It is fixed: test again

  // ---- notices (routine only while closing them does nothing else)
  [DESK_SUBKIND.machineOverloaded]: 'notice',
  ceo_report: 'notice',
  ceo_notice: 'notice',
  ceo_graduated: 'notice',
  digest: 'notice',
  agents_benched: 'notice',
  org_migrated: 'notice',
  no_personal_migrated: 'notice',
  restructure_migrated: 'notice',
  worktree_rejections: 'notice',
  ledger_conflict: 'notice',
  order_escalation: 'notice',
  video_thumbnail_unverified: 'notice', // THUMBNAIL_NOTICE_SUBKIND (server)
  merge_check_stalled: 'notice', // MERGE_CHECK_STALLED_SUBKIND (server)
  [PHASE_DESK_SUBKIND.done]: 'notice',
  [PHASE_DESK_SUBKIND.results]: 'notice',
  [REPORT_DESK_SUBKIND.baReport]: 'notice',
  [REPORT_DESK_SUBKIND.floorReport]: 'notice',
  [HR_DESK_SUBKIND.scheduleFailed]: 'notice',
  [HR_DESK_SUBKIND.interestFailing]: 'notice',
  [IMAGE_DESK_SUBKIND.weightsRefused]: 'notice',
  [PLATFORM_DESK_SUBKIND.bugFiled]: 'notice',
  [PLATFORM_DESK_SUBKIND.pause]: 'notice',
  [PLATFORM_DESK_SUBKIND.deployReport]: 'notice',
  [DESK_SUBKIND.releaseCommitted]: 'notice',
  [DESK_SUBKIND.prNotice]: 'notice',
  [DESK_SUBKIND.branchCleanup]: 'notice',
  [DESK_SUBKIND.bugReported]: 'notice',
  [DESK_SUBKIND.testerBottleneck]: 'notice',
  [DESK_SUBKIND.brokenClone]: 'notice',
  [DESK_SUBKIND.regressionTargetMismatch]: 'notice',
  [DESK_SUBKIND.conflictAttempt]: 'notice',
  [DESK_SUBKIND.workstationWindowError]: 'notice',
  [DESK_SUBKIND.workstationLowDisk]: 'notice',
  [DESK_SUBKIND.roleSmokeFailed]: 'notice',
  [DESK_SUBKIND.claudeUsageLimit]: 'notice',
  [DESK_SUBKIND.noArchitect]: 'notice',
  [DESK_SUBKIND.subworkflowRefused]: 'notice',
  [DESK_SUBKIND.journeyStepRefused]: 'notice',
  [DESK_SUBKIND.formOfflineLink]: 'notice',
  [DESK_SUBKIND.journeyMessageLimit]: 'notice',
  [DESK_SUBKIND.journeyMessageUnknown]: 'notice',
  [DESK_SUBKIND.formOfflineHoldExpired]: 'notice',
  [DESK_SUBKIND.formPdfMissing]: 'notice',
  [DESK_SUBKIND.formStartHeld]: 'notice',
  [DESK_SUBKIND.formStartRefused]: 'notice',
  webhook_disabled: 'notice', // an outgoing webhook switched off after failed deliveries (server, public API)

  // ---- merges (into main or any other branch)
  [DESK_SUBKIND.largeMerge]: 'merge',
  [DESK_SUBKIND.requirementGap]: 'merge',
  [DESK_SUBKIND.finalizeFailed]: 'merge',
  [DESK_SUBKIND.conflictUnresolved]: 'merge',
  [DESK_SUBKIND.conflictSetAside]: 'merge',
  [DESK_SUBKIND.mainMergeSkipped]: 'merge',
  [DESK_SUBKIND.mainBranchUnset]: 'merge',
  [DESK_SUBKIND.repoEmpty]: 'merge',
  [DESK_SUBKIND.notPushed]: 'merge',
  [DESK_SUBKIND.savedWork]: 'merge',
  [DESK_SUBKIND.housekeepingSkipped]: 'merge',
  [DESK_SUBKIND.housekeepingFailing]: 'merge',
  [DESK_SUBKIND.manualQa]: 'merge',
  [WORKING_BRANCH_SUBKIND]: 'merge',
  [PR_TIMED_OUT_TWICE_SUBKIND]: 'merge',
  submodule_pin: 'merge',

  // ---- releases and deploys
  ship_release: 'release',
  [DESK_SUBKIND.releaseFailed]: 'release',
  [DESK_SUBKIND.releasePublished]: 'release',
  [RELEASE_SIGNATURE_SUBKIND]: 'release',
  deploy_release: 'release', // DEPLOY_RELEASE_SUBKIND (server)
  deploy_script_changed: 'release',
  deploy_unreachable: 'release', // DEPLOY_UNREACHABLE_SUBKIND (server)
  [PLATFORM_DESK_SUBKIND.deployApproval]: 'release',
  [PLATFORM_DESK_SUBKIND.downtimeApproval]: 'release',
  [PLATFORM_DESK_SUBKIND.runnerPin]: 'release',

  // ---- secrets and access
  deploy_secret: 'secret_access',
  org_key_rotate: 'secret_access',
  inbound_sender_limited: 'secret_access',
  claude_account_login: 'secret_access', // CLAUDE_ACCOUNT_LOGIN_SUBKIND (server)
  provider_account_login: 'secret_access', // PROVIDER_ACCOUNT_LOGIN_SUBKIND (server)
  provider_account_usage: 'secret_access', // PROVIDER_ACCOUNT_USAGE_SUBKIND (server)
  [DESK_SUBKIND.environmentAttention]: 'secret_access',
  [DESK_SUBKIND.mcpNeedsSignIn]: 'secret_access',
  [DESK_SUBKIND.claudeAuthExpired]: 'secret_access',
  [DESK_SUBKIND.repoCreate]: 'secret_access',
  [DESK_SUBKIND.repoCreateFailed]: 'secret_access',
  [DESK_SUBKIND.appIdentityFailed]: 'secret_access',
  [DESK_SUBKIND.noCommitIdentity]: 'secret_access',

  // ---- grants: new rights for an agent, a workstation or the platform team
  [PLATFORM_DESK_SUBKIND.grantRequest]: 'grant',
  devops: 'grant',
  [DESK_SUBKIND.devopsParked]: 'grant',
  [DESK_SUBKIND.workstationHold]: 'grant',
  [DESK_SUBKIND.workstationLocalStep]: 'grant',
  [HR_DESK_SUBKIND.standingOrder]: 'grant',
  [CEO_PERMISSION_SUBKIND]: 'grant',
  [GATE_DESK_SUBKIND]: 'grant',
  [DESK_SUBKIND_DEFINITION]: 'grant', // approving makes a role or workflow available to agents
  pack_assignment: 'grant', // PACK_ASSIGNMENT_SUBKIND (server)
  recipe_approval: 'grant', // RECIPE_APPROVAL_SUBKIND (server)
  playbook_workstation: 'grant', // PLAYBOOK_WORKSTATION_SUBKIND (server)
  platform_feature_override: 'grant', // FEATURE_OVERRIDE_SUBKIND (server)
  suspicious_role: 'grant', // SUSPICIOUS_ROLE_SUBKIND (server)

  // ---- spending
  budget_warning: 'spending', // BUDGET_DESK.warning (server)
  budget_paused: 'spending', // BUDGET_DESK.paused (server)
  provider_cap_warning: 'spending', // PROVIDER_CAP_DESK.warning (server)
  provider_cap_paused: 'spending', // PROVIDER_CAP_DESK.paused (server)
  [SIZE_EXCEPTION_SUBKIND]: 'spending',

  // ---- deletion
  [DESK_SUBKIND.leftoverContainers]: 'deletion',
  [DESK_SUBKIND.devopsCardWorktree]: 'deletion',
  vault_conflict: 'deletion',

  // ---- passkey with no closer row: unknown target or effect outside the private space
  [DESK_SUBKIND.outbound]: 'unlisted',
  [DESK_SUBKIND.outboundFailed]: 'unlisted',
  [DESK_SUBKIND.journeyGate]: 'unlisted',
  [DESK_SUBKIND.journeyWaitLink]: 'unlisted',
  [CEO_DECISION_SUBKIND]: 'unlisted',
  ceo_recommendation: 'unlisted',
  video_manual_post: 'unlisted',
  cloud_workstation_problem: 'unlisted',
};

/** A kind with no sub-kind. A Record over every DeskItemKind, so a new kind is a type error until it has a row. */
const KIND_LEVEL: Record<DeskItemKind, DeskLevelReason> = {
  question: 'question',
  escalation: 'question',
  rating: 'notice',
  approval: 'unlisted',
  alert: 'unlisted',
  // Read by toolReason before this table; the row keeps the fail-safe answer.
  tool: 'untrusted_tool',
};

/** What the server knows about an item, read from its own row (never from a request). */
export interface DeskLevelFacts {
  kind: unknown;
  subkind: unknown;
  /** The stored `data` of the item (server- or runner-written). */
  data: unknown;
  /** The server's own rule: closing the item as dismissed does nothing else. */
  dismissOnlyCloses: boolean;
}

export interface DeskLevelResult {
  level: DeskLevel;
  reason: DeskLevelReason;
}

const result = (reason: DeskLevelReason): DeskLevelResult => ({
  level: levelOfReason(reason),
  reason,
});

/** A tool install is routine only when the runner put the tool on its trusted list and asked for no passkey. */
function toolReason(subkind: unknown, data: unknown): DeskLevelReason {
  if (subkind !== 'on_list' || !isObject(data)) return 'untrusted_tool';
  return data.onList === true && data.needsPasskey !== true ? 'trusted_tool' : 'untrusted_tool';
}

function reasonOf(f: DeskLevelFacts): DeskLevelReason {
  const { kind, subkind } = f;
  if (kind === DESK_TOOL_KIND) return toolReason(subkind, f.data);
  const known = DeskItemKind.safeParse(kind);
  if (!known.success) return 'unreadable';
  if (subkind === null || subkind === undefined || subkind === '') return KIND_LEVEL[known.data];
  if (typeof subkind !== 'string') return 'unreadable';
  const row = Object.hasOwn(DESK_SUBKIND_LEVEL, subkind) ? DESK_SUBKIND_LEVEL[subkind] : undefined;
  const isNoticeKind = known.data === 'alert' || known.data === 'rating';
  if (row === undefined) return isNoticeKind && f.dismissOnlyCloses ? 'notice' : 'unlisted';
  const reason = typeof row === 'function' ? row(f.data) : row;
  if (reason === 'notice' && !(isNoticeKind && f.dismissOnlyCloses)) return 'unlisted';
  return reason;
}

/**
 * The decision level of a Desk item and why. Pure; fails safe: an unknown kind, a sub-kind the table does not list
 * (other than a notice that only closes) or a target it cannot read is passkey. Every approval that needs step-up today
 * is passkey whatever row it hits.
 */
export function deskLevelOf(f: DeskLevelFacts): DeskLevelResult {
  let reason: DeskLevelReason;
  try {
    reason = reasonOf(f);
  } catch {
    reason = 'unreadable';
  }
  if (
    levelOfReason(reason) === 'routine' &&
    typeof f.subkind === 'string' &&
    STEP_UP_APPROVALS.has(f.subkind)
  )
    reason = 'step_up';
  return result(reason);
}

/** The level fields of a Desk item DTO. */
export function deskLevelFields(f: DeskLevelFacts): {
  level: DeskLevel;
  levelReason: DeskLevelReason;
  levelText: string;
} {
  const { level, reason } = deskLevelOf(f);
  return { level, levelReason: reason, levelText: DESK_LEVEL_TEXT[reason] };
}
