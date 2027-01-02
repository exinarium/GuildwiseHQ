import { spawn as nodeSpawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { rm } from 'node:fs/promises';
import { availableParallelism, homedir, tmpdir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import {
  type AgentRuntimeSpec,
  ASSISTANT_PACK_GENERATOR_PATH,
  addableStarter,
  BROWSER_SCREENSHOT_SOURCE,
  type BranchUpdateWire,
  type BriefAttachment,
  type BrokerClone,
  BuildHandoffDataSchema,
  baseCommitNote,
  branchUpdateNote,
  buildEvidenceProblem,
  busiestLine,
  CARD_ATTACHMENTS_RULE,
  CHECKS_BUDGET_MS,
  CHECKS_POLICY,
  type CheckEvidence,
  type CheckNotRun,
  CONSULT_READ_ONLY_RUNTIMES,
  type ConflictMove,
  checkStatusPasses,
  consultRefusalText,
  consultSlotsOf,
  DELEGATE_RPC,
  type DevopsAuditEntry,
  devopsScanInBox,
  E2E_CHANGE_ROLES,
  type E2eChangeClaim,
  type E2eChangeEntry,
  E2eChangeInputSchema,
  FORM_SUBMISSION_RULE,
  firstMessage,
  type GameFilesStarted,
  type GuardViolation,
  HANDOFF_BUDGET_CAP_DEFAULT_MIN,
  HANDOFF_CALL_WAIT_MS,
  HANDOFF_PREP_BUDGET_MS,
  type HostedCiEvidence,
  handoffBudget,
  handoffBudgetLine,
  hasTranscript,
  type InvestigationData,
  type IpcReportRequest,
  type IpcReportResponse,
  type IpcRpcRequest,
  type IpcRpcResponse,
  isConsultRpc,
  isDelegateServerRpc,
  isDevopsQuestion,
  isHandoffCheckRole,
  isPathLimitedEdit,
  isPublishRequest,
  isSafeGitRef,
  isTerminalReport,
  isValidReportPath,
  type LedgerMatch,
  machineLoadLine,
  normalizeRemoteUrl,
  normalizeUrl,
  type OrgGraphScope,
  openE2eChanges,
  outcomeDataSchema,
  overloadedTimeout,
  type PostAsPlan,
  PREP_OUTCOME,
  PREP_TASK_KINDS,
  type PublishRequest,
  postAsFor,
  READING_RULES_HEADING,
  REPAIR_RPC,
  REPAIR_STATUS_RPC,
  type ReadableFolder,
  type RebaseErrorInfo,
  type RepairRunPayload,
  type RepoReport,
  type ResumeState,
  RUNTIME_GUARANTEES,
  readableFolderList,
  readableFolderRules,
  renderCardAttachments,
  renderShiftContext,
  type ServerToRunnerOf,
  SHIFT_CONTEXT_RPC,
  SHIFT_LIMIT_SOURCE_LABEL,
  type ShiftBrief,
  type ShiftCapacity,
  type ShiftLimitSource,
  type ShiftNote,
  type ShiftRejectLimit,
  type ShiftReport,
  ShiftReportSchema,
  type ShiftVault,
  scanReportForSecrets,
  signOffFor,
  splitBackendModel,
  splitShiftInstructions,
  type TranscriptRef,
  takesShiftSlot,
  UNLIMITED_SHIFTS,
  type Usage,
  unfinishedOnly,
  updateBranchCommandNote,
  uuidv7,
  type VaultWriteCommand,
  WRITE_PLACES_NOTE,
} from '@aom/shared';
import {
  isReadOnlyWorktreeRole,
  READ_ONLY_WORKTREE_NOTE,
  type ScopedVault,
} from '../adapters/claude-policy.ts';
import { formatLimitTime } from '../adapters/claude-usage-limit.ts';
import {
  dropWorktreeHolder,
  heldByShift,
  holdWorktree,
  otherShiftsUse,
  removeSandboxStubs,
  statusLinesWithoutStubs,
  usedSince,
  worktreeHolders,
} from '../adapters/sandbox-placeholders.ts';
import type { RuntimeAdapter, RuntimeEvent, RuntimeSession } from '../adapters/types.ts';
import { FILE_ROOTS_UNAVAILABLE } from '../aom/file-read.ts';
import { endFormSubmissionCopy, startFormSubmissionCopy } from '../attachments/form-submission.ts';
import {
  attachFileFromAgent,
  cardAttachmentsDir,
  describeSynced,
  downloadJiraAttachments,
  listJiraAttachments,
  type ServerHttp,
  syncCardAttachments,
} from '../attachments/index.ts';
import { outerEgress } from '../box/egress-allow.ts';
import { grantPrecheck, readBoxFile, underRoot } from '../box/folder-check.ts';
import { grantFolders, inGrantFolder } from '../box/grant-record.ts';
import { dockerApi } from '../box/test-services.ts';
import {
  BROWSER_RULE,
  type BrowserToolState,
  browserNote,
  noBrowserProgress,
  type ShellBrowserState,
  shellBrowserReason,
} from '../browser/note.ts';
import type { ShiftBrowser } from '../browser/service.ts';
import {
  type CapabilityRegistry,
  makePackScriptGate,
  type ProjectIndexResult,
  skillRpc,
} from '../capabilities/registry.ts';
import { ceoReadRepos, type ShiftProfile, selectShiftProfile } from '../ceo/profile.ts';
import { testFilesRpc } from '../checks/agent-test-run.ts';
import { assistantPackApplies, regenerateAssistantPack } from '../checks/assistant-pack.ts';
import { detectChecksFromRef, detectUnitSuitesFromRef, type RefReader } from '../checks/detect.ts';
import { matchingGuards, presentGuards, withGuardNames } from '../checks/guards.ts';
import {
  type LoadSource,
  OVERLOAD_FACTOR_DEFAULT,
  OVERLOAD_WAIT_MAX_MIN_DEFAULT,
  realLoadSource,
  type ShiftLabel,
  takeSnapshot,
  waitForLoadDrop,
} from '../checks/machine-load.ts';
import { RegressionUnits } from '../checks/regression-units.ts';
import {
  capture,
  forgetCheckResultsIn,
  isFastCheck,
  type RunChecksResult,
  runHandoffChecks,
} from '../checks/run.ts';
import { handoffConcurrency } from '../checks/schedule.ts';
import { checkRunId } from '../checks/units.ts';
import type { RunnerConfig } from '../config.ts';
import type { Outbox } from '../connection/outbox.ts';
import {
  type DelegateCaller,
  DelegateRunner,
  type DelegateWork,
  delegateNote,
  delegateUsageReporter,
} from '../delegate/delegate.ts';
import { devopsAcceptLine, devopsPrepareLine } from '../devops/accept-log.ts';
import { inBoxAuditParams, recordDevopsAudit } from '../devops/audit.ts';
import {
  classifyOriginHost,
  hardenedBrokerEnv,
  parseOrigin,
  readCloneConfig,
  registeredMatch,
  rewriteTargetRefusal,
  runnerHelperOf,
  tier1Refusal,
  tier2Refusal,
} from '../devops/broker-origin.ts';
import {
  type CardWorktreeSnapshot,
  enforceCardFence,
  fenceViolation,
  snapshotCardWorktrees,
} from '../devops/card-fence.ts';
import { applySafeFixes, biomeFixPlans, CONFLICT_AUTOFIX_TIMEOUT_MS } from '../devops/conflict-autofix.ts';
import {
  applyConflictResolution,
  type ConflictRefSnapshot,
  type ConflictResolution,
  type ConflictTarget,
  conflictRefSnapshot,
} from '../devops/conflict-ff.ts';
import {
  CONFLICT_FAST_RETURNS_MAX,
  CONFLICT_PREP_BUDGET_MS,
  CONFLICT_SUBMODULE_TIMEOUT_MS,
  classifyPreMove,
  fastReturnText,
  type PreMoveAutoFix,
  type PreMoveResult,
  submodulesStepOf,
} from '../devops/conflict-premove.ts';
import {
  type HygieneContainers,
  type KeptContainer,
  type MaintenanceSweep,
  maintenanceContainerSweep,
  type RunEnvStates,
  requestContainers,
  scanContainers,
} from '../devops/containers.ts';
import {
  DEVOPS_INSTALL_RPC,
  type DependencyChange,
  installRunning,
  parseDependencyChange,
} from '../devops/dependency-install.ts';
import {
  brokerPushFromPrivate,
  devopsPushPlan,
  devopsRequestIdentity,
  resolveBrokerPush,
  withAppPushRefusal,
} from '../devops/devops-git.ts';
import {
  classifyCommand,
  type GuardConfig,
  grantFolder,
  pathGrantRefusal,
  realBase,
  redactCommand,
  refusedEvenWithSwitch,
  SWITCH_OF_RULE,
  toolchainFixedPath,
  toolchainFixedReason,
  writeTargetsOf,
} from '../devops/guard.ts';
import { type HygieneDeps, runHygiene } from '../devops/hygiene.ts';
import { installScriptsOffFor, withInstallScriptsOff } from '../devops/install-env.ts';
import {
  type DetachedCache,
  describeCacheRemovals,
  detachRequestCaches,
  newSkips,
  removeDetached,
} from '../devops/job-home-caches.ts';
import {
  ciRerunTarget,
  ciRerunTargetText,
  MAINTENANCE_CI_OFF,
  MAINTENANCE_CONTAINERS_OFF,
  MAINTENANCE_DEVOPS_ONLY,
  maintenanceRemovalText,
  maintenanceSweepLine,
} from '../devops/maintenance-actions.ts';
import { REINSTALL_BUDGET_MS } from '../devops/repair/actions/reinstall-packages.ts';
import { adaRepairCommand } from '../devops/repair/ada.ts';
import { REPAIR_START_WAIT_MS, repairHolds, waitRepairDone } from '../devops/repair/busy.ts';
import { runRepairCheckWith } from '../devops/repair/check-runner.ts';
import { prepareInstallRunner } from '../devops/repair/install-runner.ts';
import { markWorktree } from '../devops/repair/marks.ts';
import { repairRpc, repairStatusRpc } from '../devops/repair/rpc.ts';
import type { RepairResult, ShiftControl, StopEvidence } from '../devops/repair/types.ts';
import { detachScratchClone, formatBytes, removeEntry } from '../devops/request-folders.ts';
import {
  boxRefusal,
  cardPayload,
  DEVOPS_ALREADY_OUTSIDE,
  DEVOPS_RECHECK_ONLY_RULE,
  type DevopsMode,
  devopsBoxNote,
  devopsGuardFor,
  devopsOutsideNote,
  devopsRecheckNote,
  guardedShift,
  insideBoxRpc,
  isReadOnlyScan,
  NO_OUTSIDE_REPORT,
  OUTSIDE_HINT,
  outsideWay,
  prepBoxId,
  type RecheckFacts,
  SCAN_RPC_ALLOWED,
  scanBoxNote,
  scanFolderNote,
  scanRpcRefusal,
  shiftTexts,
} from '../devops/requests.ts';
import {
  ceoFileDocRequest,
  ceoFileDocument,
  docFileRequest,
  fileDocumentFromAgent,
} from '../documents/file.ts';
import { type ExternalAdapters, formatSource } from '../external/index.ts';
import { checkFeedItemsFetched, FetchedUrls } from '../feeds/validation.ts';
import {
  bringInGameFiles,
  GAME_FILES_REJECT_PREFIX,
  gameFilesHandoffRefusal,
  gameFilesNote,
} from '../game-files/bring-in.ts';
import { approvalDiff } from '../git/approval-diff.ts';
import {
  architectFetch,
  architectMergeMain,
  architectPush,
  architectVerifyMerge,
  type GitReply,
} from '../git/architect-git.ts';
import { BranchLedger } from '../git/branch-ledger.ts';
import { type RunnerMove, runnerChain, runnerMoveNote } from '../git/branch-moves.ts';
import { cardChangedPaths, computeCardDiff } from '../git/card-diff.ts';
import { resolutionGuards, resolutionOwnPaths } from '../git/conflict-checks.ts';
import { conflictRecords } from '../git/conflict-record.ts';
import { computeDiffStats, riskTier } from '../git/diffstat.ts';
import {
  git,
  gitOk,
  hasCommit,
  hasRemote,
  OriginReadError,
  originAuth,
  originBranchNames,
  originRefs,
  redactOriginReason,
  revParse,
} from '../git/git.ts';
import {
  type ForeignSource,
  type GitOperation,
  halfDoneNote,
  type SettleResult,
  settleDidSomething,
  settleHalfDone,
  startSettleHook,
} from '../git/half-done.ts';
import {
  AppIdentityError,
  type AppTokenProbe,
  appIdentityWire,
  boundPostAsFor,
  inContext,
  NO_IDENTITY_WIRE,
  repoNameOf,
  resolveCommitIdentity,
} from '../git/identity.ts';
import { droppedNote } from '../git/local-only.ts';
import { cloneRootOf, gitIn, hasCommitIn, ingest, originRefsIn, withMergeRepo } from '../git/merge-repo.ts';
import { isAncestor } from '../git/merged.ts';
import { originTipsSeen } from '../git/origin-seen.ts';
import { latestTip, liveWriter, recordTip, writerStart } from '../git/pushable-tips.ts';
import { dropLocalOnlyCommits, type RebaseOpts } from '../git/rebase.ts';
import { getRefJournal } from '../git/ref-journal.ts';
import { finishPrepProposal } from '../git/release-prep-proposal.ts';
import {
  addPrepTaskWorktree,
  finishPrepTask,
  type PrepTaskWorktree,
  removePrepTaskWorktree,
} from '../git/release-prep-task.ts';
import { withRepoLock } from '../git/repo-lock.ts';
import { type ReviewRefs, reviewRefs, stackReviewRefs } from '../git/review-refs.ts';
import {
  estimateScratchCloneBytes,
  makeScratchClone,
  promoteHandover,
  quarantineResolution,
  SAFE_GIT_ENV,
  SCRATCH_CLONE_DIR,
  SCRATCH_CLONE_RULE,
  type ScratchClone,
  scratchCloneNote,
} from '../git/scratch-clone.ts';
import { addSignOff, sealBranch } from '../git/sign-off.ts';
import { resetSubmoduleDrift, submoduleResetNote } from '../git/submodule-drift.ts';
import { fillSubmodules, redactGitError, type SubmoduleFill } from '../git/submodule-fill.ts';
import {
  abortMerge,
  mergeInProgress,
  mergeMainIntoCard,
  type SyncMainOutcome,
  syncMainIntoWorking,
} from '../git/sync-main.ts';
import {
  type BranchUpdateOutcome,
  mergeWorkingIntoCard,
  type UpdateBranchCommandResult,
  updateBranchInShift,
} from '../git/update-branch.ts';
import { restoreBranch, vanishedBranch } from '../git/vanished-branch.ts';
import {
  VerdictHeadMovedError,
  VerdictHeadUnknownError,
  verdictHead,
  verdictMovedText,
} from '../git/verdict-head.ts';
import {
  BaseBranchMissingError,
  ensureReadOnlyCheckout,
  ensureWorktree,
  type GitAuth,
  initWorktreeSubmodules,
  RebaseConflictError,
  RebaseError,
  rebaseOntoBase,
  removeLeftoverReadOnlyCheckouts,
  removeReadOnlyCheckout,
  WorktreeError,
  type WorktreeResult,
} from '../git/worktrees.ts';
import { ContextCounter } from '../graph/measure.ts';
import type { GraphService } from '../graph/service.ts';
import { diskProblem, scratchCloneSpaceProblem } from '../health/disk.ts';
import type { IpcServer, ShiftIpcHandler } from '../ipc/server.ts';
import { type Logger, nullLogger } from '../log.ts';
import { type MaintenanceDeps, type MaintenanceScope, maintenanceScope } from '../maintenance/deps.ts';
import type { MaintenanceShift, OutsideRunWrites } from '../maintenance/handler.ts';
import { isMaintenanceChangeRpc, isMaintenanceRpc, KIND_OF } from '../maintenance/rpc.ts';
import { maintenanceVaultFile, vaultFileRequest } from '../maintenance/vault-file.ts';
import { MergeCheckClient } from '../merge-check/client.ts';
import { mergeCheckSocket } from '../merge-check/service.ts';
import type { RunnerPaths } from '../paths.ts';
import { playbookNote } from '../playbooks/note.ts';
import { devopsOuterProblem } from '../policy/devops-route.ts';
import { MAINTENANCE_WORDS, type MaintenanceKind } from '../policy/maintenance.ts';
import { maintenanceActionEntry } from '../policy/maintenance-log.ts';
import { policyDir as localPolicyDir } from '../policy/store.ts';
import { mergeReadFolders, resolveOrgFolderRepos, resolveReadRepos } from '../read-repos.ts';
import { preparePublication } from '../research/publish.ts';
import { type EnvForwards, startForwards } from '../runs/forward.ts';
import type { RunManager } from '../runs/manager.ts';
import { redactValues } from '../runs/text.ts';
import {
  agentTmpDir,
  agentTmpHeld,
  cleanAgentTmp,
  DEVOPS_MARKER,
  ensureSandbox,
  holdAgentTmp,
  type Sandbox,
  sandboxEnv,
  sandboxFor,
} from '../sandbox/sandbox.ts';
import { DEFAULT_SCRATCH_POLICY, describePrune, pruneScratch } from '../sandbox/scratch.ts';
import { cleanScratchGit, type ScratchGitEntry } from '../sandbox/scratch-git.ts';
import {
  allowedServices,
  decideCheckServices,
  decideTestServices,
  isTesterShift,
  noTestServicesNote,
  notAnsweringLine,
  refusedProgress,
  TEST_SERVICE_ROLES,
  type TestServiceDecision,
  type TestServicesSeen,
  testerScratchNote,
  testerShiftEnv,
  testServiceDomains,
  testServicesNote,
  testServicesRule,
  testServicesSpec,
  withReachability,
} from '../sandbox/test-services.ts';
import { outsideScope, writeScopeFor } from '../sandbox/write-scope.ts';
import { redact, redactSecrets } from '../secrets/redact.ts';
import type { TargetSecrets } from '../secrets/targets.ts';
import { type IssuedShiftCredential, issueShiftCredential } from '../session/shift-credential.ts';
import { copySessionTranscript, SessionRegistry } from '../sessions/registry.ts';
import { readAllOffers } from '../setup/offers.ts';
import { e2eAreasSection } from '../testing/e2e-areas.ts';
import { defaultEnvChecker, type EnvChecker, needsTestEnvironment } from '../testing/environment.ts';
import { ENVIRONMENT_RULES, environmentNote } from '../testing/environment-note.ts';
import { probeTargetUrl, targetHosts } from '../testing/remote-target.ts';
import { testerRpc } from '../testing/tester-env.ts';
import { noteOutside } from '../toolchain/ensure-lock.ts';
import { type FetchBody, fetchNote, mayFetchPinned } from '../toolchain/pinned-fetch.ts';
import { PLAYWRIGHT_BROWSERS_DIR, playwrightBrowsersPath } from '../toolchain/playwright.ts';
import {
  type PrepResult,
  type PrepStep,
  prepareWorktree,
  prepNote,
  submoduleInstallDirs,
} from '../toolchain/prepare-worktree.ts';
import {
  agentPath,
  describeToolchains,
  TOOLCHAIN_INSTALL_RULE,
  type ToolchainRegistry,
  toolchainListNote,
  toolchainRpc,
} from '../toolchain/registry.ts';
import { STARTER_ADD_RPC, STARTER_NAME } from '../toolchain/starter-add.ts';
import type { Platform } from '../toolchain/types.ts';
import { accountHome } from '../toolchain/user-install.ts';
import { ensureWorktreeBuild } from '../toolchain/worktree-build.ts';
import type { TranscriptDeps, TranscriptResult } from '../transcript/fetch.ts';
import {
  defaultTranscriptDeps,
  fetchTranscript,
  mockTranscript,
  refOf,
  renderTranscriptFile,
  renderTranscriptMessage,
  transcriptPath,
} from '../transcript/service.ts';
import { readVaultContexts, withVaultContexts } from '../vaults/context.ts';
import { allowLocalRemotes } from '../vaults/sync.ts';
import {
  type AutoCommitResult,
  autoCommit,
  autoCommitRefusedNote,
  branchGoneRefusal,
  describeRefusal,
  identityOfEnv,
  refusalAdvice,
  uncommittedFiles,
  unreportedWorkNote,
} from './autocommit.ts';
import { CardBarrier, SIGN_OFF_WAIT_MS } from './card-barrier.ts';
import { continueRefusal } from './continue.ts';
import { checkTesterE2eChanges, routeRefusedE2eEdit } from './e2e-change-apply.ts';
import {
  type BranchSnapshot,
  branchRewritten,
  builderE2eMatcher,
  type DirtySnapshot,
  discardOutOfScope,
  discardTestArtifacts,
  effectiveWritableGlobs,
  type GuardInput,
  historyRuleApplies,
  mayEdit,
  type OriginReadFailure,
  ownerOf,
  pinnedBranchTip,
  RollbackError,
  readOnlyRepoViolations,
  repoCompareOpts,
  resetReadOnlyWorktree,
  runGuard,
  snapshotBranches,
  snapshotDirty,
  uncommittedOutOfScope,
  workRefGuardInput,
} from './guard.ts';
import { describeOtherBranch, otherBranchChanges, restoreOtherBranches } from './other-branches.ts';
import { Quarantine, sameClonePath } from './quarantine.ts';
import {
  loadSnapshot,
  type PendingItem,
  PinError,
  type PinnedRepo,
  pinRepo,
  pointerPending,
  pointerProblem,
  type RepoSnapshot,
  RestoreError,
  restoreRepo,
  retryPending,
  type StoredSnapshot,
  samePin,
  snapshotRepo,
  storeSnapshot,
} from './repo-snapshot.ts';
import { reviewReportRefusal } from './review-report-rules.ts';
import { killShiftProcesses, shiftProcessPids, stopEvidenceOf } from './shift-procs.ts';
import {
  copySuiteResults,
  excludedBlock,
  SUITE_JOB_RULE,
  type SuiteResultsCopy,
  suiteFailProblem,
  suiteJobInstructions,
  suiteJobNoteBlock,
  suitePassProblem,
} from './suite-results.ts';
import { reportVerdictKind, verdictHeadPath } from './verdict-kind.ts';

type ShiftStartMsg = ServerToRunnerOf<'shift.start'>;

/** GWP-358: a resumed read-only shift whose start snapshot is gone or no longer fits its worktree (fail closed). */
class RepoUnverifiable extends Error {
  constructor(
    readonly commonDir: string,
    why: string,
  ) {
    super(`readonly_repo_unverifiable: ${why}`);
  }
}

/** The branch a shift's repository snapshot leaves out: the card branch, none ('') on a read-only checkout (all watched). */
const snapshotBranchOf = (s: { worktree?: { branchName: string } }): string => s.worktree?.branchName ?? '';

/** GWP-725: the whole shift id as a path part (lower case letters and digits only); null when it is not usable. */
const shiftPathTag = (shiftId: string): string | null => {
  const t = shiftId.toLowerCase().replace(/[^0-9a-z]/g, '');
  return t.length >= 8 && t.length <= 64 ? t : null;
};

/**
 * GWP-725: the read-only checkout of one shift. Never shared: a planning shift still ending and the design shift of the
 * same card overlap, and so do the consult shifts of one consultation. A resumed shift keeps its id, so it gets the same
 * path. A consult shift's checkout is keyed by its consultation, never by a card. Null when the shift id is not usable.
 */
export const readOnlyCheckoutPath = (
  paths: Pick<RunnerPaths, 'worktrees' | 'worktreePath'>,
  msg: Pick<ShiftStartMsg, 'shiftId' | 'consultation' | 'brief'>,
): string | null => {
  const tag = shiftPathTag(msg.shiftId);
  if (!tag) return null;
  return msg.consultation
    ? join(paths.worktrees, `consult-${msg.consultation.id.slice(0, 8)}-${tag}`)
    : `${paths.worktreePath(msg.brief.project.key, msg.brief.card.ref, msg.brief.project.id)}-design-${tag}`;
};

/** Whether a path lies in a pinned checkout or its admin folder (both removed with a read-only checkout). */
const insideCheckout = (name: string, pin: { worktree: string; adminDir: string }): boolean =>
  [pin.worktree, pin.adminDir].some((d) => name === d || name.startsWith(`${d}/`));

/** GWP-358: the card branches of worktrees where a committing shift ran (from, to; no `to` while it runs). */
const committingWindows: { shiftId: string; branch: string; from: number; to?: number; clone?: string }[] =
  [];
export const noteCommittingShift = (
  shiftId: string,
  branch: string,
  ended = false,
  now = Date.now(),
  clone?: string,
): void => {
  const w = committingWindows.find((x) => x.shiftId === shiftId);
  if (w) {
    if (ended) w.to = now;
    return;
  }
  committingWindows.push({
    shiftId,
    branch,
    from: now,
    ...(ended ? { to: now } : {}),
    ...(clone ? { clone } : {}),
  });
  if (committingWindows.length > 500) committingWindows.splice(0, 100);
};
/** GWP-538: when this runner process started; windows of shifts before it are unknown. */
const RUNNER_STARTED_MS = Date.now();
/**
 * GWP-538: another committing shift's window on the clone `commonDir` overlapped the time since `sinceMs` (not counting
 * `except`), or `sinceMs` lies before this runner process started (the windows of that time are unknown: doubt). A window
 * whose clone is unknown counts.
 */
export const otherWriterLiveSince = (
  sinceMs: number,
  except: string,
  commonDir: string,
  startedMs = RUNNER_STARTED_MS,
): boolean =>
  sinceMs < startedMs ||
  committingWindows.some(
    (w) =>
      w.shiftId !== except &&
      (w.to === undefined || w.to >= sinceMs - 2000) &&
      (!w.clone || sameClonePath(commonDir, w.clone)),
  );
/** Branches whose committing shift overlapped the time since `sinceMs` (not counting `except`). */
export const committingBranchesSince = (sinceMs: number, except: string): Set<string> =>
  new Set(
    committingWindows
      .filter((w) => w.shiftId !== except && (w.to === undefined || w.to >= sinceMs - 2000))
      .map((w) => w.branch),
  );
/** GWP-159: the upper bound of a scratch clone's fetch (after the accept nothing else cuts off a hung clone). */
export const SCRATCH_CLONE_TIMEOUT_MS = 20 * 60_000;
type ReportResultMsg = ServerToRunnerOf<'shift.report.result'>;
type StopReason = ServerToRunnerOf<'shift.stop'>['reason'];

/** The shift limit in force (`UNLIMITED_SHIFTS` or more: none) and where it comes from. */
export interface ShiftCap {
  max: number;
  source: ShiftLimitSource;
}

/** The `capacity` of a `busy` rejection: the limit, its source and the shifts holding the slots (identifiers only). */
export function capacityOf(
  cap: ShiftCap,
  holders: ReadonlyArray<{ msg: Pick<ShiftStartMsg, 'shiftId' | 'kind' | 'brief' | 'agent'> }>,
): ShiftCapacity {
  return {
    limit: cap.max,
    source: cap.source,
    running: holders.length,
    holders: holders.slice(0, 50).map((h) => ({
      shiftId: h.msg.shiftId,
      kind: h.msg.kind,
      ...(h.msg.kind === 'card' && h.msg.brief.card?.ref
        ? { cardRef: h.msg.brief.card.ref.slice(0, 40) }
        : {}),
      ...(h.msg.agent.name ? { agentName: h.msg.agent.name.slice(0, 80) } : {}),
    })),
  };
}

/**
 * `consult.ask` and `consult.reply` leave the runner with registered secrets masked in the question or reply text (the
 * server only knows secret shapes; a consult answer gets the same pass in `submit`).
 */
export function redactConsultParams(req: IpcRpcRequest): IpcRpcRequest {
  const params = { ...(req.params ?? {}) } as Record<string, unknown>;
  for (const key of ['question', 'text'] as const)
    if (typeof params[key] === 'string') params[key] = redactSecrets(params[key] as string);
  return { ...req, params };
}

/**
 * The text of a `busy` rejection: "4 shifts already running (limit 4), source: workstation setting; held
 * by GWP-94 (Ada), devops (Anvil)". It starts with the text older runners sent ("4 shifts already running (limit 4)"), so readers that
 * match that prefix keep working.
 */

export function busyDetail(capacity: ShiftCapacity): string {
  const label = SHIFT_LIMIT_SOURCE_LABEL[capacity.source as ShiftLimitSource] ?? capacity.source;
  const limit = capacity.limit >= UNLIMITED_SHIFTS ? 'none' : String(capacity.limit);
  const refs = capacity.holders
    .map((h) => `${h.cardRef ?? h.kind}${h.agentName ? ` (${h.agentName})` : ''}`)
    .join(', ');
  return `${capacity.running} shifts already running (limit ${limit}), source: ${label}${refs ? `; held by ${refs}` : ''}`.slice(
    0,
    500,
  );
}

export interface ShiftTransport {
  /** Acked types are persisted and retried; best-effort types are dropped while offline. */
  send(type: string, payload: Record<string, unknown>): string;
}

export interface SupervisorDeps {
  /** A scratch `.git` holds real content (kept as it is): the Desk alert. Raised once per agent and path until it changes. */
  onScratchGitContent?: (agentId: string, path: string, summary: string) => void;
  /** The scratch `.git` is gone (removed at shift start, or absent): the alert raised for it is cleared. */
  onScratchGitGone?: (agentId: string, path: string) => void;
  /**
   * The maintenance permission's runner-side actions (`aom maintenance ...`). A verb reaches `handle` only from a DevOps
   * shift whose organization has the permission on for the verb's kind; otherwise it takes today's path unchanged.
   */
  maintenance?: MaintenanceDeps & {
    allowed: (orgId: string, method: string) => boolean;
    handle: (s: MaintenanceShift, method: string, params: Record<string, unknown>) => Promise<IpcRpcResponse>;
    /** Before an approved outside run starts (records restore points only with the permission on). */
    recordOutsideRun?: (run: OutsideRunWrites) => Promise<void> | void;
    endOutsideRun?: (shiftId: string) => Promise<void> | void;
    /** The DevOps note section when the permission is on for this organization (null: off, the note stays as today). */
    noteSection?: (orgId: string) => string | null;
  };
  /**
   * GWP-385: the GitHub Actions results for the commit a suite card's unit suites ran at, read with the runner's own
   * forge credentials. Absent (an older wiring): the report carries no hosted evidence and bugs are filed as before.
   */
  hostedCi?: (i: {
    remoteUrlNormalized: string;
    commit: string;
    worktree: string;
    onlyFiles: string[];
  }) => Promise<HostedCiEvidence>;
  /**
   * UAT 1.10.0 finding 3: a DevOps shift asks for approval (`aom devops-approval`); the runner checks whether a switch of
   * this workstation that is off explains it, to show that on Approvals on this computer.
   */
  onDevopsApproval?: (msg: ShiftStartMsg, data: Record<string, unknown>, mode?: DevopsMode) => void;
  /** How long a new shift of a card waits for the previous committing shift of it to end (default SIGN_OFF_WAIT_MS). */
  cardBarrierWaitMs?: number;
  /**
   * quiet-approvals R1: a box shift asked to leave the box (`aom devops-outside`). Its session has ended; the runner holds
   * the same shift start as one `devops.task` (no `shift.ended` is sent: the server keeps the claim).
   */
  onDevopsOutside?: (msg: ShiftStartMsg, ask: { why: string; needs: string; writes?: string[] }) => void;
  /**
   * p3 card 8 (c): a box shift that asks to leave would run outside WITHOUT a local yes (`devopsRequests: auto`): its
   * `--write` folders are then never opened, and the answer says so.
   */
  devopsOutsideUnasked?: (msg: ShiftStartMsg) => boolean;
  /** GWP-34: a re-check session of a held request ended (`none`: no report, a crash or a timeout). */
  onRecheckDone?: (
    msg: ShiftStartMsg,
    r: { verdict: 'not_needed' | 'still_needed' | 'none'; checked?: string },
  ) => void;
  /** quiet-approvals R2/C2: the Claude session of a DevOps shift, with how it runs (an outside run's session is recorded). */
  onDevopsSession?: (msg: ShiftStartMsg, sessionId: string, mode: DevopsMode | undefined) => void;
  /**
   * quiet-approvals [B1]: `aom toolchain ensure <tool>` in the box: the signed, checksum-verified recipe of one tool of the
   * request's project, under the local `toolInstall` tick (answered by the runner).
   */
  toolchainEnsure?: (msg: ShiftStartMsg, tool: string) => Promise<IpcRpcResponse>;
  /**
   * `aom fetch-pinned`: the runner downloads and checks one pinned upstream file outside the shift's sandbox. `outDirs` are the
   * folders `--out` may write below. Absent: the verb is not available.
   */
  fetchPinned?: (
    msg: ShiftStartMsg,
    params: Record<string, unknown>,
    shift: { outDirs: string[] },
  ) => Promise<FetchBody>;
  /** quiet-approvals R4-B2: the Docker gatekeeper's settings for an outer-box shift with Docker allowed (null: no Docker). */
  dockerGate?: () => { upstream: string; instance: string; containerEgress: boolean } | null;
  /** GWP-183: DevOps requests held for a local yes here (hygiene leaves their containers alone). */
  heldRequestIds?: () => string[];
  /** The maintenance permission check (re-reads the policy on every call). Absent: never allowed. */
  maintenanceAllowed?: (orgId: string, kind: string) => boolean;
  /** Why a maintenance action is refused (null: allowed). Absent: treated as refused. */
  maintenanceRefusal?: (orgId: string, kind: string) => string | null;
  /** Whether this pairing's server stores maintenance log entries (MAINTENANCE_FEATURE). */
  serverTakesMaintenance?: () => boolean;
  /** Test hook: how long a shift start waits for a repair that holds its worktree (default `REPAIR_START_WAIT_MS`). */
  repairStartWaitMs?: number;
  /** GWP-597: the server stores `devops.audit` entries of kind `repair` (REPAIR_FEATURE). */
  serverTakesRepair?: () => boolean;
  /** gate-fixes-1 F3: why `dockerGate` is null (no daemon, off on this computer); null when it is not. */
  dockerUnavailable?: () => string | null;
  /** Rework 1 (REVIEW S3): the deploy target hosts this computer deployed to (the outer box may reach them). */
  deployHosts?: () => string[];
  /** Rework 1 (REVIEW S2): the local ceiling's folder roots. */
  ceilingRoots?: () => string[];
  /** p8: the write folders remembered by a local "always" for (organization, DevOps engineer), narrowed to the ceiling. */
  rememberedWrites?: (orgId: string, agentId: string) => string[];
  /**
   * gate-fixes-5: a DevOps write needs a folder above the local ceiling: the "needs a change on your computer" step
   * (`devops.ceiling:<requestId>`), the same one a Desk switch above the ceiling raises.
   */
  ceilingStep?: (requestId: string, shiftId: string, folder: string) => void;
  /** gate-fixes-3 (c): the outer box's toolchain write (the local "download tools" tick), or null. */
  toolchainWrite?: () => import('../adapters/types.ts').ToolchainWrite | null;
  /** quiet-approvals S6: `aom test-services up <recipe>` of an outer-box DevOps shift (the runner runs Docker itself). */
  testServicesUp?: (msg: ShiftStartMsg, recipeText: string) => Promise<IpcRpcResponse>;
  /** The capability registry (`aom skill show|list`, and the index in the instructions of an agent whose role lists skills). */
  capabilities?: CapabilityRegistry;
  /** The capabilities found in a project's checkout changed: tell the server (metadata only). */
  onProjectCapabilities?: (projectId: string, r: ProjectIndexResult) => void;
  paths: RunnerPaths;
  config: RunnerConfig;
  adapters: Map<string, RuntimeAdapter>;
  ipc: IpcServer;
  /** easy-runner-setup [B3]: this process's approvals page port, never opened to a sandbox. */
  windowPort?: () => number | undefined;
  transport: ShiftTransport;
  outbox: Outbox;
  log?: Logger;
  /** Finds the local clone for a normalized remote URL. */
  findRepo: (remoteUrlNormalized: string) => Promise<RepoReport | undefined>;
  /** This runner's app token probe (its own key store and broker); none: a shift for a selected app fails closed. */
  appProbe?: AppTokenProbe | null;
  /** This workstation's clone by catalog key (path relative to a repoRoot): reference repositories picked on this workstation. */
  findLocal?: (localKey: string) => Promise<{ localPath: string } | undefined>;
  /** The runner's HTTP calls to the server (attachment bytes). Absent: attachments are not copied. */
  http?: ServerHttp;
  /** Forwards an rpc to the server (`rpc.request`). */
  rpc: (shiftId: string, method: string, params: Record<string, unknown>) => Promise<IpcRpcResponse>;
  /** The project graph (docs/design/project-graphs.md): `aom graph ...` and the "Graph context" section. Absent: none. */
  graph?: () => GraphService | undefined;
  /** `aom recipe save`: write a drafted delivery recipe into the project vault (docs/design/ceo-front-door.md 10). */
  recipeSave?: (
    shiftId: string,
    params: Record<string, unknown>,
    maintenance?: MaintenanceScope,
  ) => Promise<IpcRpcResponse>;
  /** `aom deploy probe` (DevOps in a scan): the fixed read-only probe, answered on this workstation. */
  deployProbe?: (
    shiftId: string,
    params: Record<string, unknown>,
    targets: Array<{ name: string; host: string | null }>,
  ) => Promise<IpcRpcResponse>;
  /** Writes (and commits, pushes) a file into a vault clone: `aom publish` puts research notes there (M6). */
  writeVault?: (
    cmd: VaultWriteCommand,
  ) => Promise<{ written: boolean; committed: boolean; pushed: boolean; paused: boolean }>;
  /** The shift limit in force and its source (default: `config.json`'s `maxConcurrentShifts`, source runner config). */
  shiftCap?: () => ShiftCap;
  /** Runs before a shift is put back for an expired login: the runner tells the server the runtime is paused first. */
  beforeAuthReject?: () => Promise<void>;
  /** Text for the agent's instructions about granted MCP servers that need a sign-in here (empty: none). */
  mcpSignInNote?: (granted: readonly string[] | undefined) => string;
  /**
   * The runner's browser tool for a browser role's card shift (`aom browser`, docs/RUNNER.md "Runner browser tool"): set up at
   * shift start (available with what it reaches, or the reason it is not), answers the `browser` RPC, closed at shift end.
   * Absent: the tool is not provided, and the shift is told so at start.
   */
  browser?: ShiftBrowser;
  /**
   * The runner config `browserMcp`: whether this runtime and model get the typed browser tool as well (docs/RUNNER.md
   * "Typed tool"). Asked only for a browser shift whose tool is available, on an adapter that can serve it. Absent: never.
   */
  browserMcpWanted?: (runtime: string, model: string | undefined) => boolean;
  /** Test/dev override of `maxShiftMinutes` (milliseconds). */
  maxShiftMsOverride?: number;
  /** How long a report waits for `shift.report.result` before being treated as queued. Default 120 s. */
  /** `aom runner restart` in a DevOps shift: the restart waits for the shift's end to be acknowledged. */
  onRunnerRestart?: (shiftId: string, reason: string | undefined) => void;
  /** Called after `shift.ended` was queued (with its outbox frame id). */
  onShiftEnded?: (shiftId: string, frameId: string | undefined) => void;
  /** GWP-183: a DevOps shift left the active list (its request may have closed meanwhile). */
  onDevopsShiftGone?: (requestId: string) => void;
  reportWaitMs?: number;
  /** Test hook: how long one `aom handoff` call waits for the checks (default `HANDOFF_CALL_WAIT_MS`). */
  handoffCallWaitMs?: number;
  /** How long the session may linger after an accepted report. Default 2 min. */
  exitGraceMs?: number;
  progressFlushMs?: number;
  /** The server accepts `run.usage` (live usage for the provider caps); absent: no. */
  liveUsage?: () => boolean;
  /** The server accepts the live usage of a delegate (it announced `DELEGATE_GRANTS_FEATURE`). */
  delegateUsage?: () => boolean;
  /** Tester environment check before the session starts (default: Docker and the deployed app). */
  envChecker?: EnvChecker;
  /** How `aom transcript` reaches yt-dlp and the web (default: the real ones; tests inject fakes). */
  transcript?: TranscriptDeps;
  /**
   * `aom devops install` (owner 2026-11-21): the DevOps side of the runner runs a project package install in the shift's
   * worktree under the local policy (the agent's scrubbed Bash cannot write package.json or the lockfiles).
   */
  devopsInstall?: (req: {
    shiftId: string;
    dir: string;
    repo: string;
    change: DependencyChange;
  }) => Promise<IpcRpcResponse>;
  /**
   * `aom starter add <starter>`: the runner adds a catalogue starter to the card's worktree (docs/STACK-CATALOGUE.md).
   * `dir` is always the shift's worktree; the only agent input is the starter id.
   */
  addStarter?: (req: {
    shiftId: string;
    dir: string;
    repo: string;
    starterId: string;
    identity: { name: string; email: string };
  }) => Promise<IpcRpcResponse>;
  /** `aom git status|connect` for the DevOps engineer (the runner drives the login on this workstation). */
  git?: { handle(method: string, params: Record<string, unknown>): Promise<IpcRpcResponse> };
  /** The ticket systems of this workstation: a batch intake shift reads its ticket (`aom source read`) like an intake chat. */
  external?: () => ExternalAdapters | undefined;
  /** Credentials for pushing a working branch the runner creates (absent: the user's own git setup). */
  gitAuth?: GitAuth;
  /**
   * Credentials for one shift from its post-as plan: repositories that post as an app push and fetch with this runner's
   * installation tokens, every other repository with `gitAuth`. `originRefusal` is the fail-closed check of a clone's
   * origin (an app pushes over https only), as a wire error. Absent: `gitAuth` for every shift, as before.
   */
  shiftCredentials?: (plan: PostAsPlan | null | undefined) => {
    auth: GitAuth;
    /** Drops a token the host refused for a push to `url` (app repositories). */
    renew?(url: string, rejected: string): Promise<void>;
    originRefusal(url: string | null | undefined): string | null;
    /** The app a remote URL posts as under this plan (null = today's credentials and identity). No secret. */
    appFor?(url: string): { label: string; botName: string; botEmail: string } | null;
  };
  /** The organization source folder of an organization (the architect reads every repository under it, read-only). */
  orgSourceFolder?: (orgId: string) => string | undefined;
  /** Brings the local working branch of a repository up to date after a fetch (runs under the clone's lock). */
  syncAfterFetch?: (target: {
    repoId: string;
    remoteUrlNormalized: string;
    workingBranch: string;
  }) => Promise<void>;
  /** Idle watchdog thresholds and clock (tests shorten them). */
  idle?: Partial<IdleLimits> & { now?: () => number };
  /** Agent toolchains (PATH, read access, variables of sandboxed agents; `aom toolchain` of the DevOps engineer). */
  toolchains?: ToolchainRegistry;
  /** Resolves when the first tool-folder check after a start has an outcome; awaited before a session takes its toolchains. */
  firstToolCheck?: () => Promise<unknown> | undefined;
  /** T4: the owner allowed install scripts for this normalized remote (policy.json `installScripts`); absent: never. */
  installScriptsAllowed?: (remote: string) => boolean;
  /** Run a branch (#58): the environments `aom run` of a DevOps `run` request works on. */
  runs?: RunManager;
  /** Test hook: how a new card worktree is prepared (default: `prepareWorktree`). */
  prepareWorktree?: typeof prepareWorktree;
  /** Test hook: how the worktree is built for E2E before a Test shift (default: `ensureWorktreeBuild`). */
  ensureWorktreeBuild?: typeof ensureWorktreeBuild;
  /** Test hook: the time budget of a handoff's checks (default `CHECKS_BUDGET_MS`). */
  checksBudgetMs?: number;
  /** Test hook: the time limit of the safe lint/format fix step on a conflict resolution (default 2 minutes). */
  conflictAutofixTimeoutMs?: number;
  /** Test hook: how long the shift end waits for a conflict report still in its checks (default `CONFLICT_SUBMIT_WAIT_MS`). */
  conflictSubmitWaitMs?: number;
  /** Test hook: how long the shift end waits for aborted conflict checks to be reaped (default `CONFLICT_ABORT_GRACE_MS`). */
  conflictAbortGraceMs?: number;
  /** Test hook: how long the shift end waits for a still-running session to stop (default `TEARDOWN_STOP_MS`). */
  teardownStopMs?: number;
  /** Test hook: the sweep of the processes a shift left running (default `killShiftProcesses`). */
  killShiftProcesses?: typeof killShiftProcesses;
  /** The runner config's `handoffChecksConcurrency` (absent: half the CPUs). */
  checksConcurrency?: () => number | undefined;
  /** The runner config's `handoffOverloadFactor` (absent: `OVERLOAD_FACTOR_DEFAULT`). */
  overloadFactor?: () => number | undefined;
  /** The runner config's `handoffOverloadWaitMin` (absent: `OVERLOAD_WAIT_MAX_MIN_DEFAULT`). */
  overloadWaitMaxMin?: () => number | undefined;
  /** Test hook: where the machine load at a check timeout is read (default: `realLoadSource()`). */
  loadSource?: LoadSource;
  /** Test hook: how a card worktree's submodules are filled (default: `initWorktreeSubmodules`). */
  initWorktreeSubmodules?: typeof initWorktreeSubmodules;
  /** Test hook: the offline submodule fill of the conflict pre-move check folder. */
  fillSubmodules?: typeof fillSubmodules;
  /** Test hook: how a DevOps conflict's scratch clone is made (default: `makeScratchClone`). */
  makeScratchClone?: typeof makeScratchClone;
  /** The upper bound of a scratch clone's fetch in ms (default `SCRATCH_CLONE_TIMEOUT_MS`). */
  scratchCloneTimeoutMs?: number;
  /** card 22: the https retry of a failed ssh submodule fill (the runner's `httpsRetryFor`); absent: no retry. */
  submoduleHttpsRetry?: (url: string, auth: GitAuth) => Promise<string | undefined>;
  /** Called after the local test services seen at a shift start changed (the runner writes them to its status file). */
  onTestServices?: () => void;
  /** Test accounts for deploy targets (the tester of a remote target gets them as a 0600 dotenv file). */
  targetSecrets?: TargetSecrets;
  /** Test hook: how a remote target is probed before a tester shift starts (default: an HTTP request). */
  probeTarget?: (url: string) => Promise<string | null>;
  /** Test hook: whether a declared local test service answers at shift start (default: a 1 s TCP connect). */
  probePort?: (host: string, port: number) => Promise<boolean>;
  /** Claude sessions started on this workstation (resume decisions); default: `<data dir>/sessions.json`. */
  sessions?: SessionRegistry;
  /** Test hook: free bytes of a folder (default: statfs). */
  diskFree?: (path: string) => number;
  /** Test hook: where the OS temp folder is (the disk check measures it). */
  diskTmpDir?: string;
  /** Free-space limits of the disk check (tests lower them). */
  diskLimits?: { minTmp?: number; minData?: number };
  /**
   * The low-disk stop limit (`DiskGuard.startHold`): why a new shift may not start now, or null. A guard that throws
   * never refuses a shift.
   */
  diskHold?: () => Promise<string | null>;
  /** The reason a held start is refused with: `busy` for a server with `disk-guard:1`, else `worktree_failed`. */
  diskHoldReason?: () => 'busy' | 'worktree_failed';
  /** After the server released the claim of a shift whose report was accepted: how long Claude gets to write its result line. Default 5 s. */
  claimLostGraceMs?: number;
  /** How often a running session's context size is sent to the server. Default 2 min. */
  contextReportMs?: number;
  /** An unexpected failure of the runner's own code while handling a shift (sent to the server as `runner.error`). */
  reportError?: (err: unknown, context: string) => void;
}

/** The server's answer to a `shift.report`: what the agent is told (and any ledger matches for a question). */
interface ReportVerdict {
  accepted: boolean;
  error?: string;
  message?: string;
  matches?: LedgerMatch[];
  /** Accepted but not terminal: the shift carries on. */
  continueShift?: boolean;
}

/** Roles whose stages only read the code and record a verdict: they make no commits of their own. */
/** GWP-625: the read box of a harness runtime (opencode, Gemini CLI): the shell runs only aom, so git is not there. */
const HARNESS_READ_BOX_NOTE =
  'Read the project folders listed above with your file tools. Your shell runs only aom: git is not available, so a design on a card branch is read through aom or the vault.';
/** GWP-652: the read box on Codex, which reads files only through its shell: `aom file` reads inside the box. */
export const CODEX_READ_BOX_NOTE =
  'Read the project folders listed above with `aom file list <folder>` and `aom file read <file> [--from <line>]` (at most 250 lines per call; continue with --from). Your shell runs only aom: no cat, ls, rg or git. Secret files, sign-in folders and anything outside these folders are refused. A design on a card branch is read through aom or the vault.';

/** The read-box note of a runtime: none for Claude Code (its git hint holds), `aom file` for Codex, file tools otherwise. Pure. */
export function readBoxNote(runtime: string | undefined): string | null {
  if (!runtime || runtime === 'claude-code') return null;
  return runtime === 'codex' ? CODEX_READ_BOX_NOTE : HARNESS_READ_BOX_NOTE;
}

const READ_ONLY_ROLES = new Set(['planner', 'pre_reviewer', 'reviewer']);

/** Runtimes whose adapter enforces the read-only consult session policy (GWP-614); any other refuses a consult shift. The server checks the same set. */
export { CONSULT_READ_ONLY_RUNTIMES };

/** The tracker ticket key the card came from (`DCPL-4276`), the only reference that may appear in a commit message. */
const TICKET_KEY = /^[A-Za-z][A-Za-z0-9]*-\d+$/;
const ticketOf = (msg: ShiftStartMsg): string | null => {
  const k = msg.brief.card.fields.externalRef;
  return typeof k === 'string' && TICKET_KEY.test(k.trim()) ? k.trim() : null;
};

/** The architect's investigate shift resolves a conflicted merge of the main branch: its merge in progress is kept. */
const keepsMainMerge = (msg: ShiftStartMsg): boolean =>
  msg.agent.roleKey === 'architect' && msg.brief.shift.stage.startsWith('investigate');
/** A merge in progress that is kept: the architect's merge of main, or the merge of a later game upload. */
const keepsMerge = (msg: ShiftStartMsg): boolean =>
  keepsMainMerge(msg) || (msg.kind === 'card' && !!msg.prepare.gameFiles);

type DockerGate = { upstream: string; instance: string; containerEgress: boolean };
/** gate-fixes-1 F3: see `ActiveShift.docker`. */
export type DockerDecision =
  | { state: 'gate'; gate: DockerGate }
  | { state: 'switch' }
  | { state: 'unavailable'; reason: string };

/**
 * gate-fixes-1 F3: the Docker of an outer-box run. No gatekeeper (no daemon, or off on this computer): unavailable, whatever
 * the switch says (turning it on would not help). Otherwise the job's own access (server switch AND ceiling, narrowed at the
 * runner's entry) decides: the gatekeeper, or the switch.
 */
export function dockerDecision(
  allowDocker: boolean,
  gate: DockerGate | null | undefined,
  unavailable: string | null | undefined,
): DockerDecision {
  if (!gate)
    return { state: 'unavailable', reason: unavailable || 'Docker is not available on this computer' };
  return allowDocker ? { state: 'gate', gate } : { state: 'switch' };
}

interface ActiveShift {
  msg: ShiftStartMsg;
  /** quiet-approvals R1: how a DevOps request shift runs (absent: not decided here, the DevOps profile as before). */
  devopsMode?: DevopsMode;
  /** runner-bare-bin (S4, B5): the session runs in a box the runner built (inner or outer): nothing it reports is trusted. */
  boxed?: boolean;
  /**
   * gate-fixes-1 F3: an outside (outer box) run's Docker, decided once before the texts: through the gatekeeper (`gate`), off
   * by the workstation switch (`switch`: the guard asks for the switch), or not reachable at all (`unavailable`).
   */
  docker?: DockerDecision;
  /** quiet-approvals R1: the box session asked to leave the box; at its end the runner holds the same shift. */
  devopsOutside?: { why: string; needs: string; writes?: string[] };
  /** GWP-34: a re-check of a held request: no lifecycle messages, reports only `devops_not_needed`. */
  recheckOnly?: boolean;
  /** GWP-34: what the re-check session said (`aom devops-still-needed`). */
  recheckStill?: string;
  /** GWP-34: facts for the re-check instructions of this session (runner-made, never server text). */
  recheck?: RecheckFacts;
  /**
   * p3 card 8: the folders outside the box this run may write in (`aom devops-outside --write`), passed only by a LOCAL yes
   * on the held item (`runApproved`); the box opens each one again through `openGrantFolder` (ceiling, deny lists).
   */
  onceWriteFolders?: string[];
  /** Set at the end of such a session: the runner is told after the shift's cleanup. */
  outsideHandover?: boolean;
  /** quiet-approvals S7: the scratch clone of a conflict request in the box (the runner fetches its handover refs). */
  scratchClone?: ScratchClone;
  /** GWP-158: the clone/ folder this shift may have made (set just before it is made); removed at the shift end. */
  scratchCloneDir?: string;
  /** GWP-158: the read of the resolution from the scratch clone while it runs (the shift end waits for it). */
  conflictRead?: Promise<unknown>;
  /** What a delegate that works shares with this shift (its working directory and read folders). */
  delegateWork?: DelegateWork;
  startedAt: Date;
  token?: string;
  /** The token's env file; `revoke()` ends both (see session/shift-credential.ts). */
  credential?: IssuedShiftCredential;
  session?: RuntimeSession;
  worktree?: WorktreeResult;
  /** A design before the dependencies landed: a detached read-only checkout of the working branch, removed at the end. */
  readOnlyCheckout?: { path: string; repoPath: string; baseBranch: string };
  /** GWP-511: the repository of a read-only checkout was put back (at shift end, or by the fallback when the run threw) */
  repoRestored?: boolean;
  /** A release prep task: its detached worktree from the release work ref. */
  prepTask?: PrepTaskWorktree;
  /**
   * GWP-566: a DevOps agent's release prep runs in the outer box narrowed for it (the worktree its only writable folder, the
   * clone read-only, no credentials, grants, tool folder, Docker or egress). Set at every start, never from the server.
   */
  prepBox?: true;
  startSha?: string;
  /** The card branch tip this shift's own tester report recorded (a report the server refused may be sent again). */
  verdictTip?: string;
  /**
   * Where a committing role that may not move its branch is rolled back to when it rewrote the branch (`branchRewritten`):
   * the start, then the branch tip after each accepted report (absent: `startSha`).
   */
  restoreSha?: string;
  /** lean team: the paths changed since the commit the owner approved (reported on shift.started). */
  approvalDiff?: Awaited<ReturnType<typeof approvalDiff>>;
  /** lean team: the paths changed since the reviewed and tested commits (reported on shift.started). */
  verdictDiffs?: Awaited<ReturnType<typeof approvalDiff>>[];
  branchesAtStart: BranchSnapshot;
  /** GWP-358: the stored start snapshot a resumed read-only shift keeps (from its persisted record). */
  storedRepoAtStart?: StoredSnapshot;
  /** GWP-358: the repository snapshot of a read-only shift (taken at the first start, kept with the shift's record). */
  repoAtStart?: RepoSnapshot;
  /** The branches origin had at this shift's fetch (reported on shift.started so the server's branch list is fresh). */
  originBranches?: string[];
  stopReason?: StopReason | 'timeout' | 'idle';
  /** Idle watchdog: when the runtime last produced anything, whether its turn finished, and when it was told off. */
  lastActivity: number;
  turnDone: boolean;
  idleNoteAt?: number;
  idleBusy?: boolean;
  reportState: 'none' | 'pending' | 'accepted';
  pendingReports: Map<string, (r: ReportVerdict) => void>;
  guardViolations: GuardViolation[];
  /** T10 (R4-S3): what the guard refused in this shift, by exact (redacted, normalized) command. */
  guardRefusals: Map<string, { rule: string; target?: string; targetIsDir?: boolean }>;
  /** A DevOps shift: the card worktrees when it started (devops/card-fence.ts, uat-runner-fixes-3 finding 2). */
  cardFence?: { before: CardWorktreeSnapshot; startedAtMs: number; ended?: boolean };
  /** T7: a server conflict request: the branch the runner may move after "Resolved:", and the conflict refs at start. */
  conflictFf?: {
    target: ConflictTarget;
    before: ConflictRefSnapshot;
    done?: boolean;
    /** GWP-634: format/lint findings returned to this shift and not repaired yet. */
    returned?: { sha: string; text: string; reason: string; quarantineRef: string; report: ShiftReport };
    /** How many times findings went back to this shift (at most `CONFLICT_FAST_RETURNS_MAX`). */
    returns?: number;
    /** Set at the shift end: refuse with the pending findings, without checking again. */
    finalize?: string;
  };
  /** GWP-634: the text a terminal report of this shift is rejected with (format/lint findings returned to the shift). */
  conflictReturn?: string;
  /** GWP-164: what the runner did with the conflict resolution (attached to the devops_done report; never the agent's). */
  conflictMove?: ConflictMove;
  /** GWP-168: the shift was stopped before the runner moved the branch; nothing was moved or reported. */
  conflictAborted?: boolean;
  /**
   * GWP-164: the terminal report of a conflict shift being submitted (the runner's checks can take minutes). A second
   * terminal report waits for it, so no devops_done ever leaves without the runner's conflictMove.
   */
  conflictSubmit?: Promise<unknown>;
  /** Aborted by `handleStop` (a server stop or cancel, or the runner's shutdown); never by the shift's own timeout. */
  stopAbort: AbortController;
  finalText?: string;
  progress: Array<{ at: string; kind: 'text' | 'tool' | 'status'; text: string }>;
  env: Record<string, string>;
  graceTimer?: NodeJS.Timeout;
  /** Pages the agent opened with its web tools (no fabrication: reported feed items must be among them). */
  fetched: FetchedUrls;
  /** Transcripts fetched in this shift with `aom transcript`, by normalized URL. */
  transcripts: Map<string, { ref: TranscriptRef; title: string }>;
  /** The brief the agent sees: the server's brief plus what the runner read from the vault (PROJECT.md, taste.md). */
  brief?: ShiftBrief;
  /** What the shift took to find its way in the code (sent on `shift.ended` as numbers). */
  counter?: ContextCounter;
  /** Resumed after a runner restart: the server already holds the claim and has seen accepted/started. */
  resumed?: boolean;
  /** The card branch was rebased (or merged) onto its base before the shift: the commit moved with it. */
  rebased?: boolean;
  startedSent?: boolean;
  sandbox?: Sandbox;
  /** The commit identity resolved for this shift (project setting, repository, workstation); null when none is set. */
  identity?: { name: string; email: string; source: string } | null;
  /** What the "merge latest main first" step did (reported with `shift.started`). */
  syncMain?: { result: NonNullable<ShiftStartedSyncMain['result']>; commit?: string; files?: string[] };
  /**
   * Path-limited edit: the merge of main was undone because it conflicts in these files the session cannot write. Kept apart
   * from `syncMain`, which goes on the wire as it is (its `result` is then `skipped_conflict`).
   */
  syncMainOutOfScope?: string[];
  /** What bringing the card branch up to date with origin's working branch did (`prepare.updateBranch`). */
  branchUpdate?: BranchUpdateWire;
  /**
   * The builder's `aom git update-branch` this shift: the branch moved (`done`), or `--resolve` left the merge of origin's
   * `target` for the builder (`merging`, `aom git verify-merge` finishes it). Kept apart from `branchUpdate` (the wire value).
   */
  inShiftUpdate?: InShiftUpdate;
  /** `origin/<main>` SHAs merged into the card branch this shift: the guard exempts what those merges brought in. */
  mainShas: string[];
  /** What the upload step of `prepare.gameFiles` did (the wire value), and the note for the builder when it waits. */
  gameFiles?: GameFilesStarted;
  gameFilesNote?: string;
  /**
   * What the start of the shift found and settled in a reused worktree (a half-finished rebase or merge, another
   * branch's files): posted on the card after `shift.accepted` and named in the instructions. In memory only.
   */
  startSettle?: Array<{ note: string; keptAt?: string | undefined; operation?: GitOperation | undefined }>;
  /** Shas of the card's base and working branch (local and origin/): merges of them are exempt in the guard. */
  baseTips: string[];
  /** gate-fixes-4 F2: origin's tip of the card's base when the shift started (Rule B), the "Base commit" agents get. */
  baseSha?: string;
  /** GWP-80: `baseSha` was read from origin (Rule B), not from the clone's `origin/<base>` (the check proposal needs it). */
  baseFromOrigin?: boolean;
  /**
   * GWP-80: origin's default branch from the ls-remote of the shift start (the guard protects it; never the clone's
   * `origin/HEAD`). null: origin names none; absent: it could not be read.
   */
  originHead?: string | null;
  /** The start-of-shift origin read: origin's tips of the base, working and main branch (null: no such branch). */
  originStartTips?: Record<string, string | null>;
  /** Why origin's default branch could not be read at this shift's start (its own start note; text only). */
  originHeadWhy?: string;
  /** The start-of-shift origin read failed: named in a guard refusal (repo, branch, git's first line). */
  originReadError?: OriginReadFailure;
  /** Fingerprints of the paths already dirty at the shift start: unchanged ones are not this shift's doing (guard). */
  dirtyAtStart?: DirtySnapshot;
  /** Refusals of the leftovers commit already noted on the card this shift (reason and tree): one note each. */
  autoCommitRefusals: Set<string>;
  /** When the shift's start sha was taken (ms since epoch). */
  startedAtMs?: number;
  /** A handoff's checks are running (a second `aom handoff` meanwhile is refused). */
  checksRunning?: boolean;
  /**
   * The running handoff checks (one run, at one commit): an `aom handoff` call waits for it at most `HANDOFF_CALL_WAIT_MS`
   * and a repeat call at the same commit joins it.
   */
  checksInFlight?: {
    headSha: string;
    startedAt: number;
    totalMs: number;
    /** `git status --porcelain` when the run started: a change to it while the checks ran voids the result. */
    status: string;
    /** The attachment and note of the run: the regenerated assistant pack moves the head and the changed paths. */
    att: Record<string, unknown>;
    packNote: string;
    promise: Promise<RunChecksResult>;
    waiting?: boolean;
  };
  /** A suite card's unit suites, run by the runner in the background (tester shifts with `brief.regressionUnits`). */
  regressionUnits?: RegressionUnits;
  /** The hosted CI evidence for `startSha`, collected once the unit suites finished with failures (GWP-385). */
  hostedCi?: Promise<HostedCiEvidence>;
  /** A suite card's tester: the suite job's results copied into the shift's scratch (null: the job folder is not here). */
  suiteResults?: SuiteResultsCopy | null;
  /** The adapter serves the typed browser tool in this shift (a browser shift with the tool available, switched on). */
  browserMcp?: boolean;
  /** The `# This shift` notes of the first message (printed again after a compaction and by `aom shift context`). */
  shiftContext?: string;
  /** The hash of the last refusal posted on the card this shift (the same refusal is posted once). */
  lastRefusalHash?: string;
  /** The dependencies were prepared (or found prepared) before this shift's handoff checks. */
  depsRefreshed?: boolean;
  /** Aborted when the shift ends: kills the running checks. */
  checkAbort?: AbortController;
  /** Aborted when the shift is stopped: ends the preparation of a new worktree. */
  prepAbort?: AbortController;
  /** What preparing the new card worktree did (reported with `shift.started`, told to the agent). */
  worktreePrep?: PrepResult;
  /** What filling the card worktree's submodules did (one `submodules` step; part of `worktreePrep`). */
  submodulesStep?: PrepStep;
  /** Check results by head, check and command: a second handoff at the same head does not run them again. */
  checkCache?: Map<string, { evidence: CheckEvidence; log: string }>;
  /** The tester's environment forwarders (Unix sockets to the environment's ports), closed when the shift ends. */
  forwards?: EnvForwards;
  /** Releases the hold on the agent's TMPDIR (see `holdAgentTmp`). */
  releaseTmp?: () => void;
  /** Releases this shift's claim on its worktree (the sandbox stubs stay while another shift uses it). */
  releaseWorktree?: () => void;
  /** Releases this shift's hold on its card (see `CardBarrier`): the next shift of the card may start. */
  releaseCardBarrier?: () => void;
  /** The runner moves of the branch the guard accepted and the card thread was told of (`<from>><to>`). */
  runnerMovesNoted?: Set<string>;
  /** gate-fixes-2 D2: ends this shift's writer count on its clone (after the agent process is dead). */
  releaseWriter?: () => Promise<void>;
  /** The server accepted a terminal report of this shift (as opposed to `reportState`, which a lost claim also sets). */
  reportAccepted?: boolean;
  /**
   * The server said this shift's claim is gone (`claim_lost`): a report it sent was never accepted. Kept apart from
   * `stopReason`, which keeps the first stop's reason (a member-removal stop followed by a heartbeat's `claim_lost`).
   */
  claimLost?: boolean;
  /** Resolves when the agent's event stream has ended (the process is gone and its result line was read). */
  streamEnded?: Promise<void>;
  /** When the event stream ended (ms), for the stop rule of `clear-stopped-shift`. */
  streamEndedAt?: number;
  /** The shift's end cleanup (the `handleStart` teardown), set at its start; idempotent. */
  teardown?: () => Promise<void>;
  /** The teardown ran (by the shift's own end or by `clear-stopped-shift`). */
  tornDown?: boolean;
  /** DevOps cleared this stopped shift: its end path sends no report and makes no commit. */
  cleared?: boolean;
  /** Settled when the verdict of a terminal report in flight is applied (or timed out); undefined without one. */
  terminalVerdict?: Promise<void>;
  /** Claude's session id of this shift, once the stream said it. */
  runtimeSessionId?: string;
  /** The session this shift was asked to resume, and what the runner decided (reported with the first session update). */
  resumeAsked?: { sessionId: string; state: ResumeState; detail?: string; cwd: string };
  lastContextSent?: number;
  usageSentAt?: number;
}

type ShiftStartedSyncMain = {
  result: 'merged_into_working' | 'merged_into_card' | 'conflict_in_card' | 'skipped_conflict';
};

/**
 * The branches the guard protects for a shift: the configured main branch, the project's working branch, the card's
 * base and (GWP-80) origin's default branch as origin said at the shift start, never the clone's `origin/HEAD`.
 */
export function protectedBranchesOf(s: {
  msg: Pick<ShiftStartMsg, 'prepare' | 'worktree'> & {
    brief: { project: Pick<ShiftStartMsg['brief']['project'], 'workingBranch'> };
  };
  worktree?: { baseBranch: string };
  originHead?: string | null;
}): string[] {
  return [
    ...new Set(
      [
        s.msg.prepare.syncMain?.mainBranch ?? s.msg.worktree?.mainBranch,
        s.msg.brief.project.workingBranch,
        s.worktree?.baseBranch,
        s.originHead,
      ].filter((b): b is string => typeof b === 'string' && b.length > 0),
    ),
  ];
}

/** On-disk record of a running shift (`<dataDir>/active-shifts/<shiftId>.json`). */
interface PersistedShift {
  msg: ShiftStartMsg;
  startedSent: boolean;
  /** quiet-approvals R1: how the shift ran; a DevOps request shift persisted without it resumes in the box. */
  devopsMode?: DevopsMode;
  mainShas?: string[];
  baseTips?: string[];
  baseSha?: string;
  baseFromOrigin?: boolean;
  inShiftUpdate?: InShiftUpdate;
  originHead?: string | null;
  originStartTips?: Record<string, string | null>;
  originHeadWhy?: string;
  originReadError?: OriginReadFailure;
  dirtyAtStart?: DirtySnapshot;
  /** GWP-358: a read-only shift's repository snapshot of its first start */
  repoAtStart?: StoredSnapshot;
}

/**
 * Idle watchdog (backlog #53). A shift whose agent process is alive but silent is not making progress (a hung test
 * run, a command waiting for a service the sandbox cannot reach). After `doneMs` of silence once a turn finished, or
 * `turnMs` during a turn, the commands it runs are killed and a note says so; if it is still silent `graceMs` later
 * the shift is stopped (the end-of-shift code saves the work and notes what was left unreported).
 */
export interface IdleLimits {
  turnMs: number;
  doneMs: number;
  graceMs: number;
  checkMs: number;
}

/** A shift that may use the runner's browser tool: a card shift of a role that runs browsers, never DevOps. */
export function browserShift(msg: ShiftStartMsg): boolean {
  return msg.kind === 'card' && !msg.agent.isDevops && msg.agent.permissions.browser === true;
}

/**
 * Whether a shift gets the typed browser tool (docs/RUNNER.md "Typed tool"): a browser shift whose `aom browser` is
 * available, on an adapter that can serve the tool, with the runner config `browserMcp` on for its runtime and model.
 */
export function typedBrowserTool(
  msg: ShiftStartMsg,
  tool: BrowserToolState,
  adapter: Pick<RuntimeAdapter, 'browserMcp'> | undefined,
  wanted: ((runtime: string, model: string | undefined) => boolean) | undefined,
): boolean {
  return (
    browserShift(msg) &&
    tool.available &&
    adapter?.browserMcp === true &&
    wanted?.(msg.agent.runtime, msg.agent.model) === true
  );
}

/**
 * quiet-approvals [B2]: the folder a DevOps request works in (box or outside). e2e-found-fixes B1: the runner's
 * cross-request guard claims this exact path, so it is built here only.
 */
export function devopsRequestDir(sandboxRoot: string, requestId: string): string {
  return join(sandboxRoot, 'devops', requestId);
}

export const IDLE_LIMITS: IdleLimits = {
  turnMs: 20 * 60_000,
  doneMs: 8 * 60_000,
  graceMs: 5 * 60_000,
  checkMs: 30_000,
};

/** The workflow stage of the QA-steps shifts (the server's `QA_STEPS_STAGE`); they are short. */
const QA_STEPS_STAGE = 'qa_steps';
/** The longest design report text attached to an investigation hand-off (the schema's cap). */
const REPORT_TEXT_MAX = 200_000;

const ACCEPTED_MESSAGE = 'Recorded. Finish now; do not make further changes.';

/**
 * The runner log line with the first model call's cache numbers of a session: how much of its start (instruction block,
 * tools, first message) came from the prompt cache. Null when the runtime did not measure it.
 */
export function firstCallLine(u: Usage | undefined): string | null {
  if (!u) return null;
  return `first call: cache read ${u.cacheReadTokens}, cache creation ${u.cacheWriteTokens}, input ${u.inputTokens}`;
}

/**
 * The vaults a shift reads (read-only). Card, question, BA task and CEO shifts read every vault the server named
 * (`vaults`; an older server sends only `vault`); any other shift reads none.
 */
export function shiftVaultsOf(msg: {
  kind?: string;
  vault?: ShiftVault | null;
  vaults?: ShiftVault[];
}): ShiftVault[] {
  if (msg.kind === 'card' || msg.kind === 'question' || msg.kind === 'ba_task' || msg.kind === 'ceo')
    return msg.vaults?.length ? msg.vaults : msg.vault ? [msg.vault] : [];
  return [];
}

/**
 * The vault clones a shift reads only in part: a card shift reads the organization vault without the other projects'
 * folders (the root, everything outside projects/ and its own project folder, the folder the server resolved for the
 * card, never derived from the key). Every other shift, and every other vault, opens whole.
 */
export function cardScopedVaults(
  shiftKind: string | undefined,
  vaultCtxs: ReadonlyArray<{ kind?: string; addDir: string; folder?: string }>,
): ScopedVault[] {
  if (shiftKind !== 'card') return [];
  return vaultCtxs.flatMap((c) =>
    c.kind === 'org' && c.folder ? [{ dir: c.addDir, keep: join(c.addDir, ...c.folder.split('/')) }] : [],
  );
}

/** A refusal raised inside the background checks run (the assistant pack could not be regenerated). */
class HandoffRefused extends Error {}

export class ShiftSupervisor {
  private readonly active = new Map<string, ActiveShift>();
  /** Worktrees an `aom starter add` runs in now. */
  private readonly starterAdds = new Set<string>();
  /** A new shift of a card waits until the previous committing shift of the card has signed off and recorded its tip. */
  private readonly cardBarrier = new CardBarrier();
  private readonly log: Logger;
  /** The card branches this runner created or pushed (T1). */
  private readonly ledger: BranchLedger;

  private readonly sessions: SessionRegistry;
  /** `aom delegate`: read-only persona sub-tasks of a running shift (costs booked under the shift). */
  private readonly delegates: DelegateRunner;

  /** The local test services each project declared at its latest shift start (doctor display only; never feeds settings). */
  private readonly testServicesSeen = new Map<string, TestServicesSeen>();

  /** GWP-358: clones and worktrees whose restore after a read-only shift could not be proven. */
  private readonly quarantine: Quarantine;
  /** GWP-358: the snapshot each quarantined path failed to restore to (kept to retry at the next start). */
  private readonly quarantinedSnapshots = new Map<
    string,
    { pin: PinnedRepo; shiftId: string; pending: PendingItem[] | undefined }
  >();

  constructor(private readonly deps: SupervisorDeps) {
    this.log = deps.log ?? nullLogger;
    this.ledger = BranchLedger.forRoot(deps.paths.root, (m) => this.log.warn(m));
    this.quarantine = Quarantine.forRoot(deps.paths.root);
    this.delegates = new DelegateRunner({
      adapters: deps.adapters,
      paths: deps.paths,
      ipc: deps.ipc,
      rpc: (id, method, params) => deps.rpc(id, method, params),
      reportUsage: delegateUsageReporter(
        () => deps.delegateUsage?.() === true,
        (id, usage) => deps.transport.send('run.usage', { kind: 'delegate', id, usage }),
      ),
      ...(deps.capabilities ? { capabilities: deps.capabilities } : {}),
      ...(deps.log ? { log: deps.log } : {}),
    });
    this.sessions = deps.sessions ?? new SessionRegistry(join(deps.paths.root, 'sessions.json'));
    // native subagents of a session that was running when this runner last stopped are booked from their transcripts
    this.delegates.startNativeRecovery();
  }

  /** Shifts that are running (for `hello` and heartbeats). */
  /** DevOps requests worked by a shift here or held for approval: their containers are theirs to tear down. */
  activeRequestIds(): Set<string> {
    const active = new Set<string>(this.deps.heldRequestIds?.() ?? []);
    for (const a of this.active.values()) if (a.msg.devops?.requestId) active.add(a.msg.devops.requestId);
    return active;
  }

  /** DevOps requests worked by a shift running here right now (NOT the held ones): the maintenance sweep never touches them. */
  inUseRequestIds(): Set<string> {
    const ids = new Set<string>();
    for (const a of this.active.values()) if (a.msg.devops?.requestId) ids.add(a.msg.devops.requestId);
    return ids;
  }

  /** The shifts running here right now. */
  runningShiftIds(): Set<string> {
    return new Set([...this.active.values()].map((a) => a.msg.shiftId));
  }

  activeShifts(): Array<{ shiftId: string; cardId?: string; agentId: string; startedAt: string }> {
    return [...this.active.values()]
      .filter((s) => s.session || s.resumed)
      .map((s) => ({
        shiftId: s.msg.shiftId,
        // a DevOps shift has no card (its brief carries a placeholder)
        ...(s.msg.kind === 'card' && s.msg.brief.card ? { cardId: s.msg.brief.card.id } : {}),
        agentId: s.msg.agent.agentId,
        startedAt: s.startedAt.toISOString(),
      }));
  }

  get size(): number {
    return this.active.size;
  }

  /** A shift's handoff checks are running right now (the post-merge unit run waits for them). */
  checksBusy(): boolean {
    return [...this.active.values()].some((a) => a.checksRunning === true);
  }

  /** GWP-34: a card-style shift slot is free (a held re-check starts only then; it never asks the server for one). */
  hasFreeSlot(): boolean {
    const holders = [...this.active.values()].filter((a) => takesShiftSlot(a.msg.kind));
    return holders.length < this.shiftCap().max;
  }

  /** e2e-found-fixes S4: another shift of this DevOps request is active here (being prepared or running). */
  devopsRequestActive(requestId: string, exceptShiftId: string): boolean {
    for (const a of this.active.values())
      if (a.msg.shiftId !== exceptShiftId && a.msg.devops?.requestId === requestId) return true;
    return false;
  }

  /** The id of the active shift of a DevOps request (a cancel stops it), if any. */
  devopsShiftOfRequest(requestId: string): string | undefined {
    for (const a of this.active.values()) if (a.msg.devops?.requestId === requestId) return a.msg.shiftId;
    return undefined;
  }

  hasShift(shiftId: string): boolean {
    return this.active.has(shiftId);
  }

  /** e2e-found-fixes S4: answers `busy` before anything is prepared (the server retries the shift later). */
  refuseBusy(shiftId: string, detail: string): void {
    this.reject(shiftId, 'busy', detail);
  }

  /** Shifts that take a slot of the shift limit (`takesShiftSlot`: the CEO shift does not; chats run elsewhere). */
  get slotCount(): number {
    let n = 0;
    for (const a of this.active.values()) if (takesShiftSlot(a.msg.kind)) n++;
    return n;
  }

  /** The shift limit in force for the next start and where it comes from. */
  shiftCap(): ShiftCap {
    return this.deps.shiftCap?.() ?? { max: this.deps.config.maxConcurrentShifts, source: 'runner_config' };
  }

  /** Worktree paths of the shifts that are running or starting (the stale-worktree sweep leaves them alone). */
  worktreePaths(): string[] {
    const out: string[] = [];
    for (const s of this.active.values()) {
      if (s.worktree) out.push(s.worktree.path);
      if (s.readOnlyCheckout) out.push(s.readOnlyCheckout.path);
      if (s.prepTask) out.push(s.prepTask.path);
      const spec = s.msg.worktree;
      if (spec) {
        if (spec.path) out.push(spec.path);
        // GWP-725: the planned read-only checkout is busy from the first moment (before it exists)
        if (spec.mode === 'readonly') {
          const ro = readOnlyCheckoutPath(this.deps.paths, s.msg);
          if (ro) out.push(ro);
        }
        out.push(
          this.deps.paths.worktreePath(s.msg.brief.project.key, s.msg.brief.card.ref, s.msg.brief.project.id),
        );
      }
    }
    return out;
  }

  /** Resolves when the shift has fully ended (or was rejected). Never throws. */
  private readonly settling = new Map<string, Promise<void>>();

  /** Resolves when the shift's handleStart, including its temp cleanup, has returned; at once for an unknown id. */
  whenSettled(shiftId: string): Promise<void> {
    return this.settling.get(shiftId) ?? Promise.resolve();
  }

  /** Resolves when every shift now being wrapped up has finished its cleanup. */
  async settledAll(): Promise<void> {
    await Promise.all([...this.settling.values()]);
  }

  async handleStart(
    msg: ShiftStartMsg,
    resume?: {
      startedSent: boolean;
      mainShas?: string[];
      baseTips?: string[];
      baseSha?: string;
      baseFromOrigin?: boolean;
      inShiftUpdate?: InShiftUpdate;
      originHead?: string | null;
      originStartTips?: Record<string, string | null>;
      originHeadWhy?: string;
      originReadError?: OriginReadFailure;
      dirtyAtStart?: DirtySnapshot;
      repoAtStart?: StoredSnapshot;
    },
    opts: {
      devopsMode?: DevopsMode;
      startedSent?: boolean;
      onceWriteFolders?: string[];
      recheckOnly?: boolean;
      recheck?: RecheckFacts;
    } = {},
  ): Promise<void> {
    if (this.active.has(msg.shiftId)) return; // redelivery
    // Low disk: no new shift starts below the stop limit. Running and resumed shifts go on; DevOps shifts free the
    // space; chat and CEO turns write almost nothing. Before the slot check, which must stay synchronous with
    // `active.set`.
    if (
      !resume &&
      !opts.recheckOnly &&
      msg.kind !== 'devops' &&
      takesShiftSlot(msg.kind) &&
      this.deps.diskHold
    ) {
      const hold = await this.deps.diskHold().catch(() => null);
      if (this.active.has(msg.shiftId)) return; // redelivered while reading
      if (hold) {
        this.log.warn(`shift ${msg.shiftId} not started: ${hold}`);
        this.reject(
          msg.shiftId,
          this.deps.diskHoldReason?.() ?? 'busy',
          hold,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          'disk',
        );
        return;
      }
    }
    // The CEO's management shift has a slot of its own (one at a time, outside the owner's limit like a chat): a
    // workstation full of card shifts used to refuse it every time and nothing was logged (backlog #79). Which kinds
    // take a slot is one rule shared with the server and the Workstations page (`takesShiftSlot`).
    if (msg.kind === 'ceo') {
      if ([...this.active.values()].some((a) => a.msg.kind === 'ceo')) {
        this.reject(
          msg.shiftId,
          'busy',
          'a CEO shift is already running',
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          'shifts',
        );
        return;
      }
    } else if (msg.kind === 'consult') {
      // Consult shifts have a small reserved capacity of their own, outside the build limit: the server's number of
      // slots, never above the runner's hard ceiling (GWP-614).
      const slots = consultSlotsOf(msg.consultation?.slots);
      if ([...this.active.values()].filter((a) => a.msg.kind === 'consult').length >= slots) {
        this.reject(
          msg.shiftId,
          'busy',
          `all ${slots} consultation slot(s) are in use`,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          'shifts',
        );
        return;
      }
    } else {
      const cap = this.shiftCap();
      const holders = [...this.active.values()].filter((a) => takesShiftSlot(a.msg.kind));
      if (holders.length >= cap.max) {
        // GWP-34: a held re-check never rejects the held shift (the server would end it and re-dispatch the request)
        if (opts.recheckOnly) {
          this.log.info(`shift ${msg.shiftId}: re-check of a held request skipped (no free slot)`);
          return;
        }
        const capacity = capacityOf(cap, holders);
        this.reject(
          msg.shiftId,
          'busy',
          busyDetail(capacity),
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          capacity,
          undefined,
          undefined,
          undefined,
          'shifts',
        );
        return;
      }
    }
    const shift: ActiveShift = {
      msg,
      startedAt: new Date(),
      lastActivity: Date.now(),
      turnDone: false,
      branchesAtStart: {},
      reportState: 'none',
      pendingReports: new Map(),
      stopAbort: new AbortController(),
      guardViolations: [],
      guardRefusals: new Map(),
      progress: [],
      fetched: new FetchedUrls(),
      transcripts: new Map(),
      counter: new ContextCounter(msg.graph?.arm ?? 'none'),
      env: {},
      mainShas: resume?.mainShas ? [...resume.mainShas] : [],
      baseTips: resume?.baseTips ? [...resume.baseTips] : [],
      ...(resume?.baseSha ? { baseSha: resume.baseSha } : {}),
      ...(resume?.baseFromOrigin ? { baseFromOrigin: true } : {}),
      ...(resume?.inShiftUpdate ? { inShiftUpdate: { ...resume.inShiftUpdate } } : {}),
      ...(resume && resume.originHead !== undefined ? { originHead: resume.originHead } : {}),
      ...(resume?.originStartTips ? { originStartTips: { ...resume.originStartTips } } : {}),
      ...(resume?.originHeadWhy ? { originHeadWhy: resume.originHeadWhy } : {}),
      ...(resume?.originReadError ? { originReadError: { ...resume.originReadError } } : {}),
      ...(resume?.dirtyAtStart ? { dirtyAtStart: { ...resume.dirtyAtStart } } : {}),
      ...(resume?.repoAtStart ? { storedRepoAtStart: resume.repoAtStart } : {}),
      autoCommitRefusals: new Set<string>(),
      ...(resume ? { resumed: true, startedSent: resume.startedSent } : {}),
      ...(opts.devopsMode ? { devopsMode: opts.devopsMode } : {}),
      // p3 card 8: once write folders only for an outside run (the outer box opens them; the inner box has none)
      ...(opts.devopsMode === 'outside' && opts.onceWriteFolders?.length
        ? { onceWriteFolders: [...opts.onceWriteFolders] }
        : {}),
      // a shift that left the box: the server already saw it start
      ...(opts.startedSent ? { startedSent: true } : {}),
      ...(opts.recheckOnly ? { recheckOnly: true } : {}),
      ...(opts.recheck ? { recheck: opts.recheck } : {}),
    };
    this.active.set(msg.shiftId, shift);
    // tool-pin-lib S6: an approved run outside the box runs as the user and could write the Guildwise tool folder
    const outside = shift.devopsMode === 'outside';
    if (outside) noteOutside(1);
    let settle!: () => void;
    const settled = new Promise<void>((r) => (settle = r));
    this.settling.set(msg.shiftId, settled);
    shift.teardown = () => this.teardownShift(shift, outside, settled, settle);
    try {
      await this.run(shift);
    } catch (err) {
      this.log.error(`shift ${msg.shiftId} failed unexpectedly`, err);
      this.deps.reportError?.(err, `shift.${msg.kind}`);
      if (!shift.session && !shift.cleared)
        this.reject(msg.shiftId, 'internal', err instanceof Error ? err.message : String(err));
    } finally {
      await shift.teardown();
    }
  }

  /**
   * GWP-743: stops a session that is still running at the shift's end (bounded), then every process left with the
   * shift's marker (`killShiftProcesses`). Never throws.
   */
  private async stopShiftLeftovers(shift: ActiveShift, envDir: string | undefined): Promise<void> {
    const id = shift.msg.shiftId;
    if (shift.session && shift.streamEndedAt === undefined) {
      const w = await settleWithin(
        shift.session.stop('teardown'),
        this.deps.teardownStopMs ?? TEARDOWN_STOP_MS,
      );
      if (w.kind === 'rejected')
        this.log.warn(`shift ${id}: stopping its session failed: ${String(w.error)}`);
    }
    try {
      const r = await (this.deps.killShiftProcesses ?? killShiftProcesses)(id, envDir);
      if (r && r.found > 0) this.log.info(`shift ${id.slice(0, 8)}: stopped ${r.found} leftover process(es)`);
      if (r?.survivors.length)
        this.log.warn(
          `shift ${id.slice(0, 8)}: leftover process(es) still running: ${r.survivors.slice(0, 10).join(', ')}`,
        );
    } catch (err) {
      this.log.warn(`shift ${id}: could not stop its leftover processes: ${String(err)}`);
    }
  }

  /**
   * The end of every shift (done, crash, stop, timeout, or cleared by `clear-stopped-shift`): runs once, whoever calls it
   * first; a later call does nothing. The steps keep their order.
   */
  private async teardownShift(
    shift: ActiveShift,
    outside: boolean,
    settled: Promise<void>,
    settle: () => void,
  ): Promise<void> {
    if (shift.tornDown) return;
    shift.tornDown = true;
    const { msg } = shift;
    {
      if (outside) noteOutside(-1);
      // an unexpected error skipped the shift end: the card worktrees are still checked (REVIEW B2)
      if (shift.cardFence && !shift.cardFence.ended)
        await this.endCardFence(shift).catch((err) =>
          this.log.error(`shift ${msg.shiftId}: the card worktree check failed`, err),
        );
      // an unexpected error skipped the shift end: the repository of a read-only checkout is still put back (fail closed)
      if (shift.readOnlyCheckout && shift.repoAtStart && !shift.repoRestored) {
        shift.repoRestored = true;
        await this.restoreRepoAtEnd(shift).catch((err) =>
          this.log.error(`shift ${msg.shiftId}: the repository restore failed`, err),
        );
      }
      if (shift.readOnlyCheckout)
        await removeReadOnlyCheckout(shift.readOnlyCheckout.repoPath, shift.readOnlyCheckout.path);
      if (shift.prepTask) await removePrepTaskWorktree(shift.prepTask);
      // the session's env folder, for the leftover sweep below (the revoke removes it)
      const envFile = shift.credential?.file;
      const envDir = envFile ? dirname(envFile) : undefined;
      if (shift.credential) shift.credential.revoke();
      else if (shift.token) this.deps.ipc.revoke(shift.token);
      this.delegates.endCaller(msg.shiftId, 'the shift ended');
      if (shift.graceTimer) clearTimeout(shift.graceTimer);
      shift.forwards?.close();
      await this.deps.browser?.close(msg.shiftId).catch(() => undefined);
      shift.checkAbort?.abort();
      shift.stopAbort.abort();
      // GWP-743: nothing the shift started outlives it (a session still running after an unexpected error, and the
      // servers, watchers and detached children it left), before the worktree goes to the next shift
      await this.stopShiftLeftovers(shift, envDir);
      shift.releaseWorktree?.();
      shift.releaseCardBarrier?.();
      // GWP-158: the scratch clone is moved aside while the shift still holds its request (no next shift of the same
      // request can start and make its own clone meanwhile); it is removed below, off the critical path
      const detached = await this.detachClone(shift);
      this.active.delete(msg.shiftId);
      if (msg.devops) {
        try {
          this.deps.onDevopsShiftGone?.(msg.devops.requestId);
        } catch (err) {
          this.log.warn(`shift ${msg.shiftId}: closed-request teardown failed: ${String(err)}`);
        }
      }
      // D2: the process is dead; the writer count ends (after the shift left the active list, so nothing waits on it)
      await shift.releaseWriter?.().catch(() => undefined);
      // GWP-542: the session is gone; the package caches in the request's job dirs are moved aside now (while no other
      // shift of the request runs or waits to resume) and removed after the shift settled, off the critical path
      const caches = msg.devops ? this.detachJobCaches(msg) : [];
      if (outside) {
        try {
          await this.deps.maintenance?.endOutsideRun?.(msg.shiftId);
        } catch (err) {
          this.log.warn(`shift ${msg.shiftId}: tool folder states not checked: ${String(err)}`);
        }
      }
      // every outcome (done, crash, stop, timeout): the agent's per-shift temp content goes (backlog #81)
      shift.releaseTmp?.();
      if (shift.sandbox) {
        // the read-only copy of a form submission lasts this shift only (its folders are made writable to remove it)
        endFormSubmissionCopy(shift.sandbox.tmp);
        await cleanAgentTmp(shift.sandbox.tmp);
        // scratch retention: age and size limits (a no-op while another shift or chat of the agent runs)
        const sb = shift.sandbox;
        const r = await pruneScratch(sb.scratch, this.deps.config.scratch ?? DEFAULT_SCRATCH_POLICY, () =>
          agentTmpHeld(sb.tmp),
        );
        if (r.pruned.length) this.log.info(describePrune(shift.msg.agent.agentId, r));
      }
      if (detached) await this.removeDetachedClone(shift, detached);
      this.forget(msg.shiftId);
      if (this.settling.get(msg.shiftId) === settled) this.settling.delete(msg.shiftId);
      settle();
      if (caches.length) this.removeJobCaches(msg, caches);
      if (shift.outsideHandover && shift.devopsOutside)
        try {
          this.deps.onDevopsOutside?.(msg, shift.devopsOutside);
        } catch (err) {
          this.log.error(`shift ${msg.shiftId}: could not hold the outside-the-box request`, err);
        }
    }
  }

  /**
   * Resumes the shifts a previous runner process left running (SIGKILL, crash, restart). The server keeps the claim
   * while the workstation is back within the lease, so the shift is started again under the same id in the same
   * worktree. If the server released it meanwhile, it answers `hello` with `shift.stop{claim_lost}`.
   */
  resumePersisted(): void {
    let files: string[] = [];
    try {
      files = readdirSync(this.deps.paths.activeShifts).filter((f) => f.endsWith('.json'));
    } catch {
      return;
    }
    for (const f of files) {
      try {
        const rec = JSON.parse(readFileSync(join(this.deps.paths.activeShifts, f), 'utf8')) as PersistedShift;
        this.log.info(`resuming shift ${rec.msg.shiftId} after runner restart`);
        // quiet-approvals R1 (fail closed): a DevOps request shift resumes as it ran; one persisted without a mode
        // (before this version) resumes in the box, never outside it
        const devopsMode: DevopsMode | undefined =
          rec.devopsMode ??
          (rec.msg.kind === 'devops' && rec.msg.agent.isDevops && !isReadOnlyScan(rec.msg)
            ? 'box'
            : undefined);
        void this.handleStart(
          rec.msg,
          {
            startedSent: rec.startedSent,
            ...(rec.mainShas ? { mainShas: rec.mainShas } : {}),
            ...(rec.baseTips ? { baseTips: rec.baseTips } : {}),
            ...(rec.baseSha ? { baseSha: rec.baseSha } : {}),
            ...(rec.baseFromOrigin ? { baseFromOrigin: true } : {}),
            ...(rec.inShiftUpdate ? { inShiftUpdate: rec.inShiftUpdate } : {}),
            ...(rec.originHead !== undefined ? { originHead: rec.originHead } : {}),
            ...(rec.originStartTips ? { originStartTips: rec.originStartTips } : {}),
            ...(rec.originHeadWhy ? { originHeadWhy: rec.originHeadWhy } : {}),
            ...(rec.originReadError ? { originReadError: rec.originReadError } : {}),
            ...(rec.dirtyAtStart ? { dirtyAtStart: rec.dirtyAtStart } : {}),
            ...(rec.repoAtStart ? { repoAtStart: rec.repoAtStart } : {}),
          },
          devopsMode ? { devopsMode } : {},
        );
      } catch (err) {
        this.log.warn(`ignoring unreadable persisted shift ${f}: ${String(err)}`);
        rmSync(join(this.deps.paths.activeShifts, f), { force: true });
      }
    }
  }

  private readonly scratchGitAlerts = new Map<string, string>();

  /** Another shift of `agentId` runs, or is persisted and about to be resumed (not counting `shiftId`). */
  private otherShiftOfAgent(agentId: string, shiftId: string): boolean {
    for (const a of this.active.values())
      if (a.msg.agent.agentId === agentId && a.msg.shiftId !== shiftId) return true;
    let files: string[] = [];
    try {
      files = readdirSync(this.deps.paths.activeShifts).filter((f) => f.endsWith('.json'));
    } catch {
      return false;
    }
    for (const f of files) {
      try {
        const rec = JSON.parse(readFileSync(join(this.deps.paths.activeShifts, f), 'utf8')) as PersistedShift;
        if (rec.msg.agent.agentId === agentId && rec.msg.shiftId !== shiftId) return true;
      } catch {
        // unreadable: resumePersisted discards it
      }
    }
    return false;
  }

  private cleanScratchGitAtStart(msg: ShiftStartMsg, sb: Pick<Sandbox, 'scratch' | 'tmp'>): void {
    const agentId = msg.agent.agentId;
    cleanScratchGit({
      agentId,
      shiftId: msg.shiftId,
      scratch: sb.scratch,
      // the shift start owns the decision here; ensureSandbox below gets keepScratchGit: true
      keepScratchGit: false,
      otherShiftOfAgent: () => this.otherShiftOfAgent(agentId, msg.shiftId),
      // the starting shift holds the agent TMPDIR only after ensureSandbox: a hold here is a chat, delegate or shift
      held: () => agentTmpHeld(sb.tmp),
      log: this.log,
      onGone: (agent, path) => {
        this.scratchGitAlerts.delete(`${agent}\0${path}`);
        try {
          this.deps.onScratchGitGone?.(agent, path);
        } catch (err) {
          this.log.warn(`could not clear the scratch .git step: ${String(err)}`);
        }
      },
      onRealContent: (agent, path, entries: ScratchGitEntry[]) => {
        const list = entries.map((e) => `${e.path} (${e.size} bytes)`).join(', ');
        const key = `${agent}\0${path}`;
        if (this.scratchGitAlerts.get(key) === list) return;
        this.scratchGitAlerts.set(key, list);
        this.log.warn(
          `scratch .git of agent ${agent} holds real content and was left alone: ${path}: ${list}`,
        );
        try {
          this.deps.onScratchGitContent?.(
            agent,
            path,
            `Agent ${agent}: ${path} holds real content (${list}); left alone, it may stop the agent's shifts. Move or delete it.`,
          );
        } catch (err) {
          this.log.warn(`could not raise the scratch .git alert: ${String(err)}`);
        }
      },
    });
  }

  /** GWP-158: agent ids of every shift in progress (preparing included): the devops/ sweep leaves them alone. */
  activeAgentIds(): Set<string> {
    return new Set([...this.active.values()].map((s) => s.msg.agent.agentId));
  }

  /** GWP-158: after the resolution was read, moves the shift's scratch clone aside (the request folder stays). */
  private async detachClone(shift: ActiveShift): Promise<string | null> {
    if (!shift.scratchCloneDir) return null;
    try {
      await shift.conflictRead?.catch(() => undefined);
      return detachScratchClone(dirname(shift.scratchCloneDir), shift.msg.shiftId.slice(0, 8));
    } catch (err) {
      this.log.warn(
        `devops clean-up: shift ${shift.msg.shiftId.slice(0, 8)} request ${shift.msg.devops?.requestId ?? '?'}: could not remove ${shift.scratchCloneDir}: ${String(err)}`,
      );
      return null;
    }
  }

  /** GWP-158: removes a detached scratch clone and logs it; a failure is a warning (the sweep removes it later). */
  private async removeDetachedClone(shift: ActiveShift, path: string): Promise<void> {
    const id8 = shift.msg.shiftId.slice(0, 8);
    const req = shift.msg.devops?.requestId ?? '?';
    try {
      const r = await removeEntry(path);
      if (r.error)
        this.log.warn(`devops clean-up: shift ${id8} request ${req}: could not remove ${path}: ${r.error}`);
      else
        this.log.info(
          `devops clean-up: shift ${id8} agent ${shift.msg.agent.agentId} request ${req}: removed the scratch clone (${formatBytes(r.bytes)})`,
        );
    } catch (err) {
      this.log.warn(`devops clean-up: shift ${id8} request ${req}: could not remove ${path}: ${String(err)}`);
    }
  }

  private readonly cacheCleanups = new Set<Promise<void>>();

  /** GWP-542: resolves when every job-home cache removal started at a shift end has finished. Never throws. */
  async cacheCleanupsIdle(): Promise<void> {
    while (this.cacheCleanups.size) await Promise.all([...this.cacheCleanups]);
  }

  /**
   * GWP-542: moves the package caches of the shift's request (both box levels) aside, unless another shift of the same
   * request runs, is held or waits to resume (or a persisted shift cannot be read: then the caches stay for the sweep).
   * Sync, so nothing can start the request in between. Never throws.
   */
  private detachJobCaches(msg: ShiftStartMsg): DetachedCache[] {
    const requestId = msg.devops?.requestId;
    if (!requestId) return [];
    const id8 = msg.shiftId.slice(0, 8);
    try {
      const persisted = this.persistedState(msg.shiftId);
      if (
        !persisted.complete ||
        persisted.requestIds.has(requestId) ||
        this.activeRequestIds().has(requestId)
      )
        return [];
      const agentId = msg.agent.agentId;
      const r = detachRequestCaches(this.deps.paths.agentDir(agentId), agentId, requestId, id8);
      for (const s of newSkips(r.skipped))
        this.log.warn(`job-home caches: agent ${agentId} request ${requestId}: skipped ${s}`);
      for (const w of r.warnings)
        this.log.warn(
          `job-home caches: agent ${agentId} request ${requestId}: could not remove ${w}; the next sweep tries again`,
        );
      return r.detached;
    } catch (err) {
      this.log.warn(`job-home caches: shift ${id8} request ${requestId}: ${String(err)}`);
      return [];
    }
  }

  /** GWP-542: removes the detached caches in the background and logs what was freed; a failure is a warning. */
  private removeJobCaches(msg: ShiftStartMsg, list: DetachedCache[]): void {
    const p = removeDetached(list)
      .then((r) => {
        for (const line of describeCacheRemovals('job-home caches', r.removed)) this.log.info(line);
        for (const w of r.warnings)
          this.log.warn(
            `job-home caches: agent ${msg.agent.agentId} request ${msg.devops?.requestId ?? '?'}: could not remove ${w}; the next sweep tries again`,
          );
      })
      .catch((err) => this.log.warn(`job-home caches: shift ${msg.shiftId.slice(0, 8)}: ${String(err)}`))
      .finally(() => this.cacheCleanups.delete(p));
    this.cacheCleanups.add(p);
  }

  /**
   * The persisted (to be resumed) shifts: their agents and DevOps requests. `complete` is false when a file could not be
   * read (then nobody can tell what it holds). `exceptShiftId` leaves one shift's own file out.
   */
  persistedState(exceptShiftId?: string): {
    agentIds: Set<string>;
    requestIds: Set<string>;
    complete: boolean;
  } {
    const out = { agentIds: new Set<string>(), requestIds: new Set<string>(), complete: true };
    let files: string[] = [];
    try {
      files = readdirSync(this.deps.paths.activeShifts).filter((f) => f.endsWith('.json'));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') out.complete = false;
      return out;
    }
    for (const f of files) {
      if (exceptShiftId && f === `${exceptShiftId}.json`) continue;
      try {
        const rec = JSON.parse(readFileSync(join(this.deps.paths.activeShifts, f), 'utf8')) as PersistedShift;
        out.agentIds.add(rec.msg.agent.agentId);
        if (rec.msg.devops?.requestId) out.requestIds.add(rec.msg.devops.requestId);
      } catch {
        /* unreadable: resumePersisted discards it */
        out.complete = false;
      }
    }
    return out;
  }

  /**
   * The worktrees of the persisted (to be resumed) shifts: no removal may take them while the shift waits to resume.
   * `complete` is false when a file could not be read (then a caller must treat every worktree as possibly held).
   */
  resumingWorktreePaths(): { paths: string[]; complete: boolean } {
    const out = { paths: [] as string[], complete: true };
    let files: string[] = [];
    try {
      files = readdirSync(this.deps.paths.activeShifts).filter((f) => f.endsWith('.json'));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') out.complete = false;
      return out;
    }
    for (const f of files) {
      try {
        const rec = JSON.parse(readFileSync(join(this.deps.paths.activeShifts, f), 'utf8')) as PersistedShift;
        if (rec.msg.worktree?.path) out.paths.push(rec.msg.worktree.path);
        if (rec.msg.worktree?.mode === 'readonly') {
          const ro = readOnlyCheckoutPath(this.deps.paths, rec.msg);
          if (ro) out.paths.push(ro);
        }
        if (rec.msg.worktree)
          out.paths.push(
            this.deps.paths.worktreePath(
              rec.msg.brief.project.key,
              rec.msg.brief.card.ref,
              rec.msg.brief.project.id,
            ),
          );
      } catch {
        out.complete = false;
      }
    }
    return out;
  }

  /** Agent ids of the persisted (to be resumed) shifts: their TMPDIR must survive the startup sweep. */
  persistedAgentIds(): string[] {
    const out: string[] = [];
    let files: string[] = [];
    try {
      files = readdirSync(this.deps.paths.activeShifts).filter((f) => f.endsWith('.json'));
    } catch {
      return out;
    }
    for (const f of files) {
      try {
        const rec = JSON.parse(readFileSync(join(this.deps.paths.activeShifts, f), 'utf8')) as PersistedShift;
        out.push(rec.msg.agent.agentId);
      } catch {
        /* unreadable: resumePersisted discards it */
      }
    }
    return out;
  }

  private persist(s: ActiveShift): void {
    // GWP-34: a re-check is never resumed after a restart (it would run as a normal box session)
    if (s.recheckOnly) return;
    try {
      mkdirSync(this.deps.paths.activeShifts, { recursive: true });
      const file = join(this.deps.paths.activeShifts, `${s.msg.shiftId}.json`);
      const rec: PersistedShift = {
        msg: s.msg,
        startedSent: !!s.startedSent,
        ...(s.devopsMode ? { devopsMode: s.devopsMode } : {}),
        ...(s.mainShas.length ? { mainShas: s.mainShas } : {}),
        ...(s.baseTips.length ? { baseTips: s.baseTips } : {}),
        ...(s.baseSha ? { baseSha: s.baseSha } : {}),
        ...(s.baseFromOrigin ? { baseFromOrigin: true } : {}),
        ...(s.inShiftUpdate ? { inShiftUpdate: s.inShiftUpdate } : {}),
        ...(s.originHead !== undefined ? { originHead: s.originHead } : {}),
        ...(s.originStartTips ? { originStartTips: s.originStartTips } : {}),
        ...(s.originHeadWhy ? { originHeadWhy: s.originHeadWhy } : {}),
        ...(s.originReadError ? { originReadError: s.originReadError } : {}),
        ...(s.dirtyAtStart ? { dirtyAtStart: s.dirtyAtStart } : {}),
        ...(s.repoAtStart ? { repoAtStart: storeSnapshot(s.repoAtStart) } : {}),
      };
      writeFileSync(`${file}.tmp`, JSON.stringify(rec), { mode: 0o600 });
      renameSync(`${file}.tmp`, file);
    } catch (err) {
      this.log.warn(`could not persist shift ${s.msg.shiftId}: ${String(err)}`);
    }
  }

  private forget(shiftId: string): void {
    rmSync(join(this.deps.paths.activeShifts, `${shiftId}.json`), { force: true });
  }

  async handleStop(shiftId: string, reason: StopReason): Promise<void> {
    const s = this.active.get(shiftId);
    if (!s) return;
    // The server releases the claim as soon as it accepted the report, and that used to kill the process 1.5 s later,
    // before Claude wrote its result line: 577 such shifts recorded estimated usage and were labelled "stopped". Give a
    // session whose report was accepted a short grace to finish by itself (its usage is then the real one).
    // A terminal report whose verdict is still in flight (the stop can arrive in the same socket read as the verdict)
    // is waited for first; both waits share one deadline.
    const grace = this.deps.claimLostGraceMs ?? 5_000;
    const deadline = Date.now() + grace;
    if (reason === 'claim_lost' && s.reportState === 'pending' && s.terminalVerdict) {
      let t: NodeJS.Timeout | undefined;
      await Promise.race([
        s.terminalVerdict,
        new Promise<void>((resolve) => {
          t = setTimeout(resolve, grace);
          t.unref?.();
        }),
      ]);
      if (t) clearTimeout(t);
    }
    const afterAccepted = reason === 'claim_lost' && s.reportAccepted === true;
    if (afterAccepted && s.streamEnded) {
      let timer: NodeJS.Timeout | undefined;
      const done = await Promise.race([
        s.streamEnded.then(() => true),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), Math.max(0, deadline - Date.now()));
          timer.unref?.();
        }),
      ]);
      if (timer) clearTimeout(timer);
      if (done) return;
    }
    if (!afterAccepted) s.stopReason ??= reason;
    s.prepAbort?.abort();
    s.stopAbort.abort();
    if (reason === 'claim_lost') {
      s.claimLost = true;
      s.reportState = 'accepted'; // no further reports for a shift the server no longer holds
      this.deps.outbox.discard((e) => e.type === 'shift.report' && e.frame.shiftId === shiftId);
      for (const [id, cb] of s.pendingReports) {
        s.pendingReports.delete(id);
        cb({ accepted: false, error: 'claim lost: the server no longer holds this shift' });
      }
    }
    await s.session?.stop(`stop:${reason}`);
  }

  /** "Stop the running command": kills the commands the agent runs and lets the shift go on. Returns how many processes. */
  async killTools(shiftId: string): Promise<number> {
    const s = this.active.get(shiftId);
    if (!s?.session?.killTools) return 0;
    const n = await s.session.killTools();
    this.addProgress(
      s,
      'status',
      n > 0 ? `the running command was stopped (${n} process(es))` : 'no running command to stop',
    );
    this.flushProgress(s);
    return n;
  }

  private async idleCheck(s: ActiveShift, limits: IdleLimits, now: () => number): Promise<void> {
    if (s.idleBusy || !s.session || s.stopReason || s.reportState !== 'none') return;
    s.idleBusy = true;
    try {
      const t = now();
      const last = Math.max(s.lastActivity, s.session.lastActivityAt?.() ?? 0);
      if (s.idleNoteAt !== undefined && last > s.idleNoteAt) s.idleNoteAt = undefined; // it woke up
      const minutes = (ms: number) => Math.max(1, Math.round(ms / 60_000));
      if (s.idleNoteAt !== undefined) {
        if (t - s.idleNoteAt < limits.graceMs) return;
        s.stopReason ??= 'idle';
        this.addProgress(s, 'status', `still no activity after ${minutes(t - last)} min; stopping the shift`);
        this.flushProgress(s);
        this.log.warn(`shift ${s.msg.shiftId} stopped: no activity for ${minutes(t - last)} min`);
        await s.session.stop('idle');
        return;
      }
      if (t - last < (s.turnDone ? limits.doneMs : limits.turnMs)) return;
      const n = (await s.session.killTools?.()) ?? 0;
      s.idleNoteAt = now();
      this.addProgress(
        s,
        'status',
        `no activity for ${minutes(t - last)} min; ${n > 0 ? 'stopped the running command' : 'no running command found'}`,
      );
      this.flushProgress(s);
    } finally {
      s.idleBusy = false;
    }
  }

  async stopAll(reason: StopReason = 'manager'): Promise<void> {
    await Promise.all([...this.active.keys()].map((id) => this.handleStop(id, reason)));
  }

  onReportResult(msg: ReportResultMsg): void {
    for (const s of this.active.values()) {
      const cb = s.pendingReports.get(msg.reportId);
      if (cb) {
        s.pendingReports.delete(msg.reportId);
        cb({
          accepted: msg.accepted,
          ...(msg.error ? { error: msg.error } : {}),
          ...(msg.message ? { message: msg.message } : {}),
          ...(msg.matches ? { matches: msg.matches } : {}),
          ...(msg.continueShift ? { continueShift: true } : {}),
        });
        return;
      }
    }
  }

  // ------------------------------------------------------------------ internals

  /** The git credentials of a shift: its post-as plan's (app repositories), else this workstation's. */
  private shiftAuth(msg: { postAs?: PostAsPlan | null | undefined }): GitAuth | undefined {
    return this.deps.shiftCredentials?.(msg.postAs).auth ?? this.deps.gitAuth;
  }

  /** Refuses a shift before it starts (the runner's post-as gate): nothing is prepared, the reason goes to the server. */
  refuseStart(
    shiftId: string,
    detail: string,
    opts: {
      refusedLocally?: boolean;
      /** A20: what is missing (the DevOps grant, the box setup) and the command that fixes it. */
      devopsBlocked?: { cause: string; orgId: string; agentId: string; missing: string; command?: string };
      /** The server parks on `devops_blocked`: send that reason (an older server would not parse it). */
      parkReason?: boolean;
      /** GWP-32: the request was cancelled; the shift ends as cancelled. */
      cancelled?: boolean;
      requestId?: string;
    } = {},
  ): void {
    if (opts.refusedLocally) {
      this.log.warn(`shift ${shiftId} refused on this workstation: ${detail}`);
      this.deps.transport.send('shift.rejected', {
        shiftId,
        reason: 'internal',
        detail,
        refusedLocally: true,
        ...(opts.cancelled ? { cancelled: true } : {}),
        ...(opts.requestId ? { requestId: opts.requestId } : {}),
      });
      return;
    }
    this.reject(
      shiftId,
      opts.devopsBlocked && opts.parkReason ? 'devops_blocked' : 'internal',
      detail,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      opts.devopsBlocked,
    );
  }

  private reject(
    shiftId: string,
    reason:
      | 'busy'
      | 'runtime_unavailable'
      | 'repo_missing'
      | 'worktree_failed'
      | 'rebase_conflict'
      | 'environment_not_ready'
      | 'auth_expired'
      | 'usage_limited'
      | 'devops_blocked'
      | 'internal',
    detail?: string,
    conflictedFiles?: string[],
    environment?: { problem: string; detail?: string },
    branchProblem?: { base: string; defaultBranch?: string; branches: string[] },
    limitedUntil?: string,
    accountKey?: string,
    capacity?: ShiftCapacity,
    rebaseError?: RebaseErrorInfo,
    guardViolations?: GuardViolation[],
    devopsBlocked?: { cause: string; orgId: string; agentId: string; missing: string; command?: string },
    atLimit?: ShiftRejectLimit,
  ): void {
    // Every rejection leaves a line here and a reason on the wire: "the runner refused" without either cost a day of
    // searching (backlog #79).
    const why = detail || reason.replaceAll('_', ' ');
    this.log.warn(`shift ${shiftId} rejected (${reason}): ${why}`);
    // GWP-34: a held re-check that cannot start says nothing to the server: the held shift and its request stay as they are
    if (this.active.get(shiftId)?.recheckOnly) return;
    this.deps.transport.send('shift.rejected', {
      shiftId,
      reason,
      detail: why,
      ...(conflictedFiles ? { conflictedFiles } : {}),
      ...(environment ? { environment } : {}),
      ...(branchProblem ? { branchProblem } : {}),
      ...(limitedUntil ? { limitedUntil } : {}),
      ...(accountKey ? { accountKey } : {}),
      ...(capacity ? { capacity } : {}),
      ...(rebaseError ? { rebaseError } : {}),
      ...(guardViolations?.length ? { guardViolations: guardViolations.slice(0, 50) } : {}),
      ...(devopsBlocked ? { devopsBlocked } : {}),
      ...(atLimit ? { atLimit } : {}),
    });
  }

  /**
   * Which of the project's declared local test services this shift's sandbox may reach (sandbox/test-services.ts). Empty,
   * without asking the adapter anything, when the server sent none or the shift is not a builder, reviewer or tester card shift.
   */
  private async decideTestServices(
    msg: ShiftStartMsg,
    adapter: RuntimeAdapter | undefined,
    testEnv: ShiftStartMsg['brief']['environment'],
  ): Promise<TestServiceDecision[]> {
    if (!msg.testServices?.length) return [];
    const caps = adapter ? await adapter.capabilities().catch(() => undefined) : undefined;
    const runnerPorts = this.runnerPorts();
    const envForwardPorts =
      testEnv?.mode === 'local' && testEnv.envId && this.deps.runs
        ? this.deps.runs.testPorts(testEnv.envId)
        : new Set<number>();
    return decideTestServices({
      services: msg.testServices,
      kind: msg.kind,
      roleKey: msg.agent.roleKey,
      isDevops: !!msg.agent.isDevops,
      runtime: msg.agent.runtime,
      egressProxy: adapter?.usesEgressProxy?.() === true,
      hasShell: msg.agent.permissions.allowedTools.includes('shell'),
      platform: process.platform,
      sandbox: caps?.sandbox,
      claudeVersion: caps?.version,
      runnerPorts,
      envForwardPorts,
    });
  }

  /** Ports the runner itself owns (its local HTTP port and every port of a run environment): never opened to a sandbox. */
  runnerPorts(): Set<number> {
    let ipcPort: number | undefined;
    try {
      ipcPort = Number(new URL(this.deps.ipc.url).port) || undefined;
    } catch {
      ipcPort = undefined;
    }
    const runnerPorts = new Set<number>(this.deps.runs?.ownedPorts() ?? []);
    if (ipcPort) runnerPorts.add(ipcPort);
    const wp = this.deps.windowPort?.();
    if (wp) runnerPorts.add(wp);
    return runnerPorts;
  }

  /** Remember what was decided for the project (replaced at every shift start, so a removed entry disappears). */
  private recordTestServices(msg: ShiftStartMsg, decisions: TestServiceDecision[]): void {
    // Only a shift whose role the server tells (builder, reviewer, tester): any other role says nothing about the list.
    if (msg.kind !== 'card' || msg.agent.isDevops || !TEST_SERVICE_ROLES.has(msg.agent.roleKey)) return;
    const key = msg.brief.project.key;
    if (decisions.length === 0) {
      if (!this.testServicesSeen.delete(key)) return;
    } else this.testServicesSeen.set(key, { at: new Date().toISOString(), decisions });
    this.deps.onTestServices?.();
  }

  /** The latest declaration per project, for the status file and the doctor. */
  testServices(): Record<string, TestServicesSeen> {
    return Object.fromEntries(this.testServicesSeen);
  }

  private async run(s: ActiveShift): Promise<void> {
    const { msg } = s;
    const { paths } = this.deps;
    // quiet-approvals [B4]: the tidy-up is a fixed routine: no AI session, the server's text is not used
    if (s.devopsMode === 'hygiene') {
      await this.runHygieneShift(s);
      return;
    }
    const adapter = this.deps.adapters.get(msg.agent.runtime);
    // The Claude account this shift runs on (absent: main). It was chosen by the server for this shift; a shift that is
    // already running finishes on it, and a resumed one (after a runner restart) stays on it.
    const accountKey = msg.account?.key ?? 'main';
    // A model behind Bedrock, Vertex or a gateway needs no Claude login: the account's login and limits do not gate it.
    const backendModel = splitBackendModel(msg.agent.model) !== null;
    const gate = backendModel ? undefined : adapter?.accountGate?.(accountKey);
    if (gate && gate.state !== 'ok') {
      // Checked before the runtime as a whole: the server learns WHICH account is out. All of these put the card back
      // without penalty. A shift resumed after a restart is not turned away for a limit that appeared meanwhile.
      if (gate.state === 'missing') {
        this.reject(
          msg.shiftId,
          'runtime_unavailable',
          `account_missing:${accountKey}`,
          undefined,
          undefined,
          undefined,
          undefined,
          accountKey,
        );
        return;
      }
      if (!s.resumed) {
        await this.deps.beforeAuthReject?.().catch(() => undefined);
        if (gate.state === 'limited') {
          this.log.warn(
            `shift ${msg.shiftId}: account ${accountKey} is over its usage limit; the shift is put back`,
          );
          this.reject(
            msg.shiftId,
            'usage_limited',
            gate.label,
            undefined,
            undefined,
            undefined,
            gate.limitedUntil,
            accountKey,
          );
        } else {
          this.log.warn(
            `shift ${msg.shiftId}: the login of account ${accountKey} does not work; the shift is put back`,
          );
          this.reject(
            msg.shiftId,
            'auth_expired',
            gate.login === 'none'
              ? `The Claude account ${accountKey} is not signed in on this computer.`
              : `The Claude login of account ${accountKey} on this computer has expired.`,
            undefined,
            undefined,
            undefined,
            undefined,
            accountKey,
          );
        }
        return;
      }
    }
    const caps = adapter ? await adapter.capabilities() : undefined;
    if (!adapter || !caps?.available) {
      this.reject(msg.shiftId, 'runtime_unavailable', `runtime ${msg.agent.runtime} is not available`);
      return;
    }
    // A consult shift runs only where the read-only session policy is enforced (fail closed for other runtimes).
    if (msg.kind === 'consult' && !CONSULT_READ_ONLY_RUNTIMES.has(msg.agent.runtime)) {
      this.reject(
        msg.shiftId,
        'internal',
        `runtime ${msg.agent.runtime} has no enforced read-only profile for a consultation`,
      );
      return;
    }
    // A full disk killed a shift in P5-27 (#81) and the card came back every 39 s: refuse up front with a reason the
    // server backs off on. The DevOps engineer is exempt, it is the one who frees the space.
    if (msg.kind !== 'devops') {
      const problem = diskProblem(paths.root, {
        ...(this.deps.diskFree ? { free: this.deps.diskFree } : {}),
        ...(this.deps.diskTmpDir ? { tmpDir: this.deps.diskTmpDir } : {}),
        ...(this.deps.diskLimits?.minTmp !== undefined ? { minTmp: this.deps.diskLimits.minTmp } : {}),
        ...(this.deps.diskLimits?.minData !== undefined ? { minData: this.deps.diskLimits.minData } : {}),
      });
      if (problem) {
        this.log.warn(`shift ${msg.shiftId} not started: ${problem}`);
        this.reject(msg.shiftId, 'worktree_failed', problem);
        return;
      }
    }
    // A login that expired since the last shift: put the card back without penalty now, instead of crashing the first
    // shift on it (the check reads the expiry and only calls Claude when the token is about to expire).
    if (
      !s.resumed &&
      !backendModel &&
      adapter.checkLogin &&
      (await adapter.checkLogin(accountKey).catch(() => 'unknown')) === 'expired'
    ) {
      this.log.warn(
        `shift ${msg.shiftId}: the ${msg.agent.runtime} login has expired; the shift is put back`,
      );
      await this.deps.beforeAuthReject?.().catch(() => undefined);
      this.reject(
        msg.shiftId,
        'auth_expired',
        'The Claude login on this computer has expired.',
        undefined,
        undefined,
        undefined,
        undefined,
        accountKey,
      );
      return;
    }

    // Every commit of this shift (the agent's, the runner's leftovers commit, merges) carries one identity: the project's
    // "Commit as", else the clone's git config, else the workstation's (backlog #65). With none set a shift that works in
    // a repository is refused, there is no fallback to an agent or product name.
    const identityRepo = msg.worktree ? await this.deps.findRepo(msg.worktree.remoteUrlNormalized) : null;
    // Read-only work never commits: a read-only checkout (planning, design before a dependency lands) and the reviewing
    // roles are not refused for a missing identity (a rebase they need still fails on its own, naming the identity).
    const commits = msg.worktree?.mode !== 'readonly' && !READ_ONLY_ROLES.has(msg.agent.roleKey);
    // With an app selected for this repository the shift runs as the app or not at all (fail closed).
    let identity: Awaited<ReturnType<typeof resolveCommitIdentity>>;
    try {
      identity = await resolveCommitIdentity(
        identityRepo?.localPath ?? paths.root,
        msg.commitAs,
        boundPostAsFor(msg.postAs, msg.worktree?.remoteUrlNormalized, this.deps.appProbe),
      );
    } catch (err) {
      if (!(err instanceof AppIdentityError)) throw err;
      if (commits) {
        this.reject(msg.shiftId, 'internal', appIdentityWire(err));
        return;
      }
      identity = null;
    }
    if (identityRepo && !identity && commits) {
      this.reject(msg.shiftId, 'internal', NO_IDENTITY_WIRE);
      return;
    }
    // A DevOps request about a card whose repository posts as an app (a conflict resolution): every commit of the
    // engineer is the app's, or the request does not run. Other DevOps requests keep today's identity.
    if (msg.kind === 'devops' && msg.agent.isDevops) {
      // the card worktree snapshot (the fence) is taken after the accept, before the agent: prepareDevopsShift
      const target = await this.conflictTargetOf(msg);
      if (target) s.conflictFf = { target, before: await conflictRefSnapshot(target.repoPath) };
      const appIdentity = await devopsRequestIdentity(
        msg.postAs,
        msg.devops?.card?.remoteUrlNormalized,
        paths.root,
        this.deps.appProbe,
      );
      if (typeof appIdentity === 'string') {
        this.reject(msg.shiftId, 'internal', appIdentity);
        return;
      }
      if (appIdentity) identity = appIdentity;
    }
    s.identity = identity;
    const acct = accountKey === 'main' ? undefined : accountKey;
    // a leftover scrub stub `.git` in scratch would stop every Bash call of the shift: removed before the box is built
    // (and before ensureSandbox, which would otherwise move it aside without asking whether another shift uses it)
    this.cleanScratchGitAtStart(msg, sandboxFor(paths, msg.agent.agentId, acct));
    const sandbox = await ensureSandbox(paths, msg.agent.agentId, msg.agent.name, identity, acct, {
      log: this.log,
      keepScratchGit: true,
    });
    s.sandbox = sandbox;
    // The DevOps engineer's directory carries a marker, so an unpair can clear it (see unpaired.ts).
    if (msg.agent.isDevops)
      try {
        writeFileSync(join(sandbox.root, DEVOPS_MARKER), '');
      } catch {
        // advisory
      }
    s.releaseTmp = holdAgentTmp(sandbox);
    let cwd = sandbox.scratch;
    // quiet-approvals [B2] (fail closed): only a runtime that builds the box runs a shift inside it
    // GWP-563: a read-only scan the runtime runs in the inner box needs the box too
    const boxGap =
      s.devopsMode === 'box' || this.scanInBox(msg)
        ? adapter.boxMissing
          ? adapter.boxMissing({
              model: msg.agent.model,
              ...(msg.orgId ? { orgId: msg.orgId } : {}),
              ...(typeof msg.account === 'string' ? { account: msg.account } : {}),
            })
          : 'no safety box'
        : null;
    if (boxGap) {
      this.reject(msg.shiftId, 'internal', `the DevOps safety box cannot start: ${boxGap}`);
      return;
    }
    // the conflict's scratch clone, checked for room before the accept and made after it
    let plannedClone: { dir: string; requestDir: string } | null = null;
    // quiet-approvals [B2]: a DevOps shift in a box (inner, or outer after a yes) works in its own request folder
    if ((s.devopsMode === 'box' || s.devopsMode === 'outside' || this.scanInBox(msg)) && msg.devops) {
      if (!/^[0-9a-f-]{36}$/i.test(msg.devops.requestId)) {
        this.reject(msg.shiftId, 'internal', 'a DevOps request without a valid request id');
        return;
      }
      cwd = devopsRequestDir(sandbox.root, msg.devops.requestId);
      mkdirSync(cwd, { recursive: true, mode: 0o700 });
      // S7: conflict work happens in a scratch clone the runner makes in the request's folder (hardened git)
      if (s.devopsMode === 'box' && s.conflictFf && !s.scratchClone) {
        const cloneDir = join(cwd, SCRATCH_CLONE_DIR);
        // GWP-158: an earlier clone goes first (off the main loop), so its space counts as free
        await rm(cloneDir, { recursive: true, force: true, maxRetries: 2 }).catch(() => undefined);
        // a clone is a full copy of the repository: refuse before making it when the disk has no room for it. Every
        // other DevOps shift stays exempt from the free-space check (it is the one who frees the disk)
        const repoBytes = await estimateScratchCloneBytes(
          s.conflictFf.target.repoPath,
          s.conflictFf.target.branch,
        );
        const room = scratchCloneSpaceProblem(cwd, repoBytes, {
          ...(this.deps.diskFree ? { free: this.deps.diskFree } : {}),
          ...(this.deps.diskLimits?.minData !== undefined ? { margin: this.deps.diskLimits.minData } : {}),
        });
        if (room) {
          this.log.warn(`shift ${msg.shiftId} not started: ${room}`);
          this.reject(msg.shiftId, 'worktree_failed', room);
          return;
        }
        // the clone itself is made after the accept (prepareDevopsShift): it can take a minute on a large repository,
        // and the server releases a shift that is not accepted within 30 s
        plannedClone = { dir: cloneDir, requestDir: cwd };
      }
    }

    if (msg.kind === 'release_prep') {
      const rp = msg.releasePrep;
      if (!rp) {
        this.reject(msg.shiftId, 'internal', 'a release prep shift without its task');
        return;
      }
      if (msg.agent.isDevops && !rp.releaseBranch?.trim()) {
        this.reject(
          msg.shiftId,
          'internal',
          'a release prep shift without its release branch: the DevOps guard cannot protect it, so the shift does not start',
        );
        return;
      }
      const repo = await this.deps.findRepo(rp.remoteUrlNormalized);
      if (!repo) {
        this.reject(msg.shiftId, 'repo_missing', `no local clone for ${rp.remoteUrlNormalized}`);
        return;
      }
      try {
        s.prepTask = await addPrepTaskWorktree(
          repo.localPath,
          rp,
          join(paths.worktrees, `release-prep-${rp.taskId.slice(0, 8)}`),
        );
      } catch (err) {
        this.reject(msg.shiftId, 'worktree_failed', err instanceof Error ? err.message : String(err));
        return;
      }
      cwd = s.prepTask.path;
      if (msg.agent.isDevops) s.prepBox = true;
    } else if (msg.worktree?.mode === 'readonly') {
      const repo = await this.deps.findRepo(msg.worktree.remoteUrlNormalized);
      if (!repo) {
        this.reject(msg.shiftId, 'repo_missing', `no local clone for ${msg.worktree.remoteUrlNormalized}`);
        return;
      }
      // a clone whose restore after a read-only shift could not be proven is not used until a retry verifies it
      const blocked = await this.quarantineBlock(repo.localPath);
      if (blocked) {
        this.reject(msg.shiftId, 'worktree_failed', blocked);
        return;
      }
      // GWP-725: one checkout per shift (a planning shift still ending must never take the design shift's checkout)
      const path = readOnlyCheckoutPath(paths, msg);
      if (!path) {
        this.reject(msg.shiftId, 'worktree_failed', 'the shift id cannot name a checkout folder');
        return;
      }
      // leftovers of crashed read-only shifts of this clone (old `<REF>-design` names included), never a busy one
      const removed = await removeLeftoverReadOnlyCheckouts({
        repoPath: repo.localPath,
        worktreesRoot: paths.worktrees,
        busy: () => {
          const r = this.resumingWorktreePaths();
          return r.complete ? [...this.worktreePaths(), ...r.paths] : null;
        },
      }).catch(() => [] as string[]);
      if (removed.length) this.log.info(`removed leftover read-only checkouts: ${removed.join(', ')}`);
      try {
        const co = await ensureReadOnlyCheckout({
          repoPath: repo.localPath,
          baseBranch: msg.worktree.baseBranch,
          path,
          roots: [paths.worktrees],
          auth: this.shiftAuth(msg),
        });
        s.readOnlyCheckout = { path: co.path, repoPath: repo.localPath, baseBranch: msg.worktree.baseBranch };
      } catch (err) {
        this.reject(msg.shiftId, 'worktree_failed', err instanceof Error ? err.message : String(err));
        return;
      }
      // a shift on a read-only checkout has no branch of its own: the shared repository (every branch, main included,
      // tags, config, hooks, info, the checkout's pointer) is pinned and snapshotted whatever the role
      if (!(await this.takeRepoSnapshot(s, s.readOnlyCheckout.path, repo.localPath, ''))) return;
    } else if (msg.worktree) {
      const repo = await this.deps.findRepo(msg.worktree.remoteUrlNormalized);
      if (!repo) {
        this.reject(msg.shiftId, 'repo_missing', `no local clone for ${msg.worktree.remoteUrlNormalized}`);
        return;
      }
      // GWP-358: a clone whose restore after a read-only shift could not be proven is not used until a retry verifies it
      const blocked = await this.quarantineBlock(repo.localPath);
      if (blocked) {
        this.reject(msg.shiftId, 'worktree_failed', blocked);
        return;
      }
      // An app pushes over https only: an ssh origin is refused now, before any commit is made as the bot.
      const sshRefusal =
        this.deps.shiftCredentials?.(msg.postAs).originRefusal(repo.remoteUrl ?? null) ?? null;
      if (sshRefusal) {
        this.reject(msg.shiftId, 'internal', sshRefusal);
        return;
      }
      // The previous committing shift of this card may still be ending (its sign-off and Rule D record run after its
      // report was accepted): wait for it before the worktree is prepared and the start sha is read.
      const barrierKey = `${msg.brief.project.id}:${msg.brief.card.ref}`;
      const waited = await this.cardBarrier.waitOthers(
        barrierKey,
        msg.shiftId,
        this.deps.cardBarrierWaitMs ?? SIGN_OFF_WAIT_MS,
      );
      if (waited === 'timeout') {
        const text = `the previous shift of ${msg.brief.card.ref} was still ending; started anyway`;
        this.log.warn(`shift ${msg.shiftId}: ${text}`);
        this.addProgress(s, 'status', text);
      }
      if (msg.agent.permissions.mayCommit)
        s.releaseCardBarrier = this.cardBarrier.hold(barrierKey, msg.shiftId);
      // Merge the latest main first: into the working branch before the card branch is cut from it (never for a resumed shift).
      // Build ahead: a stacked card never takes main or the working branch (it is moved only by its own update).
      const syncWanted =
        msg.prepare.syncMain && msg.worktree.mode === 'create' && !s.resumed && !msg.worktree.stack;
      let sync: SyncMainOutcome | undefined;
      if (syncWanted && msg.prepare.syncMain) {
        const renewOf = this.deps.shiftCredentials?.(msg.postAs).renew;
        const synced = await syncMainIntoWorking({
          repoPath: repo.localPath,
          ...(msg.prepare.syncMain.mainBranch ? { mainBranch: msg.prepare.syncMain.mainBranch } : {}),
          workingBranch: msg.prepare.syncMain.workingBranch,
          ref: msg.brief.card.ref,
          commitAs: msg.commitAs ?? null,
          postAs: boundPostAsFor(msg.postAs, msg.worktree.remoteUrlNormalized, this.deps.appProbe),
          integrationDir: paths.integration,
          signOff: signOffFor(msg.postAs, msg.worktree.remoteUrlNormalized),
          ...(this.shiftAuth(msg) ? { auth: this.shiftAuth(msg) } : {}),
          ...(renewOf ? { renew: renewOf } : {}),
        }).catch((err) => {
          // A selected app that cannot mint stops the shift: the merge is never made under another identity.
          if (err instanceof AppIdentityError) return err;
          this.log.warn(`merging the latest main failed for ${msg.brief.card.ref}: ${String(err)}`);
          return undefined;
        });
        if (synced instanceof AppIdentityError) {
          this.reject(msg.shiftId, 'internal', appIdentityWire(synced));
          return;
        }
        sync = synced;
      }
      // gate-fixes-4: what the pre-shift rebase used and did (the Rule B base sha, commits left out, the move)
      const preShift: NonNullable<RebaseOpts['report']> & { moved?: { from: string; to: string } } = {};
      try {
        s.worktree = await ensureWorktree({
          repoPath: repo.localPath,
          spec: msg.worktree,
          defaultPath: paths.worktreePath(msg.brief.project.key, msg.brief.card.ref, msg.brief.project.id),
          roots: [paths.worktrees],
          auth: this.shiftAuth(msg),
          ledger: this.ledger,
          // a worktree an earlier shift left mid-rebase (detached) or mid-merge is settled before it is reused; never under
          // a resumed shift or another shift working there
          ...(!s.resumed
            ? {
                settle: startSettleHook({
                  shiftId: msg.shiftId,
                  keepMerge: keepsMerge(msg),
                  onSettled: (r, note) => {
                    this.log.warn(
                      `${msg.brief.card.ref} shift ${msg.shiftId}: ${note.split('\n').join(' ')}`,
                    );
                    this.addProgress(s, 'status', note.split('\n')[0] ?? note);
                    s.startSettle = [
                      ...(s.startSettle ?? []),
                      { note, keptAt: r.keptAt, operation: r.operation },
                    ];
                  },
                }),
              }
            : {}),
          // Bring the local working branch up to date with the fetch just made (only the project's own working branch).
          ...(this.deps.syncAfterFetch && msg.worktree.baseBranch === msg.brief.project.workingBranch
            ? {
                onFetched: (base: string) =>
                  this.deps.syncAfterFetch?.({
                    repoId: msg.worktree?.repoId as string,
                    remoteUrlNormalized: msg.worktree?.remoteUrlNormalized as string,
                    workingBranch: base,
                  }) ?? Promise.resolve(),
              }
            : {}),
        });
        // a reused worktree: another branch's files a failed rebase or merge left, and any operation still in progress
        // (the architect's merge of the main branch stays), go before anything else works on it
        if (!s.resumed && !s.worktree.created) {
          const settled = await this.settleWorktree(s, 'shift_start');
          if (settled)
            s.startSettle = [
              ...(s.startSettle ?? []),
              { note: settled.note, keptAt: settled.result.keptAt, operation: settled.result.operation },
            ];
        }
        if (msg.prepare.rebase && !s.resumed && !msg.worktree.stack) {
          const from = (await git(s.worktree.path, ['rev-parse', 'HEAD'])).stdout.trim();
          s.rebased = ['rebased', 'merged'].includes(
            await rebaseOntoBase(
              s.worktree.path,
              msg.worktree.baseBranch,
              msg.commitAs ?? null,
              boundPostAsFor(msg.postAs, msg.worktree.remoteUrlNormalized, this.deps.appProbe),
              // the fetch before the rebase goes with the app's token when the project posts as one
              msg.postAs ? this.shiftAuth(msg) : undefined,
              {
                why: `before the ${msg.brief.shift.stage} shift`,
                report: preShift,
                signOff: this.signOffOn(s),
              },
            ),
          );
          if (s.rebased)
            preShift.moved = { from, to: (await git(s.worktree.path, ['rev-parse', 'HEAD'])).stdout.trim() };
        } else if (msg.prepare.updateBranch && !s.resumed && !msg.worktree.stack) {
          // Bring the card branch up to date with origin's working branch (a merge, outside the box): only when the
          // server asked, never while another shift works in the worktree or the previous one may still be ending.
          const path = s.worktree.path;
          const skip =
            waited === 'timeout'
              ? 'the previous shift of the card was still ending'
              : heldByShift(path)
                ? 'another shift works in this worktree'
                : repairHolds(path)
                  ? 'a repair is running in this worktree'
                  : null;
          if (skip) s.branchUpdate = { result: 'skipped', reason: skip };
          else {
            const r = await mergeWorkingIntoCard(path, {
              workingBranch: msg.prepare.updateBranch.workingBranch,
              commitAs: msg.commitAs ?? null,
              postAs: boundPostAsFor(msg.postAs, msg.worktree.remoteUrlNormalized, this.deps.appProbe),
              ...(msg.postAs && this.shiftAuth(msg) ? { auth: this.shiftAuth(msg) } : {}),
              signOff: this.signOffOn(s),
            });
            if (r.result === 'failed' && r.detail)
              this.log.warn(`${msg.brief.card.ref}: branch update before the shift: ${r.detail}`);
            s.branchUpdate = branchUpdateWire(r);
            if (r.result === 'merged' || r.result === 'up_to_date') {
              preShift.base = r.tip;
              preShift.originHead = r.originHead;
            }
            if (r.result === 'merged') {
              s.rebased = true;
              preShift.moved = { from: r.from, to: r.to };
            }
            if (r.result === 'conflict' || r.result === 'failed')
              this.log.warn(
                `${msg.brief.card.ref}: the card branch was not brought up to date with origin's ${msg.prepare.updateBranch.workingBranch}: ${r.result === 'conflict' ? `conflict in ${r.files.slice(0, 10).join(', ')}` : r.reason}`,
              );
          }
        }
        if (sync && s.worktree.created) await this.finishMainSync(s, sync);
        else await this.resumeMainMerge(s);
        const gameFilesFail = await this.bringInGameFiles(s);
        if (gameFilesFail) {
          this.reject(msg.shiftId, 'internal', `${GAME_FILES_REJECT_PREFIX}${gameFilesFail}`);
          return;
        }
      } catch (err) {
        if (err instanceof AppIdentityError) {
          this.reject(msg.shiftId, 'internal', appIdentityWire(err));
        } else if (err instanceof RebaseConflictError) {
          this.reject(msg.shiftId, 'rebase_conflict', err.message, err.conflictedFiles);
        } else if (err instanceof RebaseError) {
          // Not a conflict: the existing worktree_failed route (an older server parses it), with git's details.
          this.reject(
            msg.shiftId,
            'worktree_failed',
            err.message,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            err.info,
          );
        } else if (err instanceof BaseBranchMissingError) {
          // uat-runner-fixes-3 finding 5: no commit anywhere is not a wrong branch name: the server asks for a first commit
          const empty =
            err.branches.length === 0 &&
            !(
              await git(repo.localPath, ['for-each-ref', '--count=1', 'refs/heads', 'refs/remotes'])
            ).stdout.trim();
          this.reject(msg.shiftId, 'worktree_failed', err.message, undefined, undefined, {
            ...(empty ? { emptyRepository: true } : {}),
            base: err.base,
            ...(err.defaultBranch ? { defaultBranch: err.defaultBranch } : {}),
            branches: err.branches.slice(0, 200),
            ...(err.createFailed ? { createFailed: err.createFailed } : {}),
          });
        } else if (err instanceof WorktreeError) {
          this.reject(msg.shiftId, 'worktree_failed', err.message);
        } else {
          this.reject(msg.shiftId, 'worktree_failed', err instanceof Error ? err.message : String(err));
        }
        return;
      }
      cwd = s.worktree.path;
      // GWP-598 (D7): a long repair holds this worktree (not the clone); the start waits for it, within a limit
      if (repairHolds(cwd)) {
        this.addProgress(s, 'status', 'a repair is running in this worktree; waiting');
        if (!(await waitRepairDone(cwd, this.deps.repairStartWaitMs ?? REPAIR_START_WAIT_MS))) {
          this.reject(msg.shiftId, 'worktree_failed', 'a repair is still running in this worktree');
          return;
        }
      }
      s.releaseWorktree = holdWorktree(cwd, msg.shiftId);
      if (msg.agent.permissions.mayCommit)
        noteCommittingShift(msg.shiftId, s.worktree.branchName, false, Date.now(), repo.localPath);
      if (s.worktree.recoveredFrom) {
        const note = `the worktree was left on ${s.worktree.recoveredFrom} (a conflict attempt that did not finish); it was clean and had nothing of its own, so it was switched back to ${s.worktree.branchName}`;
        this.addProgress(s, 'status', note);
        this.log.warn(`${msg.brief.card.ref}: ${note}`);
      }
      if (preShift.dropped?.length) {
        const note = droppedNote(s.worktree.baseBranch, preShift.dropped);
        this.addProgress(s, 'status', note);
        this.log.warn(`${msg.brief.card.ref}: ${note}`);
      }
      if (preShift.moved && preShift.moved.from !== preShift.moved.to) {
        const base = preShift.base ? ` ${preShift.base.slice(0, 7)}` : '';
        this.addProgress(
          s,
          'status',
          s.branchUpdate?.result === 'merged'
            ? `the Guildwise app merged origin's ${s.worktree.baseBranch}${base} into the card branch: ${preShift.moved.from.slice(0, 7)} -> ${preShift.moved.to.slice(0, 7)}`
            : `the Guildwise app rebased the card branch onto origin's ${s.worktree.baseBranch}${base}: ${preShift.moved.from.slice(0, 7)} -> ${preShift.moved.to.slice(0, 7)}`,
        );
      }
      // GWP-358 gap 4: a read-only shift's repository is pinned from the clone the runner owns before anything is read
      // through the worktree's `.git`
      if (isReadOnlyWorktreeRole(msg.agent.permissions)) {
        if (!(await this.takeRepoSnapshot(s, cwd, repo.localPath, s.worktree.branchName))) return;
      }
      s.startSha = (await git(cwd, ['rev-parse', 'HEAD'])).stdout.trim();
      const approvedFrom = msg.prepare.approvalDiffFrom;
      if (approvedFrom && approvedFrom !== s.startSha)
        s.approvalDiff = await approvalDiff(cwd, approvedFrom, s.startSha);
      const verdictFrom = (msg.prepare.verdictDiffFrom ?? []).filter((from) => from !== s.startSha);
      if (verdictFrom.length > 0) {
        const startSha = s.startSha;
        s.verdictDiffs = await Promise.all(verdictFrom.map((from) => approvalDiff(cwd, from, startSha)));
      }
      s.startedAtMs = Date.now();
      // gate-fixes-4 S1: the base agents get, set before the base tips are recorded (a resumed shift keeps its own)
      if (!s.baseSha) {
        const sha = await this.startBaseSha(s, preShift);
        if (sha) s.baseSha = sha;
        else
          this.log.warn(
            `${msg.brief.card.ref}: origin's ${s.worktree.baseBranch} is not known here: no base commit for the agent`,
          );
      }
      this.noteUnknownOriginHead(s);
      this.log.info(
        `${msg.brief.card.ref} shift ${msg.shiftId}: head ${s.startSha.slice(0, 7)} at start, base ${s.baseSha?.slice(0, 7) ?? 'unknown'}`,
      );
      await this.recordBaseTips(s);
      // What was already dirty before the agent started. A resumed shift keeps the snapshot of its first start; one
      // persisted without a snapshot (an older runner) gets none, since by now the worktree holds the agent's own edits.
      if (!s.resumed) s.dirtyAtStart ??= await snapshotDirty(cwd);
      s.branchesAtStart = await snapshotBranches(cwd);
      const seen = await originBranchNames(repo.localPath);
      if (seen.length) s.originBranches = seen;
    }

    // Test environment (spec "Testing strategy"): a tester needs the deployed app and Docker. If not, the server
    // raises a DevOps request for the card and parks it (the shift is rejected, nothing started).
    const testEnv = msg.brief.environment;
    // Any card shift of a stage that needs the project's environment gets it (the tester's `test`, a project's own smoke test).
    const hasEnv = msg.kind === 'card' && !msg.agent.isDevops && !!testEnv;
    if (!s.resumed && !msg.brief.testWithoutEnvironment && (hasEnv || needsTestEnvironment(msg))) {
      if (testEnv?.mode === 'local' && testEnv.envId && this.deps.runs) {
        // The server started this environment for the card (D9): it must be up here, healthy, right now.
        const view = this.deps.runs.testEnvironment(testEnv.envId);
        if (!view || view.state !== 'healthy') {
          const detail = view
            ? `the test environment is ${view.state}`
            : 'this Guildwise app does not know the test environment (any more)';
          this.reject(msg.shiftId, 'environment_not_ready', detail, undefined, {
            problem: 'run_failed',
            detail,
          });
          return;
        }
      } else if (testEnv?.mode === 'remote' && testEnv.target) {
        // A deployed target: nothing is started, but it must answer (the sandbox allows exactly its host).
        const why = await (this.deps.probeTarget ?? probeTargetUrl)(testEnv.target.url);
        if (why) {
          this.reject(msg.shiftId, 'environment_not_ready', why, undefined, {
            problem: 'target_unreachable',
            detail: why,
          });
          return;
        }
      } else {
        const check = this.deps.envChecker ?? defaultEnvChecker();
        const problem = await check({ msg, worktree: s.worktree?.path ?? null, paths });
        if (problem) {
          this.reject(msg.shiftId, 'environment_not_ready', problem.detail, undefined, problem);
          return;
        }
      }
    }

    if (!s.resumed && !s.recheckOnly) {
      this.deps.transport.send('shift.accepted', { shiftId: msg.shiftId });
      if (msg.kind === 'devops') this.log.info(devopsAcceptLine(msg, Date.now() - s.startedAt.getTime()));
    }
    this.persist(s);

    // what the start settled in the reused worktree (a half-finished rebase or merge, another branch's files): on the card
    for (const st of s.startSettle ?? []) await this.submit(s, { kind: 'comment', note: st.note });

    // A DevOps shift's slow preparation (the conflict's scratch clone, the card worktree snapshot) runs after the
    // accept, before the agent. A resumed or re-check shift sends no accept but needs both all the same.
    if (msg.kind === 'devops' && msg.agent.isDevops && !(await this.prepareDevopsShift(s, plannedClone)))
      return;

    // The card worktree's submodules are filled before the agent starts (after the accept: the server releases a shift
    // that is not accepted within 30 s, and a submodule clone can take minutes). Fresh or reopened, never for a resumed
    // shift; only what is still uninitialised.
    if (msg.kind === 'card' && s.worktree && msg.worktree && !s.resumed) await this.fillWorktreeSubmodules(s);

    // A card worktree this shift just added is prepared before the agent starts: the project's dependencies in the
    // run-step sandbox (the submodule step above is carried into its result).
    if (
      msg.kind === 'card' &&
      s.worktree?.added &&
      !s.resumed &&
      !msg.agent.isDevops &&
      this.deps.config.prepareWorktrees !== false &&
      msg.worktree
    )
      await this.prepareNewWorktree(s, msg.brief.project.projectPath);
    else if (s.submodulesStep)
      s.worktreePrep = { ok: s.submodulesStep.status !== 'failed', steps: [s.submodulesStep] };

    // A tester's shift: the worktree's built outputs (dist folders the E2E specs run) match its current sources before the
    // agent starts; a failed build is a preparation problem, never a test result.
    if (
      isTesterShift(msg.kind, msg.agent.roleKey, !!msg.agent.isDevops) &&
      s.worktree &&
      !s.resumed &&
      this.deps.config.prepareWorktrees !== false &&
      this.deps.config.e2eBuild !== false &&
      !(await this.ensureE2eBuild(s))
    )
      return;

    // A suite card's tester: the runner runs the repository's unit suites whole in the background and reports them itself.
    if (msg.kind === 'card' && msg.agent.roleKey === 'tester' && !msg.agent.isDevops)
      this.startRegressionUnits(s);

    // The vaults this shift reads (read-only). Card, question, BA task and CEO shifts read every vault the server named
    // (`vaults`; an older server sends only `vault`); a DevOps shift reads none.
    const shiftVaults = shiftVaultsOf(msg);
    const vaultCtxs = await readVaultContexts(paths.vaults, shiftVaults);
    // Every vault opens as a read-only folder (secret files blocked, like a reference repository).
    const vaultReadFolder: ReadableFolder[] = vaultCtxs.map((c) => ({
      name: c.kind === 'org' ? 'organization' : 'project',
      path: c.addDir,
      kind: 'vault',
    }));
    // A card shift reads the organization vault only outside the other projects' folders.
    const scopedVaults = cardScopedVaults(msg.kind, vaultCtxs);
    s.brief = withVaultContexts(msg.brief, vaultCtxs);
    // The guard tests this repository has (GWP-323): the builder's and tester's prompt lists them
    s.brief = withGuardNames(s.brief, s.worktree?.path);
    // A "run this branch" request: the runner finds BUILD.md and the commits itself (the server never reads repositories).
    if (msg.kind === 'devops' && msg.devops?.run && this.deps.runs) {
      const run = msg.devops.run;
      run.buildDocs = await this.deps.runs.buildDocs(run.envId).catch(() => []);
      const outside = await this.deps.runs.buildGuides(run.envId).catch(() => ({ guides: [], pathMap: [] }));
      run.buildGuides = outside.guides;
      run.pathMap = outside.pathMap;
      const commits = this.deps.runs.sourcesOf(run.envId);
      run.sources = run.sources.map((r) => ({
        ...r,
        commit: commits.find((c) => c.repoId === r.repoId)?.commit ?? r.commit ?? null,
      }));
    }
    // A "Scan with DevOps" request: tell it where the user's checkouts are. They are read-only for it (see `scanDirs`).
    const scanDirs: string[] = [];
    if (msg.kind === 'devops' && msg.devops?.scan) {
      for (const r of msg.devops.scan.repos) {
        const found = await this.deps.findRepo(r.remoteUrlNormalized).catch(() => undefined);
        if (found) {
          r.clonePath = found.localPath;
          scanDirs.push(found.localPath);
        }
      }
    }
    // gate-fixes-1 F3: an outside run's Docker is decided once, here, before the texts that tell the model about it
    if (s.devopsMode === 'outside' && msg.devops) {
      // GWP-519: a runtime whose outer box has no Docker gatekeeper yet (opencode): unavailable, with its reason
      const noDocker = this.outerBoxLacksOf(msg).docker;
      s.docker = noDocker
        ? { state: 'unavailable', reason: noDocker }
        : dockerDecision(
            msg.devops.access.allowDocker,
            this.deps.dockerGate?.(),
            this.deps.dockerUnavailable?.(),
          );
    }
    // what the organization calls its CEO, read fresh from the stored offers: a rename that arrived as `org.facts` is used from this shift on
    const ceoName = msg.orgId
      ? readAllOffers([this.deps.paths.root]).orgs.find((o) => o.orgId === msg.orgId)?.ceoName
      : undefined;
    const texts = shiftTexts(msg, s.brief, await this.brokerClonesOf(msg), ceoName ? { ceoName } : {});
    // APP-12: what differs per shift goes into the first user message (`# This shift`), so the instruction block is the
    // same for every agent of the role and its prompt cache serves the next session. Rules stay in the block.
    const split = splitShiftInstructions(texts.instructions, texts.prompt);
    texts.instructions = split.instructions;
    const notes: ShiftNote[] = [...split.notes, ...texts.notes];
    const note = (key: ShiftNote['key'], text: string) => {
      notes.push({ key, text });
    };
    // gate-fixes-4 F2: the card's base as origin's sha
    if (msg.kind === 'card' && s.worktree && s.baseSha)
      note('base_commit', baseCommitNote(s.baseSha, s.worktree.baseBranch));
    for (const st of s.startSettle ?? [])
      if (st.keptAt)
        note(
          'kept_worktree',
          `The Guildwise app ${st.operation ? `aborted a half-finished ${st.operation}` : "restored another branch's files"} left in this worktree; the worktree as it was is kept at \`${st.keptAt}\` (\`git diff HEAD ${st.keptAt}\` shows it).`,
        );
    // The skills, playbooks and personas the role lists, as a name-and-description index (`aom skill show <key>` loads one).
    // The project's own skills and subagents (`.agents/skills`, `.claude/skills`, `.claude/agents` of its checkout) join the
    // registry for this project; what changed since the last look is reported so the registry page lists it.
    const registryProject = msg.kind === 'card' ? msg.brief.project.id : undefined;
    if (registryProject && s.worktree && this.deps.capabilities) {
      const r = this.deps.capabilities.indexProject(registryProject, s.worktree.path);
      if (r.changed) this.deps.onProjectCapabilities?.(registryProject, r);
    }
    const capIndex =
      this.deps.capabilities?.instructionsIndex(msg.agent.skills, registryProject, msg.orgId, {
        agentId: msg.agent.agentId,
      }) ?? '';
    if (capIndex) note('capabilities', capIndex);
    const playbooks = playbookNote(msg.playbookGrants);
    if (playbooks) note('playbooks', playbooks);
    const prepText = prepNote(s.worktreePrep);
    if (prepText) note('worktree_prep', prepText);
    // The skills this agent's role grants, for a runtime with native skills (Claude Code, Codex): written into its private folder.
    const grantedSkills =
      this.deps.capabilities?.grantedSkills(
        msg.agent.skills,
        registryProject,
        msg.orgId,
        { agentId: msg.agent.agentId },
        { packScriptsGated: msg.agent.packScriptsGated === true },
      ) ?? [];
    // The project's reference repositories (read-only), for a card shift and a BA task shift (the server sends repositories
    // there only for a repository-scoping task given to an architect); only clones this runner found itself.
    // GWP-600: a woken CEO shift reads in the runner's read box (the batch's project clones only); chosen from the message's
    // kind, agent and the server's `ceo.readBox` and this runtime's own check, never from any text of the batch
    const ceoProfile: ShiftProfile =
      msg.kind === 'ceo'
        ? selectShiftProfile(msg, {
            readBoxAvailable: () =>
              adapter.ceoReadBoxMissing?.() ??
              (adapter.ceoReadBoxMissing ? null : 'this runtime has no read box'),
          })
        : { kind: 'restricted' };
    if (msg.kind === 'ceo' && msg.ceo?.readBox) {
      this.log.info(
        `shift ${msg.shiftId}: ${ceoProfile.kind === 'read_box' ? 'CEO read box' : `restricted: ${ceoProfile.why ?? 'not offered'}`}`,
      );
      // GWP-625: the reason shows on the shift too, as a missing browser does
      if (ceoProfile.kind === 'restricted')
        this.addProgress(
          s,
          'status',
          `No read box on this runtime here: ${ceoProfile.why ?? 'not offered'}. This shift runs restricted (no project code).`,
        );
    }
    const registeredFolders =
      msg.kind === 'card' || msg.kind === 'ba_task' || ceoProfile.kind === 'read_box'
        ? await resolveReadRepos(
            msg.kind === 'ceo' ? ceoReadRepos(msg.readRepos) : msg.readRepos,
            {
              findRepo: this.deps.findRepo,
              ...(this.deps.findLocal ? { findLocal: this.deps.findLocal } : {}),
              runnerRoot: paths.root,
            },
            msg.localReadRepos,
          )
        : [];
    // A role that reads the organization's code (the architect) also reads every git repository under the organization
    // source folder configured on this runner: read-only, secret files blocked, never the home or data directory.
    const folderRepos =
      msg.kind === 'card' && msg.agent.permissions.readOrgRepos && msg.orgId
        ? await resolveOrgFolderRepos(this.deps.orgSourceFolder?.(msg.orgId), {
            repoRoots: this.deps.config.repoRoots,
            runnerRoot: paths.root,
          })
        : [];
    const readFolders = mergeReadFolders(
      s.readOnlyCheckout
        ? [
            {
              repoId: 'design-checkout',
              name: `${msg.brief.project.name}, working branch ${s.readOnlyCheckout.baseBranch} (no card branch yet)`,
              kind: 'project' as const,
              path: s.readOnlyCheckout.path,
            },
            ...registeredFolders,
          ]
        : registeredFolders,
      folderRepos,
    );
    // the folder list is per shift; the reading rules are the same for the role (the vault rule: whenever the server
    // named vaults for the shift, not whether a clone was found here)
    const shownFolders =
      msg.kind === 'card'
        ? mergeReadFolders(readFolders, vaultReadFolder)
        : (msg.kind === 'ba_task' || ceoProfile.kind === 'read_box') &&
            registeredFolders.length + vaultReadFolder.length > 0
          ? mergeReadFolders(registeredFolders, vaultReadFolder)
          : vaultReadFolder.length > 0
            ? vaultReadFolder
            : null;
    if (shownFolders) {
      note('folders', readableFolderList(shownFolders, { workingDir: cwd }));
      texts.instructions += `\n${READING_RULES_HEADING}\n\n${readableFolderRules({ vault: shiftVaultsOf(msg).length > 0 || vaultReadFolder.length > 0 })}\n`;
    }
    // GWP-625: the harness runtimes' read box has a shell that runs only aom, so the server's `git show` hint does not hold
    const boxNote = ceoProfile.kind === 'read_box' ? readBoxNote(msg.agent.runtime) : null;
    if (boxNote) texts.instructions += `\n${boxNote}\n`;
    if (msg.kind === 'card' && msg.worktree && isReadOnlyWorktreeRole(msg.agent.permissions))
      texts.instructions += `\n${READ_ONLY_WORKTREE_NOTE}\n`;
    // The card's attachments, copied read-only next to the shift (outside the worktree) and listed in the instructions.
    const attachDir = cardAttachmentsDir(sandbox.tmp);
    mkdirSync(attachDir, { recursive: true });
    if (msg.kind === 'card' && this.deps.http) {
      const wanted = msg.brief.card.attachments ?? [];
      const synced = await syncCardAttachments({
        dest: attachDir,
        shiftId: msg.shiftId,
        http: this.deps.http,
        items: wanted.map((attachment) => ({ attachment })),
      }).catch((err) => ({ files: [], errors: [String(err)] }));
      for (const e of synced.errors) this.log.warn(`card attachment not copied: ${e}`);
      if (synced.files.length > 0)
        note('attachments', renderCardAttachments(attachDir, synced.files, { rules: false }));
      mkdirSync(attachDir, { recursive: true });
    }
    // the attachment rule is the same for every card shift (with or without attachments): it stays in the block
    if (msg.kind === 'card') texts.instructions += `\n${CARD_ATTACHMENTS_RULE}\n`;
    // The form submission of the run, when the journey step may read it: a read-only copy for this shift only, listed in
    // untrusted blocks (never its content). A leftover of a crashed shift is removed first. The copy is per shift (a
    // note in the first message); its rule is the same for every card shift and stays in the block.
    if (msg.kind === 'card') texts.instructions += `\n${FORM_SUBMISSION_RULE}\n`;
    const submissionText = await startFormSubmissionCopy({
      agentTmp: sandbox.tmp,
      shiftId: msg.shiftId,
      kind: msg.kind,
      formSubmission: msg.kind === 'card' ? msg.brief.card.formSubmission : undefined,
      http: this.deps.http,
      warn: (m) => this.log.warn(m),
    });
    if (submissionText) note('form_submission', submissionText);
    // The project's code graph: a short, fenced "Graph context" for the card's own words (the holdout arm gets none).
    if (msg.kind === 'card') {
      const card = (s.brief ?? msg.brief).card;
      const section = await this.deps
        .graph?.()
        ?.briefSection(msg.graph, { title: card.title, fields: card.fields });
      if (section) {
        note('graph', section);
        if (s.counter) s.counter.briefBytes = Buffer.byteLength(section);
      }
    }
    if (s.syncMain && msg.kind === 'card')
      texts.prompt += `\n${mainSyncNote(s.syncMain, s.syncMainOutOfScope)}\n`;
    if (s.gameFilesNote && msg.kind === 'card') texts.prompt += `\n${s.gameFilesNote}\n`;
    const offered = updateBranchOffered(msg) && !!s.worktree;
    if (s.branchUpdate && msg.kind === 'card' && s.worktree) {
      const note = branchUpdateNote(s.branchUpdate, s.worktree.baseBranch, {
        command: offered,
        // at build start no merge in progress is the runner's --resolve merge yet
        merge: { abort: offered, verify: false },
      });
      if (note) texts.prompt += `\n${note}\n`;
    }
    if (offered && s.worktree) note('update_branch', updateBranchCommandNote(s.worktree.baseBranch));
    // lean team: the tester runs the E2E specs of the areas the card touches, not the whole suite.
    if (msg.kind === 'card' && msg.brief.e2e) {
      const areas = await e2eAreasSection(msg.brief, s.worktree?.path ?? null).catch(() => undefined);
      if (areas) texts.prompt += `\n${areas.text}\n`;
    }
    // quiet-approvals R1: the box's own rules and the way out, from the runner (never from the server's text)
    if (s.devopsMode === 'box') texts.instructions += `\n${devopsBoxNote(this.outerProblemOf(s.msg))}\n`;
    // GWP-563: a scan in the inner box gets its own note (its scratch is the request folder), never the box note's way out
    else if (this.scanInBox(msg)) {
      texts.instructions += `\n${scanBoxNote()}\n`;
      note('folders', scanFolderNote(cwd));
    }
    // the maintenance permission's verbs, only when it is on for this organization at shift start (off: as today)
    if (msg.kind === 'devops' && msg.orgId && (s.devopsMode === 'box' || s.devopsMode === 'outside')) {
      const section = this.deps.maintenance?.noteSection?.(msg.orgId);
      if (section) texts.instructions += `\n${section}\n`;
    }
    // GWP-34: the re-check of a request that is picked up again (facts from the server and the runner, text from here)
    if (msg.kind === 'devops' && msg.devops && (s.devopsMode === 'box' || s.devopsMode === 'outside')) {
      const sr = msg.devops.recheck;
      const facts: RecheckFacts = {
        ...(sr ? { askedAt: sr.askedAt, earlierShifts: sr.earlierShifts } : {}),
        ...(msg.devops.attempt ? { attempt: msg.devops.attempt } : {}),
        ...s.recheck,
      };
      // the limits of a check-only session are rules (block, below); its facts and ways out are the note
      if (s.recheckOnly) note('recheck', devopsRecheckNote(facts, 'only', { rules: false }));
      else if (sr || s.recheck) note('recheck', devopsRecheckNote(facts, 'first'));
    }
    // the check-only limits are worded for their case and are the same for every DevOps request session in a box or
    // outside it (whether a request waits for a yes is per request): they stay in the block
    if (msg.kind === 'devops' && (s.devopsMode === 'box' || s.devopsMode === 'outside'))
      texts.instructions += `\n${DEVOPS_RECHECK_ONLY_RULE}\n`;
    if (s.devopsMode === 'outside' && s.docker)
      texts.instructions += `\n${devopsOutsideNote(s.docker.state === 'gate' ? 'yes' : s.docker.state === 'switch' ? 'switch' : s.docker.reason, this.outerToolchainWrite(msg)?.dir)}\n`;
    if (s.scratchClone && s.conflictFf)
      note(
        'scratch_clone',
        scratchCloneNote(s.scratchClone.dir, s.conflictFf.target.branch, { rules: false }),
      );
    // conflict work (a scratch clone, made only in the box) is per request; its rule is worded for the case and is the
    // same for every DevOps session in the box
    if ((msg.kind === 'devops' && s.devopsMode === 'box') || (s.scratchClone && s.conflictFf))
      texts.instructions += `\n${SCRATCH_CLONE_RULE}\n`;
    await this.deps.firstToolCheck?.();
    const tc = this.deps.toolchains?.resolve();
    if (tc && msg.kind !== 'devops') {
      note('toolchains', toolchainListNote(describeToolchains(tc.entries), tc.offNote));
      texts.instructions += `\n${TOOLCHAIN_INSTALL_RULE}\n`;
    }
    const signIn = msg.kind === 'card' ? this.deps.mcpSignInNote?.(msg.mcpServers) : undefined;
    if (signIn) note('mcp_sign_in', signIn);
    // The tester's environment: where the app is, which suites to run, how to reach it from the sandbox.
    const isTester = isTesterShift(msg.kind, msg.agent.roleKey, !!msg.agent.isDevops);
    if (hasEnv && testEnv)
      note(
        'environment',
        environmentNote(testEnv, testEnv.envId ? this.deps.runs?.testEnvironment(testEnv.envId) : null, {
          rules: false,
        }),
      );
    // the environment rules are the same for every tester card shift, with or without an environment (the card decides
    // that): they stay in the block. Another role gets them only with an environment, so no rule is ever lost.
    if (isTester || (hasEnv && testEnv)) texts.instructions += `\n${ENVIRONMENT_RULES}\n`;
    // The project's local test services (GWP-41): the loopback ports this shift's sandbox may reach, decided here.
    // A tester's every bash bridges the allowed ones (BASH_ENV, GWP-102); the runner first checks that each answers here.
    const testDecisions = await withReachability(
      await this.decideTestServices(msg, adapter, hasEnv ? testEnv : undefined),
      this.deps.probePort,
    );
    const autoBridged = isTester && testServicesSpec(testDecisions) !== '';
    const testNote =
      testServicesNote(testDecisions, { autoBridged, rules: false }) ||
      (isTester && msg.agent.permissions.allowedTools.includes('shell')
        ? noTestServicesNote({ rules: false })
        : '');
    if (testNote) {
      note('test_services', testNote);
      texts.instructions += `\n${testServicesRule(isTester)}\n`;
    }
    for (const d of testDecisions)
      if (d.state === 'refused') this.addProgress(s, 'status', refusedProgress(d));
      else if (d.answering === false) this.addProgress(s, 'status', notAnsweringLine(d));
    this.recordTestServices(msg, testDecisions);
    // The tester's per-shift E2E scratch: under its own TMPDIR, so inside the write allow-list and swept at shift end.
    // The shared Playwright browser cache, only when the sandbox can read it (inside a tool folder the shift may read)
    const cache = playwrightBrowsersPath();
    const browsersPath =
      isTester &&
      existsSync(cache) &&
      (tc?.readDirs ?? []).some((d) => cache === join(d, PLAYWRIGHT_BROWSERS_DIR))
        ? cache
        : undefined;
    const testerEnv = testerShiftEnv({
      isTester,
      autoBridged,
      tmp: sandbox.tmp,
      binDir: paths.bin,
      ...(browsersPath ? { browsersPath } : {}),
    });
    if (testerEnv.AOM_E2E_DIR && testerEnv.AOM_AGENT_TMP_ROOT && testerEnv.PLAYWRIGHT_HTML_OUTPUT_DIR) {
      mkdirSync(testerEnv.AOM_AGENT_TMP_ROOT, { recursive: true, mode: 0o700 });
      mkdirSync(testerEnv.PLAYWRIGHT_HTML_OUTPUT_DIR, { recursive: true });
      note('tester_scratch', testerScratchNote(testerEnv.AOM_E2E_DIR));
    }
    // A browser role's card shift is always told about the browser: the runner's tool and the in-shell browser, or why not.
    if (browserShift(msg)) {
      const runs = this.deps.runs;
      const envId = hasEnv && testEnv?.mode === 'local' ? testEnv.envId : undefined;
      const secrets = runs && envId ? runs.secretsOf(envId) : new Set<string>();
      const e2eDir = testerEnv.AOM_E2E_DIR ?? null;
      const tool: BrowserToolState = this.deps.browser?.open(msg.shiftId, {
        scope: {
          envPorts: runs && envId ? [...runs.testPorts(envId)] : [],
          testServices: testServiceDomains(testDecisions),
          targetHosts:
            hasEnv && testEnv?.mode === 'remote' && testEnv.target ? targetHosts(testEnv.target) : [],
        },
        allowedPorts: () => (runs && envId ? runs.testPorts(envId) : new Set<number>()),
        e2eDir,
        tmpRoot: sandbox.tmp,
        agentDirs: [sandbox.root, sandbox.tmp, ...(s.worktree?.path ? [s.worktree.path] : [])],
        ...(this.deps.http && e2eDir
          ? {
              attach: (path: string, root: string) =>
                attachFileFromAgent({
                  path,
                  roots: [root],
                  source: BROWSER_SCREENSHOT_SOURCE,
                  rpc: (m, p) => this.deps.rpc(msg.shiftId, m, p),
                  http: this.deps.http as ServerHttp,
                }),
            }
          : {}),
        redact: (text: string) => redact(redactValues(text, secrets)),
      }) ?? {
        available: false as const,
        reason: 'this Guildwise app does not provide the browser tool',
      };
      const g = RUNTIME_GUARANTEES[msg.agent.runtime];
      const harnessBox = this.deps.adapters.get(msg.agent.runtime)?.usesEgressProxy?.() === true;
      const shellReason = shellBrowserReason(g, harnessBox);
      const shell: ShellBrowserState =
        shellReason === null && browsersPath
          ? { available: true, browsersPath }
          : {
              available: false,
              reason:
                shellReason ??
                'the shared Playwright browser cache is not installed or not readable by this shift (the Development environment check installs it)',
            };
      // the typed browser tool: only where `aom browser` is available, on an adapter that serves it, when switched on
      s.browserMcp = typedBrowserTool(
        msg,
        tool,
        this.deps.adapters.get(msg.agent.runtime),
        this.deps.browserMcpWanted,
      );
      note('browser', browserNote({ tool, shell, typed: s.browserMcp, rules: false }));
      texts.instructions += `\n${BROWSER_RULE}\n`;
      if (!tool.available) this.addProgress(s, 'status', noBrowserProgress(tool.reason));
    }
    // A suite card whose suite already ran as a runner job: the tester reads the results and never reruns the suite.
    if (isTester && msg.brief.suiteJob) {
      s.suiteResults = copySuiteResults(this.deps.paths.root, msg.brief.suiteJob, sandbox.tmp);
      note(
        'suite_job',
        suiteJobInstructions(msg.brief.suiteJob, s.suiteResults?.dir ?? null, { rules: false }),
      );
    }
    // the rule is worded for the case and is the same for every tester card shift (only a suite card has a job)
    if (isTester) texts.instructions += `\n${SUITE_JOB_RULE}\n`;
    // Delegation (R3b): only an agent that was granted targets is told about `aom delegate`, and only a Claude Code agent gets
    // native subagents (the same targets, in its own process). The work a child shares with this shift is its working directory.
    s.delegateWork = {
      cwd,
      readDirs: [
        ...readFolders,
        ...(msg.kind === 'ba_task' ? registeredFolders : []),
        ...vaultReadFolder,
      ].map((f) => f.path),
      ...(scopedVaults.length ? { scopedVaults } : {}),
      addDirs: scanDirs,
      ...(tc ? { toolchainReadDirs: tc.readDirs } : {}),
    };
    const subagents = this.mayDelegate(msg)
      ? msg.agent.runtime === 'claude-code'
        ? await this.delegates.nativeSubagents(this.delegateCaller(s))
        : []
      : [];
    const delegation = this.mayDelegate(msg)
      ? delegateNote(msg.delegation, this.delegates.nativeNames(msg.shiftId))
      : '';
    if (delegation) texts.instructions += `\n${delegation}\n`;
    // the per-shift notes open the first message; the same text is printed again after a compaction and by `aom shift context`
    s.shiftContext = renderShiftContext(notes);
    texts.prompt = firstMessage(notes, texts.prompt);
    await adapter.writeInstructions(sandbox, texts.instructions);
    s.credential?.revoke();
    const cred = issueShiftCredential(
      { ipc: this.deps.ipc, runnerRoot: paths.root, log: this.log },
      { sessionId: msg.shiftId, handler: this.handlerFor(s) },
    );
    s.token = cred.token;
    s.credential = cred;
    s.env = {
      ...sandboxEnv(sandbox, undefined, tc?.env, identity),
      ...cred.env,
      ...(s.worktree?.path ? { AOM_WORKDIR: s.worktree.path } : {}),
      ...(s.suiteResults ? { AOM_SUITE_RESULTS: s.suiteResults.dir } : {}),
      // A suite or regression card of a phase follow-up tests the deployed app: Playwright configs read this.
      ...(msg.agent.roleKey === 'tester' && typeof msg.brief.card.fields.targetUrl === 'string'
        ? { AOM_TARGET_URL: msg.brief.card.fields.targetUrl }
        : {}),
      PATH: tc ? agentPath(tc, paths.bin) : `${paths.bin}${delimiter}${process.env.PATH ?? ''}`,
    };
    // The DevOps engineer's raw pushes to app repositories go nowhere (it uses `aom git push --repo`, run here).
    if (msg.kind === 'devops' && msg.agent.isDevops) s.env = withAppPushRefusal(s.env, msg.postAs);
    // T4: installs the DevOps engineer runs skip lifecycle scripts a builder may have written, unless the owner allowed
    // scripts for every repository of the request.
    const installScriptsOff =
      guardedShift(msg) &&
      installScriptsOffFor(msg.postAs?.repos, (r) => this.deps.installScriptsAllowed?.(r) === true);
    if (installScriptsOff) s.env = withInstallScriptsOff(s.env);
    // A remote target: its address, and the test accounts declared for it as a 0600 file the tester's tools read.
    if (hasEnv && testEnv?.mode === 'remote' && testEnv.target) {
      s.env.AOM_TARGET_URL = testEnv.target.url;
      s.env.AOM_TARGET_NAME = testEnv.target.name;
      if (this.deps.targetSecrets && testEnv.target.secretNames.length > 0) {
        const f = this.deps.targetSecrets.writeFile(
          join(sandbox.tmp, 'env'),
          testEnv.target.id,
          testEnv.target.secretNames,
        );
        if (f.path) s.env.AOM_ENV_SECRETS_FILE = f.path;
        if (f.missing.length > 0)
          this.addProgress(
            s,
            'status',
            `No value is stored on this computer for the test account setting(s) ${f.missing.join(', ')} of ${testEnv.target.name}.`,
          );
      }
    }
    // The environment's ports reach the tester's sandbox through Unix sockets (`aom-env` bridges them to localhost).
    if (hasEnv && testEnv?.mode === 'local' && testEnv.envId && this.deps.runs) {
      const runs = this.deps.runs;
      const envId = testEnv.envId;
      try {
        s.forwards = await startForwards(sandbox.tmp, [...runs.testPorts(envId)], () =>
          runs.testPorts(envId),
        );
        s.env.AOM_ENV_FORWARDS = s.forwards.spec;
        s.env.AOM_ENV_ID = envId;
        const urls = runs.testEnvironment(envId)?.urls;
        if (urls?.baseUrl) s.env.BASE_URL = urls.baseUrl;
        if (urls?.apiUrl) s.env.API_URL = urls.apiUrl;
      } catch (err) {
        this.log.warn(`could not start the environment forwarders for ${msg.brief.card.ref}: ${String(err)}`);
      }
    }

    // The sandbox opens each allowed test service; `aom-env` bridges a local listener to it (never a bare host).
    const testSpec = testServicesSpec(testDecisions);
    if (testSpec) s.env.AOM_TEST_SERVICES = testSpec;
    // Tester only (GWP-102): every bash sources the bridges, so a plain command reaches the declared ports; E2E scratch.
    Object.assign(s.env, testerEnv);

    // Resume the agent's own earlier session when it may (same agent, under 120K context tokens and 4 hours old).
    let resumeSessionId: string | undefined;
    if (msg.resumeSessionId && !s.resumed) {
      const d = this.sessions.decide(msg.resumeSessionId, msg.agent.agentId, sandbox.configDir, accountKey);
      s.resumeAsked = { sessionId: msg.resumeSessionId, ...d, cwd };
      if (d.state === 'resumed' && this.sessions.get(msg.resumeSessionId)?.runtime === 'codex') {
        // a Codex thread is found by its id in the agent's Codex home, whatever folder the new shift works in
        resumeSessionId = msg.resumeSessionId;
      } else if (d.state === 'resumed') {
        // a group builder moves from one card worktree to the next: its transcript follows it into the new folder
        const how = copySessionTranscript(
          sandbox.configDir,
          msg.resumeSessionId,
          cwd,
          this.sessions.get(msg.resumeSessionId)?.cwd,
        );
        if (how === 'missing') s.resumeAsked = { ...s.resumeAsked, state: 'fresh_transcript_missing' };
        else resumeSessionId = msg.resumeSessionId;
      }
      this.addProgress(
        s,
        'status',
        s.resumeAsked.state === 'resumed'
          ? "continuing this agent's earlier session"
          : `starting a fresh session: ${s.resumeAsked.detail ?? s.resumeAsked.state}`,
      );
    }
    // Short shifts make a few calls and end: the 5 minute prompt cache is cheaper than the 1 hour one (2x the write).
    const shortShift =
      msg.kind === 'question' ||
      msg.kind === 'consult' ||
      msg.kind === 'ceo' ||
      msg.kind === 'devops' ||
      (msg.kind === 'card' && msg.brief.shift.stage === QA_STEPS_STAGE);
    // quiet-approvals [B2]: the box has no guard and no switches (its OS sandbox is the boundary)
    const inBox = s.devopsMode === 'box';
    const guardFor0 = inBox ? undefined : devopsGuardFor(msg, s.identity?.email);
    const guardFor =
      guardFor0 && s.docker?.state === 'unavailable'
        ? { ...guardFor0, dockerUnavailable: s.docker.reason }
        : guardFor0;
    const devopsGuard = guardFor && installScriptsOff ? { ...guardFor, installScriptsOff: true } : guardFor;
    // GWP-563: a read-only scan in the inner box (opencode): boxed, with the scan's guard and no write grant
    const scanBox = this.scanInBox(msg);
    const boxed = inBox || s.devopsMode === 'outside' || scanBox;
    // GWP-584: the release-prep box (GWP-566) is a box the runner built too: nothing it reports is trusted. Only the mark: its
    // start input is the prep box's own (below), never the request box's extras (`boxed` picks readDirs and alwaysWrite)
    if (boxed || s.prepBox) s.boxed = true;
    // the box ignores `addDirs`: a scan's checkouts join the clones it reads
    const boxReadDirs = scanBox
      ? [...new Set([...(await this.devopsCloneDirs(msg)), ...scanDirs])]
      : boxed
        ? await this.devopsCloneDirs(msg)
        : [];
    // gate-fixes-5 Always (`allowedPaths`) plus p8's locally remembered folders: both boxes open them through `openGrants`
    const alwaysWrite =
      boxed && !scanBox && msg.devops
        ? [
            ...new Set([
              ...(msg.devops.access?.allowedPaths ?? []),
              ...(this.deps.rememberedWrites?.(msg.orgId ?? '', msg.agent.agentId) ?? []),
            ]),
          ]
        : [];
    if (guardedShift(msg) && !devopsGuard && !inBox) {
      this.reject(msg.shiftId, 'internal', 'the DevOps guard could not be configured for this shift');
      return;
    }
    // gate-fixes-2 D2: a session in a card worktree can write the clone's shared .git (Claude's, Codex's and the harness
    // box's git write scope): it counts as a writer from before its sandbox starts until its process is dead
    if (s.worktree && !s.releaseWriter) s.releaseWriter = await writerStart(s.worktree.path);
    // the maintenance permission: the state of the tool folders an approved outside run can write is recorded first
    if (s.devopsMode === 'outside' && msg.devops && msg.orgId && this.deps.maintenance?.recordOutsideRun) {
      const tw = this.outerToolchainWrite(msg);
      try {
        // awaited: the run must not start writing while its folders are still being copied
        await this.deps.maintenance.recordOutsideRun({
          shiftId: msg.shiftId,
          orgId: msg.orgId,
          requestId: msg.devops.requestId,
          folders: [...(tw ? [tw.dir] : []), ...(s.onceWriteFolders ?? []), ...alwaysWrite],
        });
      } catch (err) {
        this.log.warn(`shift ${msg.shiftId}: tool folder states not recorded: ${String(err)}`);
      }
    }
    if (s.prepBox && !s.prepTask) {
      this.reject(
        msg.shiftId,
        'internal',
        'the release work is not checked out: the safety box has no folder to write',
      );
      return;
    }
    try {
      // path-limited edit: the box's write scope comes from the same globs the guard judges by
      const scopeGlobs = this.scopeGlobsOf(msg);
      s.session = await adapter.start({
        shiftId: msg.shiftId,
        ...(scopeGlobs ? { writeScopeGlobs: scopeGlobs } : {}),
        prompt: texts.prompt,
        instructionsMarkdown: texts.instructions,
        ...(s.shiftContext ? { shiftContextMarkdown: s.shiftContext } : {}),
        kind: msg.kind,
        ...(msg.orgId ? { orgId: msg.orgId } : {}),
        ...(shortShift ? { promptCacheTtl: '5m' as const } : {}),
        ...(resumeSessionId ? { resumeSessionId } : {}),
        ...(accountKey !== 'main' ? { account: accountKey } : {}),
        ...(devopsGuard ? { devopsGuard } : {}),
        ...(inBox || scanBox ? { devopsBox: true } : {}),
        // quiet-approvals phase B: the runner builds the box (inner, or outer after a local yes) around this session
        ...(boxed && msg.devops ? { boxRequestId: msg.devops.requestId } : {}),
        // runner-bare-bin (S7): the trusted audit of a boxed session comes from the model proxy outside the box
        ...(boxed && msg.devops
          ? { boxAudit: (entries: DevopsAuditEntry[]) => this.boxAudit(s, entries) }
          : {}),
        // GWP-566: a DevOps release prep in the outer box narrowed for it, with the trusted audit; never the outer extras
        ...(s.prepBox && s.prepTask
          ? {
              boxRequestId: prepBoxId(msg.shiftId),
              releasePrepBox: { worktree: s.prepTask.path, clone: s.prepTask.repoPath },
              boxAudit: (entries: DevopsAuditEntry[]) => this.boxAudit(s, entries),
            }
          : {}),
        ...(s.scratchClone ? { boxReadOnly: s.scratchClone.protectedPaths } : {}),
        ...(s.browserMcp ? { browserMcp: true as const } : {}),
        ...(ceoProfile.kind === 'read_box'
          ? { ceoReadBox: true, ceoReadClones: registeredFolders.map((f) => f.path) }
          : {}),
        ...(s.devopsMode === 'outside'
          ? {
              outerEgress: outerEgress(await this.remotesOf(boxReadDirs), this.deps.deployHosts?.() ?? []),
              ceilingRoots: this.deps.ceilingRoots?.() ?? [],
              toolchainWrite: this.outerToolchainWrite(msg),
              ...(s.onceWriteFolders?.length ? { onceWriteFolders: s.onceWriteFolders } : {}),
              ...(alwaysWrite.length ? { alwaysWriteFolders: alwaysWrite } : {}),
            }
          : {}),
        // gate-fixes-5 Rework 2 (AC3), p8: the inner box binds the remembered "Always" folders (narrowed to the ceiling)
        ...(inBox && alwaysWrite.length
          ? {
              alwaysWriteFolders: alwaysWrite,
              ceilingRoots: this.deps.ceilingRoots?.() ?? [],
            }
          : {}),
        // the outer box reaches Docker only through the gatekeeper, and only when the (narrowed) access allows it
        ...(s.devopsMode === 'outside' && s.docker?.state === 'gate'
          ? {
              dockerGate: {
                ...s.docker.gate,
                ...(msg.devops
                  ? {
                      owner: {
                        requestId: msg.devops.requestId,
                        shiftId: msg.shiftId,
                        ...(msg.kind === 'card' && msg.brief.card?.ref
                          ? { cardRef: msg.brief.card.ref }
                          : {}),
                      },
                    }
                  : {}),
              },
            }
          : {}),
        cwd,
        sandbox,
        agent: msg.agent as AgentRuntimeSpec,
        env: s.env,
        grantedSkills,
        addDirs: scanDirs,
        readDirs: [
          ...[...readFolders, ...(msg.kind === 'ba_task' ? registeredFolders : []), ...vaultReadFolder].map(
            (f) => f.path,
          ),
          ...boxReadDirs,
        ],
        ...(scopedVaults.length ? { scopedVaults } : {}),
        ...(tc ? { toolchainReadDirs: tc.readDirs } : {}),
        // plugin MCP servers: card shifts only (the DevOps engineer, questions and BA tasks keep their behaviour)
        ...(msg.kind === 'card' && msg.mcpServers?.length ? { mcpServers: msg.mcpServers } : {}),
        ...(hasEnv && testEnv?.mode === 'remote' && testEnv.target
          ? { extraAllowedDomains: targetHosts(testEnv.target) }
          : {}),
        ...(testServiceDomains(testDecisions).length
          ? { testServiceDomains: testServiceDomains(testDecisions) }
          : {}),
        ...(subagents.length ? { subagents } : {}),
        maxShiftMinutes: msg.maxShiftMinutes,
        logFile: `${paths.shiftLogs}/${msg.shiftId}.jsonl`,
      });
    } catch (err) {
      this.startFailed(s, err);
      return;
    }
    // Claude Code native subagents: their transcripts are read while the session runs, their rows kept alive, a journal kept
    // for a runner that dies (docs/RUNNER.md, "Native subagents")
    if (subagents.length && s.session)
      this.delegates.attachNative(msg.shiftId, {
        session: s.session,
        configDir: sandbox.configDir,
        sessionId: () => s.runtimeSessionId,
      });

    if (!s.startedSent)
      this.deps.transport.send('shift.started', {
        shiftId: msg.shiftId,
        ...(s.approvalDiff ? { approvalDiff: s.approvalDiff } : {}),
        ...(s.verdictDiffs?.length ? { verdictDiffs: s.verdictDiffs } : {}),
        ...(s.worktree
          ? {
              worktree: {
                path: s.worktree.path,
                branchName: s.worktree.branchName,
                baseBranch: s.worktree.baseBranch,
                created: s.worktree.created,
                headSha: s.startSha ?? s.worktree.headSha,
                ...(s.rebased ? { rebased: true } : {}),
                ...(s.worktree.stackedOn ? { stackedOn: s.worktree.stackedOn } : {}),
              },
            }
          : {}),
        ...(s.worktree?.createdBranch ? { branchCreated: s.worktree.createdBranch } : {}),
        ...(s.originBranches ? { originBranches: s.originBranches } : {}),
        ...(s.syncMain ? { syncMain: s.syncMain } : {}),
        ...(s.branchUpdate ? { branchUpdate: s.branchUpdate } : {}),
        ...(s.gameFiles ? { gameFiles: s.gameFiles } : {}),
        ...(s.worktreePrep
          ? {
              worktreePrep: {
                ok: s.worktreePrep.ok,
                steps: s.worktreePrep.steps.slice(0, 20).map((x) => ({
                  ...x,
                  ...(x.detail ? { detail: x.detail.slice(0, 1000) } : {}),
                  ms: Math.max(0, Math.round(x.ms)),
                })),
              },
            }
          : {}),
      });
    if (s.worktree?.createdBranch && !s.startedSent) {
      const b = s.worktree.createdBranch;
      this.addProgress(
        s,
        'status',
        `created working branch ${b.base} from ${b.from}${b.pushed ? ' and pushed it' : ''}`,
      );
    }
    if (s.worktree?.branchRecreated && !s.startedSent)
      this.addProgress(
        s,
        'status',
        `branch ${s.worktree.branchName} was gone locally and on origin; recreated it from ${s.worktree.baseBranch}`,
      );
    if (!s.startedSent) {
      s.startedSent = true;
      this.persist(s);
    }
    this.addProgress(
      s,
      'status',
      msg.account && msg.account.key !== 'main'
        ? `shift started on ${msg.agent.runtime}, account ${msg.account.key}`
        : `shift started on ${msg.agent.runtime}`,
    );

    const maxMs =
      this.deps.maxShiftMsOverride ?? Math.min(msg.maxShiftMinutes, s.recheckOnly ? 15 : Infinity) * 60_000;
    const timeout = setTimeout(() => {
      s.stopReason ??= 'timeout';
      void s.session?.stop('timeout');
    }, maxMs);
    const flush = setInterval(() => this.flushProgress(s), this.deps.progressFlushMs ?? 1000);
    const idle: IdleLimits = { ...IDLE_LIMITS, ...this.deps.idle };
    const now = this.deps.idle?.now ?? Date.now;
    s.lastActivity = now();
    const watchdog = setInterval(() => void this.idleCheck(s, idle, now), idle.checkMs);
    watchdog.unref?.();
    if (s.stopReason) void s.session.stop(`stop:${s.stopReason}`); // stop arrived while preparing

    let exit: Extract<RuntimeEvent, { kind: 'exit' }> = { kind: 'exit', code: null };
    let streamDone: () => void = () => {};
    s.streamEnded = new Promise<void>((resolve) => {
      streamDone = resolve;
    });
    // The session's size, now and then: a long shift's growing context is visible on the server before it ends.
    const contextTimer = setInterval(() => this.reportContext(s), this.deps.contextReportMs ?? 120_000);
    contextTimer.unref?.();
    try {
      for await (const ev of s.session.events()) {
        s.lastActivity = now();
        if (ev.kind === 'final') s.turnDone = true;
        else if (ev.kind === 'delta' || ev.kind === 'progress' || ev.kind === 'tool') s.turnDone = false;
        if (ev.kind === 'exit') exit = ev;
        else this.onRuntimeEvent(s, ev);
      }
    } finally {
      clearInterval(watchdog);
      clearTimeout(timeout);
      clearInterval(flush);
      clearInterval(contextTimer);
      s.streamEndedAt = Date.now();
      streamDone();
    }
    this.flushProgress(s);
    // The agent process never ran (spawn failed): not an agent crash, nothing to collect or roll back.
    if (exit.startFailed && !s.stopReason) {
      this.startFailed(s, new Error(exit.error ?? `could not run ${msg.agent.runtime}`));
      return;
    }

    // A conflict shift's terminal report may still be in the runner's checks before the move (minutes), before it is
    // registered as pending: the report with the runner's conflictMove goes out before the shift ends. Bounded by the
    // checks' own limits; a stop or cancel ends the wait at once.
    let conflictWaitGaveUp = false;
    if (s.conflictSubmit) {
      const bound = this.deps.conflictSubmitWaitMs ?? CONFLICT_SUBMIT_WAIT_MS;
      const w = await settleWithin(s.conflictSubmit, bound, s.stopAbort.signal);
      const tag = msg.shiftId.slice(0, 8);
      // the shift end gives up its wait: stop the checks too, so nothing is moved or reported after shift.ended
      if (w.kind === 'timeout') s.stopAbort.abort();
      if (w.kind === 'aborted' || w.kind === 'timeout') {
        // the checks die within the kill grace: wait that long so no install or check process outlives shift.ended
        await settleWithin(s.conflictSubmit, this.deps.conflictAbortGraceMs ?? CONFLICT_ABORT_GRACE_MS);
      }
      if (w.kind === 'rejected')
        this.log.warn(`shift ${tag}: the conflict report failed: ${String(w.error)}`);
      else if (w.kind === 'timeout') {
        conflictWaitGaveUp = true;
        this.log.warn(
          `shift ${tag}: stopped waiting for the conflict report after ${Math.round(bound / 1000)} s`,
        );
      } else if (w.kind === 'aborted') {
        conflictWaitGaveUp = true;
        this.log.info(
          `shift ${tag}: the shift was stopped while the conflict report was still in its checks`,
        );
      }
    }

    // Fallback: a fenced aom-report block in the last assistant message. Not while a conflict report is still in its
    // checks: the fallback would be chained behind it, without a bound.
    if (s.reportState === 'none' && !s.stopReason && !conflictWaitGaveUp && s.finalText) {
      const fallback = extractFallbackReport(s.finalText);
      if (fallback) {
        const r = await this.submit(s, fallback);
        this.log.info(
          `fallback aom-report for shift ${msg.shiftId}: ${'accepted' in r && r.accepted ? 'accepted' : 'rejected'}`,
        );
      }
    }
    // GWP-634: format/lint findings went back to this shift and it ended without repairing them: its own `Resolved:`
    // report goes out now, set aside with the findings as the reason. A server stop or cancel reports nothing (as before).
    const cf = s.conflictFf;
    if (
      cf?.returned &&
      !cf.done &&
      s.reportState === 'none' &&
      !s.cleared &&
      !conflictWaitGaveUp &&
      !s.stopAbort.signal.aborted
    ) {
      cf.finalize =
        s.stopReason === 'timeout' || s.stopReason === 'idle' ? 'the shift timed out' : 'the shift ended';
      const r = await this.submit(s, cf.returned.report);
      this.flushProgress(s);
      this.log.info(
        `shift ${msg.shiftId.slice(0, 8)}: findings returned to the shift were not repaired; the resolution was reported set aside (${'accepted' in r && r.accepted ? 'accepted' : 'rejected'})`,
      );
    }
    // A report may still be waiting for the server's verdict.
    while (s.pendingReports.size > 0) await sleep(50);

    // The sandbox's empty mount stubs (.gitmodules, .bashrc, ...) go before anything looks at the worktree, whoever made
    // them (the runner's placeholders or Claude Code itself): never tracked files, never non-empty ones.
    // Not while another shift still works in this worktree (it may be using them as mount points); the last one out
    // clears them. They are empty files, which `sandboxStubNoise` keeps out of every status, guard and commit.
    if (msg.worktree && s.worktree && !otherShiftsUse(s.worktree.path, msg.shiftId))
      await removeSandboxStubs(s.worktree.path).catch(() => []);

    if (msg.worktree && s.worktree && msg.agent.permissions.mayCommit) {
      // A rebase, merge, cherry-pick or revert left half done (or another branch's files a failed one left) goes first:
      // kept under a set-aside ref, aborted and restored, so neither the discard nor the leftovers commit sees its files.
      // A card branch that is gone from the clone is looked at first: nothing below may commit onto it.
      const branchGone = await this.cardBranchGone(s);
      const settled = branchGone ? null : await this.settleWorktree(s, 'shift_end');
      if (settled) await this.submit(s, { kind: 'comment', note: settled.note });
      // A guard rejection leaves the agent's out-of-scope edits in the worktree: discard them, never commit them.
      if (!branchGone) await discardTestArtifacts(s.worktree.path);
      // a clean-up that could not finish holds the leftovers commit (nothing of the operation may be committed)
      let holdCommit: string[] = settled?.result.problems.length ? ['(half-finished git operation)'] : [];
      if (branchGone) holdCommit = [...holdCommit, '(card branch gone)'];
      // (not while a main-branch merge waits for the architect: discarding paths would wreck the merge state)
      if (!branchGone && s.startSha && !(await mergeInProgress(s.worktree.path))) {
        await this.recordBaseTips(s, true);
        const input = await this.guardInput(s, s.worktree.path, s.startSha);
        // a committing role that may not move its branch (tester, writer, ...) never rewrites it below its restore point:
        // before anything is discarded, committed or recorded, the branch goes back there (GWP-317 G1)
        if (historyRuleApplies(input)) await this.undoHistoryRewrite(s, input);
        const r = await discardOutOfScope(input);
        if (r.discarded.length > 0)
          this.log.warn(`discarded out-of-scope changes of shift ${msg.shiftId}: ${r.discarded.join(', ')}`);
        if (r.kept.length > 0)
          this.log.warn(
            `kept ${r.kept.length} out-of-scope paths of shift ${msg.shiftId} that are not its own changes: ${r.kept.slice(0, 10).join(', ')}`,
          );
        if (r.skipped) {
          holdCommit = [...holdCommit, ...(await uncommittedOutOfScope(input))];
          const why =
            r.skipped.reason === 'history_unreadable'
              ? `The out-of-scope discard was skipped: the shift's commits could not be read in the Guildwise app's private repository (${r.skipped.why ?? 'unknown reason'}). Nothing was reverted.`
              : `The out-of-scope discard was skipped: HEAD moved from ${r.skipped.from.slice(0, 8)} to ${r.skipped.to.slice(0, 8)} ` +
                `outside this shift's commits (a reset, rebase or rewrite of ${s.worktree.branchName}). Nothing was reverted.`;
          const text =
            why +
            (holdCommit.length > 0
              ? ` These out-of-scope files were left uncommitted: ${holdCommit.slice(0, 10).join(', ')}.`
              : '');
          this.log.warn(`${msg.brief.card.ref}: ${text}`);
          await this.submit(s, { kind: 'comment', note: text });
        }
      }
      // A shift that ends without a report but with work in the worktree says so on the card (a denied tool used to
      // end shifts silently, with the work only in the worktree).
      const unreported =
        s.reportState === 'none' && (!s.stopReason || s.stopReason === 'timeout' || s.stopReason === 'idle');
      const leftovers = unreported ? await uncommittedFiles(s.worktree.path) : [];
      const ac: AutoCommitResult | null =
        holdCommit.length > 0 ? null : await this.leftoversCommit(s, 'shift_end');
      const committed = ac?.committed === true;
      if (leftovers.length > 0) {
        const sha = committed
          ? (await git(s.worktree.path, ['rev-parse', '--short', 'HEAD'])).stdout.trim()
          : '';
        const how =
          s.stopReason === 'timeout' || s.stopReason === 'idle'
            ? 'timeout'
            : exit.code !== 0
              ? 'crashed'
              : 'no_report';
        await this.submit(s, {
          kind: 'comment',
          note: unreportedWorkNote(leftovers, {
            outcome: how,
            committed,
            ...(ac?.refused ? { refused: true } : {}),
            ...(sha ? { sha } : {}),
            branch: s.worktree.branchName,
          }),
        });
      }
    }

    // Native subagents this shift ran (Claude Code): booked as delegates of the shift from their transcripts.
    if (s.session?.nativeSubagentUsage)
      await this.delegates
        .bookNative(this.delegateCaller(s), s.session.nativeSubagentUsage())
        .catch((err) =>
          this.log.warn(`could not book the subagents of shift ${msg.shiftId}: ${String(err)}`),
        );

    // A role that may not commit (reviewer, scout, ...) leaves nothing behind, whatever it did to the worktree.
    if (msg.worktree && s.worktree && !msg.agent.permissions.mayCommit && s.startSha) {
      // never undo the runner's own recorded moves of the branch (a sign-off, a conflict merge): roll back to that tip
      const wt = s.worktree;
      const tip = (
        await git(wt.path, ['rev-parse', '--verify', '-q', `refs/heads/${wt.branchName}`])
      ).stdout.trim();
      const accepted =
        !!tip &&
        tip !== s.startSha &&
        !!(await runnerChain(
          {
            worktree: wt.path,
            branchName: wt.branchName,
            cardRef: msg.brief.card.ref,
            baseBranch: wt.baseBranch,
            startSha: s.startSha,
          },
          tip,
        ).catch(() => null));
      const target = accepted ? tip : s.startSha;
      // GWP-358: the pointer, refs, config, hooks and info first (the worktree rollback below reads the real repository)
      await this.restoreRepoAtEnd(s);
      const undone = await this.rollBack(s, target, 'read-only rollback');
      if (s.repoAtStart) {
        const pin = s.repoAtStart.pin;
        const problem = pointerProblem(pin);
        const now = await pinnedBranchTip({
          repoAtStart: s.repoAtStart,
          branchName: wt.branchName,
        } as GuardInput);
        if (problem)
          await this.failRestore(
            s,
            `the worktree pointer is wrong after the rollback: ${problem}`,
            pointerPending(s.repoAtStart),
          );
        else if (now !== undefined && now !== target)
          await this.failRestore(
            s,
            `refs/heads/${wt.branchName} is at ${now.slice(0, 8) || 'nothing'} after the rollback, expected ${target.slice(0, 8)}`,
            [{ kind: 'ref', name: `refs/heads/${wt.branchName}`, expected: target, bad: now || undefined }],
          );
      }
      if (undone)
        this.log.warn(`rolled back changes a read-only role made in the worktree of shift ${msg.shiftId}`);
    }

    // a read-only checkout (planning; design before the dependencies landed) has no branch of its own: its shared
    // repository goes back to the start snapshot whatever the role (the checkout is removed in handleStart's finally)
    if (s.readOnlyCheckout && s.repoAtStart && !s.repoRestored) {
      s.repoRestored = true;
      await this.restoreRepoAtEnd(s);
    }

    // GWP-538: a committing session that ran without the other-branch fence (no main-clone shield) may not leave another
    // card's branch changed
    if (s.worktree && msg.agent.permissions.mayCommit && s.session?.otherBranchesFenced !== true)
      await this.undoOtherBranches(s).catch((err) =>
        this.log.error(`shift ${msg.shiftId}: other cards' branches could not be checked`, err),
      );

    // a DevOps shift that changed a card worktree after its report (or without one): reverted all the same (finding 2),
    // before any early return below (usage limit, expired login: REVIEW B2)
    if (s.cardFence) await this.endCardFence(s);

    // gate-fixes-2 Rule D: the card's own committing shift ended (the process is dead, the runner's own commits are
    // made): the tip of its branch, measured here, is the record a finalize must match
    if (msg.worktree && s.worktree && msg.agent.permissions.mayCommit) {
      // "Sign off commits (DCO)": the runner signs what the agent committed, before the tip is recorded
      await this.sealSignOff(s);
      const ref = `refs/heads/${s.worktree.branchName}`;
      const tip = (await git(s.worktree.path, ['rev-parse', '--verify', '-q', ref])).stdout.trim();
      if (tip) {
        await recordTip(s.worktree.path, ref, tip, 'shift-end');
        this.log.info(
          `${msg.brief.card.ref} shift ${msg.shiftId}: Rule D record ${s.worktree.branchName} = ${tip.slice(0, 7)} (shift-end)`,
        );
      }
    }
    // GWP-597: what this agent session left uncommitted in the card worktree (clean-stray-files keeps exactly that)
    if (s.worktree && msg.brief?.card?.ref)
      await markWorktree(this.deps.paths.root, s.worktree.path, msg.shiftId, msg.brief.card.ref);
    // the branch is signed and recorded: the next shift of the card may start
    s.releaseCardBarrier?.();
    if (s.worktree && msg.agent.permissions.mayCommit)
      noteCommittingShift(msg.shiftId, s.worktree.branchName, true);

    // GWP-34: a re-check of a held request sends no `shift.ended`: the server keeps the held shift as it is
    if (s.recheckOnly) {
      const verdict = s.reportAccepted
        ? 'not_needed'
        : s.recheckStill !== undefined
          ? 'still_needed'
          : 'none';
      this.log.info(`shift ${msg.shiftId}: re-check of a held request ended: ${verdict}`);
      // the request is closed: the server kept this shift open for the close, so it ends here
      if (verdict === 'not_needed') {
        const endedFrame = this.deps.transport.send('shift.ended', {
          shiftId: msg.shiftId,
          outcome: 'reported',
          exitCode: exit.code,
          durationMs: Date.now() - s.startedAt.getTime(),
          usage: s.session.usage(),
          guardViolations: [],
        });
        this.deps.onShiftEnded?.(msg.shiftId, typeof endedFrame === 'string' ? endedFrame : undefined);
      }
      this.deps.onRecheckDone?.(msg, {
        verdict,
        ...(s.recheckStill !== undefined ? { checked: s.recheckStill } : {}),
      });
      return;
    }

    // quiet-approvals R1: the box session asked to leave the box. No `shift.ended`: the server keeps the claim (it saw
    // the shift start), and the runner holds the same shift start for one local yes.
    if (s.devopsOutside && !s.stopReason && s.reportState === 'none') {
      this.log.info(`shift ${msg.shiftId}: asked to work outside the box (${s.devopsOutside.needs})`);
      // handed to the runner once this shift is fully cleaned up (handleStart's finally), so its replay can start again
      s.outsideHandover = true;
      return;
    }

    // The Claude login does not work: not an agent crash. Whatever the agent left is committed above; the card goes back
    // to the queue without penalty and waits (the runtime is reported expired) until the login works again.
    if (exit.authFailed && s.reportState === 'none' && !s.stopReason) {
      this.log.warn(
        `shift ${msg.shiftId}: the ${msg.agent.runtime} login does not work; the shift is put back`,
      );
      await this.deps.beforeAuthReject?.().catch(() => undefined);
      this.reject(
        msg.shiftId,
        'auth_expired',
        'The Claude login on this computer has expired.',
        undefined,
        undefined,
        undefined,
        undefined,
        msg.account?.key ?? 'main',
        undefined,
        undefined,
        // T9: what the card worktree check could not revert still reaches the owners
        s.guardViolations,
      );
      return;
    }

    // The subscription's usage limit was hit: likewise put back without penalty; the runtime is reported limited until
    // the limit resets, so the server dispatches nothing here meanwhile (backlog #73).
    if (exit.usageLimit && s.reportState === 'none' && !s.stopReason) {
      const until = new Date(exit.usageLimit.until);
      this.log.warn(
        `shift ${msg.shiftId}: the ${msg.agent.runtime} usage limit was reached (resets ${until.toISOString()}); the shift is put back`,
      );
      await this.deps.beforeAuthReject?.().catch(() => undefined);
      this.reject(
        msg.shiftId,
        'usage_limited',
        formatLimitTime(until),
        undefined,
        undefined,
        undefined,
        until.toISOString(),
        msg.account?.key ?? 'main',
        undefined,
        undefined,
        s.guardViolations,
      );
      return;
    }

    let outcome: 'reported' | 'no_report' | 'stopped' | 'crashed' | 'timeout';
    // `reportState` is also 'accepted' after a lost claim (no more reports); only a report the server took counts then
    if ((s.reportState !== 'none' && !s.claimLost) || s.reportAccepted) outcome = 'reported';
    else if (s.stopReason === 'timeout' || s.stopReason === 'idle') outcome = 'timeout';
    else if (s.stopReason) outcome = 'stopped';
    else if (exit.code !== 0) outcome = 'crashed';
    else outcome = 'no_report';

    const firstCall = firstCallLine(s.session.firstCallUsage?.());
    if (firstCall) this.log.info(`shift ${msg.shiftId}: ${firstCall}`);
    const contextTokens = s.session.contextTokens?.() ?? 0;
    if (s.runtimeSessionId && contextTokens > 0)
      this.sessions.updateContext(s.runtimeSessionId, contextTokens);
    const endedFrame = this.deps.transport.send('shift.ended', {
      shiftId: msg.shiftId,
      outcome,
      exitCode: exit.code,
      durationMs: Date.now() - s.startedAt.getTime(),
      usage: s.session.usage(),
      ...(contextTokens > 0 ? { contextTokens } : {}),
      ...(s.counter && s.msg.kind === 'card' ? { context: s.counter.snapshot() } : {}),
      ...(s.finalText || exit.error ? { finalText: (s.finalText ?? exit.error ?? '').slice(0, 4000) } : {}),
      guardViolations: s.guardViolations,
    });
    this.deps.onShiftEnded?.(msg.shiftId, typeof endedFrame === 'string' ? endedFrame : undefined);
  }

  /**
   * The runtime could not be started (settings, spawn, E2BIG, ...). Logged with the stack, and reported as a runner
   * rejection ("Shift could not start: <reason>"): the server notes it on the card and puts the card back in the
   * queue, and it does not count as an agent crash (`crashed` outcomes feed the loop breaker and the digests).
   */
  private startFailed(s: ActiveShift, err: unknown): void {
    const reason = err instanceof Error ? err.message : String(err);
    this.log.error(
      `shift ${s.msg.shiftId} (${s.msg.brief.card.ref}, ${s.msg.agent.roleKey}) could not start ${s.msg.agent.runtime}: ${reason}`,
      err,
    );
    this.reject(s.msg.shiftId, 'internal', `Shift could not start: ${reason}`.slice(0, 1000));
  }

  private onRuntimeEvent(s: ActiveShift, ev: RuntimeEvent): void {
    if (ev.kind === 'progress') this.addProgress(s, 'text', ev.text);
    else if (ev.kind === 'tool') {
      s.fetched.record(ev.name, ev.summary);
      s.counter?.onTool(ev.id, ev.name, ev.summary);
      this.addProgress(s, 'tool', `${ev.name}: ${ev.summary}`);
    } else if (ev.kind === 'toolresult') s.counter?.onResult(ev.id, ev.bytes);
    else if (ev.kind === 'final') s.finalText = ev.text;
    else if (ev.kind === 'session') this.onSession(s, ev.runtimeSessionId);
  }

  /**
   * Claude's session id: known only once the process printed its first line, after `shift.started` went out. Recorded
   * on this workstation (so a later shift can resume it) and sent as a late update with the context size and, for a
   * shift that was asked to resume, what was decided.
   */
  private onSession(s: ActiveShift, runtimeSessionId: string): void {
    if (s.runtimeSessionId === runtimeSessionId) return;
    s.runtimeSessionId = runtimeSessionId;
    if (s.msg.kind === 'devops' && s.msg.agent.isDevops)
      try {
        this.deps.onDevopsSession?.(s.msg, runtimeSessionId, s.devopsMode);
      } catch {
        // advisory: an unrecorded session only means a later resume goes back into the box
      }
    const cwd = s.worktree?.path ?? s.sandbox?.scratch ?? '';
    this.sessions.record({
      sessionId: runtimeSessionId,
      agentId: s.msg.agent.agentId,
      cwd,
      ...(s.msg.account && s.msg.account.key !== 'main' ? { accountKey: s.msg.account.key } : {}),
      ...(s.msg.agent.runtime && s.msg.agent.runtime !== 'claude-code'
        ? { runtime: s.msg.agent.runtime }
        : {}),
      ...(s.resumeAsked?.state === 'resumed' ? { inheritFrom: s.resumeAsked.sessionId } : {}),
    });
    const contextTokens = s.session?.contextTokens?.() ?? 0;
    s.lastContextSent = contextTokens;
    this.deps.transport.send('shift.session', {
      shiftId: s.msg.shiftId,
      runtimeSessionId,
      ...(contextTokens > 0 ? { contextTokens } : {}),
      ...(s.resumeAsked
        ? {
            resume: {
              state: s.resumeAsked.state,
              ...(s.resumeAsked.detail ? { detail: s.resumeAsked.detail } : {}),
            },
          }
        : {}),
    });
  }

  /** Sends the session's context size when it changed (every couple of minutes while the shift runs). */
  private reportContext(s: ActiveShift): void {
    if (!s.runtimeSessionId) return;
    const contextTokens = s.session?.contextTokens?.() ?? 0;
    if (contextTokens <= 0 || contextTokens === s.lastContextSent) return;
    s.lastContextSent = contextTokens;
    this.sessions.updateContext(s.runtimeSessionId, contextTokens);
    this.deps.transport.send('shift.session', {
      shiftId: s.msg.shiftId,
      runtimeSessionId: s.runtimeSessionId,
      contextTokens,
    });
  }

  /** Cumulative usage of the running session every few seconds, for the organization key's monthly cap (best effort). */
  private reportLiveUsage(s: ActiveShift): void {
    if (!this.deps.liveUsage?.() || !s.session) return;
    const now = Date.now();
    if (now - (s.usageSentAt ?? 0) < 5000) return;
    const u = s.session.usage();
    if (!u || u.inputTokens + u.outputTokens + u.cacheReadTokens + u.cacheWriteTokens <= 0) return;
    s.usageSentAt = now;
    this.deps.transport.send('run.usage', { kind: 'shift', id: s.msg.shiftId, usage: u });
  }

  /**
   * GWP-159: a DevOps shift's preparation after the accept, before the agent: the conflict's scratch clone (when one is
   * planned) and the card worktree snapshot of the fence. A clone that cannot be made ends the shift as rejected with
   * today's reason and message; the shift end removes whatever part of the clone was made. False: the shift ended.
   */
  private async prepareDevopsShift(
    s: ActiveShift,
    planned: { dir: string; requestDir: string } | null,
  ): Promise<boolean> {
    const t0 = Date.now();
    let clone: number | 'none' | { failedAfterMs: number } = 'none';
    if (planned && s.conflictFf && !s.scratchClone) {
      // from here on the shift end removes it, whatever happens (a partial clone included)
      s.scratchCloneDir = planned.dir;
      const make = this.deps.makeScratchClone ?? makeScratchClone;
      try {
        s.scratchClone = await make({
          mainRepo: s.conflictFf.target.repoPath,
          requestDir: planned.requestDir,
          branch: s.conflictFf.target.branch,
          identity: s.identity ?? null,
          timeoutMs: this.deps.scratchCloneTimeoutMs ?? SCRATCH_CLONE_TIMEOUT_MS,
        });
        clone = Date.now() - t0;
      } catch (err) {
        this.log.warn(devopsPrepareLine(s.msg, { failedAfterMs: Date.now() - t0 }, null));
        this.reject(
          s.msg.shiftId,
          'internal',
          `the scratch clone for the conflict could not be made: ${String(err)}`,
        );
        return false;
      }
    }
    // the card worktrees as they are now: what this shift changes there is refused and reverted (finding 2)
    // the window opens before the snapshot: a runner removal that runs while it is taken is still the runner's
    const t1 = Date.now();
    const before = await snapshotCardWorktrees(this.deps.paths.worktrees);
    s.cardFence = { before, startedAtMs: t1 };
    this.log.info(devopsPrepareLine(s.msg, clone, Date.now() - t1));
    return true;
  }

  /**
   * Fills the card worktree's uninitialised submodules at their pinned commits (never throws, never fails the shift).
   * The outcome becomes the `submodules` step of the worktree preparation; each failure is logged and told to the owner
   * with the submodule's path and git's error, credentials redacted.
   */
  private async fillWorktreeSubmodules(s: ActiveShift): Promise<void> {
    const wt = s.worktree;
    if (!wt || !existsSync(join(wt.path, '.gitmodules'))) return;
    this.addProgress(s, 'status', 'filling the submodules');
    this.flushProgress(s);
    const started = Date.now();
    const fill = this.deps.initWorktreeSubmodules ?? initWorktreeSubmodules;
    let fills: Awaited<ReturnType<typeof initWorktreeSubmodules>>;
    const auth = this.shiftAuth(s.msg);
    const retry = this.deps.submoduleHttpsRetry;
    try {
      fills = await fill(wt.path, {
        findRepo: this.deps.findRepo,
        ...(auth ? { auth } : {}),
        ...(auth && retry ? { httpsRetry: (url: string) => retry(url, auth) } : {}),
      });
    } catch (err) {
      fills = [{ name: '', path: '', status: 'failed', detail: redactGitError(String(err)) }];
    }
    const ms = Date.now() - started;
    if (fills.length === 0) return;
    for (const f of fills.filter((x) => x.status === 'failed')) {
      const what = f.path || f.name || 'submodules';
      this.log.warn(
        `could not fill the submodule ${f.name || what} of ${s.msg.shiftId}: ${f.detail ?? 'failed'}`,
      );
      this.addProgress(s, 'status', `the submodule ${what} could not be filled: ${f.detail ?? 'failed'}`);
    }
    s.submodulesStep = submodulesStepOf(fills, ms);
    this.flushProgress(s);
  }

  /** Prepares the card worktree this shift just added (never throws; a failure is recorded and told to the agent). */
  private async prepareNewWorktree(
    s: ActiveShift,
    projectPath: string | undefined,
    why?: string,
    budgetMs?: number,
  ): Promise<void> {
    const wt = s.worktree;
    if (!wt) return;
    s.prepAbort = new AbortController();
    this.addProgress(
      s,
      'status',
      why
        ? `preparing the worktree's dependencies ${why}`
        : 'preparing the new worktree (submodules, dependencies)',
    );
    this.flushProgress(s); // the owner sees it now, not after the session started
    const runs = this.deps.runs;
    const shiftKey = s.msg.shiftId.slice(0, 8);
    const prep = this.deps.prepareWorktree ?? prepareWorktree;
    try {
      s.worktreePrep = await prep({
        worktree: wt.path,
        ...(projectPath ? { projectPath } : {}),
        ...(runs
          ? {
              launch: (argv: string[], key: string) =>
                runs.checkLaunch({ key: `${shiftKey}-${key}`, worktree: wt.path, argv, network: 'none' }),
            }
          : {}),
        platform: process.platform as Platform,
        signal: s.prepAbort.signal,
        trustLockfile: this.deps.config.prepTrustLockfile !== false,
        ...(budgetMs !== undefined ? { budgetMs } : {}),
        ...(s.submodulesStep ? { submodules: s.submodulesStep } : {}),
      });
    } catch (err) {
      s.worktreePrep = {
        ok: false,
        steps: [{ name: 'prepare', status: 'failed', detail: String(err).slice(0, 400), ms: 0 }],
      };
    } finally {
      s.prepAbort = undefined;
    }
    const r = s.worktreePrep;
    if (r.steps.length === 0) return;
    const secs = Math.round(r.steps.reduce((a, x) => a + x.ms, 0) / 1000);
    const failed = r.steps.filter((x) => x.status === 'failed');
    if (failed.length) {
      const what = failed.map((x) => `${x.name}: ${x.detail ?? 'failed'}`).join('; ');
      this.addProgress(s, 'status', `the worktree was not fully prepared (${what})`);
      this.log.warn(`worktree preparation of ${s.msg.shiftId} failed: ${what}`);
    } else {
      this.addProgress(
        s,
        'status',
        `worktree prepared in ${secs}s (${r.steps.map((x) => x.name).join(', ')})`,
      );
    }
    this.flushProgress(s);
  }

  /**
   * Builds the card worktree for E2E when its build inputs changed since the last build (see `toolchain/worktree-build.ts`).
   * False: the shift was rejected (`worktree_failed`) and must not start.
   */
  private async ensureE2eBuild(s: ActiveShift): Promise<boolean> {
    const wt = s.worktree;
    if (!wt) return true;
    const msg = s.msg;
    s.prepAbort = new AbortController();
    const runs = this.deps.runs;
    const shiftKey = msg.shiftId.slice(0, 8);
    const ensure = this.deps.ensureWorktreeBuild ?? ensureWorktreeBuild;
    const short = (c: string) => c.slice(0, 7);
    let outcome: Awaited<ReturnType<typeof ensureWorktreeBuild>>;
    try {
      outcome = await ensure({
        worktree: wt.path,
        ...(msg.brief.project.projectPath ? { projectPath: msg.brief.project.projectPath } : {}),
        e2eGlobs: msg.brief.project.e2eGlobs,
        stampDir: this.deps.paths.worktreeBuilds,
        fresh: !!wt.added,
        installed: !!s.worktreePrep?.steps.some((x) => x.status === 'done' && /install/.test(x.name)),
        ...(runs
          ? {
              launch: (argv: string[], key: string) =>
                runs.checkLaunch({ key: `${shiftKey}-${key}`, worktree: wt.path, argv, network: 'none' }),
            }
          : {}),
        platform: process.platform as Platform,
        budgetMs: (this.deps.config.e2eBuildTimeoutMin ?? 15) * 60_000,
        signal: s.prepAbort.signal,
        trustLockfile: this.deps.config.prepTrustLockfile !== false,
        onStart: (command, install) => {
          this.addProgress(
            s,
            'status',
            `Building the worktree for E2E (${command})${install ? ', installing dependencies first' : ''}...`,
          );
          this.flushProgress(s); // the build takes minutes: say so now
        },
      });
    } catch (err) {
      outcome = {
        state: 'failed',
        step: 'build',
        detail: String(err).slice(0, 400),
        command: 'build',
        prep: { ok: false, steps: [] },
      };
    } finally {
      s.prepAbort = undefined;
    }
    if (outcome.state === 'no_build') return true;
    if (outcome.state === 'up_to_date') {
      this.addProgress(s, 'status', `Build up to date at ${short(outcome.commit)}`);
      this.flushProgress(s);
      return true;
    }
    // what the build did joins the preparation the tester is told about
    const merged = [...(s.worktreePrep?.steps ?? []), ...outcome.prep.steps];
    s.worktreePrep = { ok: !merged.some((x) => x.status === 'failed'), steps: merged };
    if (outcome.state === 'built') {
      this.addProgress(
        s,
        'status',
        `Built the worktree for E2E at ${short(outcome.commit)} in ${Math.round(outcome.ms / 1000)}s (${outcome.command})`,
      );
      this.flushProgress(s);
      return true;
    }
    if (outcome.state === 'not_run') {
      this.log.warn(`E2E build of ${msg.shiftId} did not run: ${outcome.detail}`);
      this.addProgress(
        s,
        'status',
        `The E2E build did not run: ${outcome.detail}; built outputs may be missing or stale`,
      );
      this.flushProgress(s);
      return true;
    }
    const what = `${outcome.step}: ${outcome.detail}`;
    this.log.warn(`E2E build of ${msg.shiftId} failed: ${what}`);
    this.addProgress(s, 'status', `The worktree build for E2E failed (${what})`.slice(0, 480));
    this.flushProgress(s);
    this.reject(
      msg.shiftId,
      'worktree_failed',
      `the worktree build for E2E failed (worktree preparation, not a test result): ${what}`,
    );
    return false;
  }

  private addProgress(s: ActiveShift, kind: 'text' | 'tool' | 'status', text: string): void {
    s.progress.push({ at: new Date().toISOString(), kind, text: text.slice(0, 500) });
  }

  private flushProgress(s: ActiveShift): void {
    this.reportLiveUsage(s);
    if (s.progress.length === 0) return;
    const items = s.progress.splice(0, s.progress.length);
    this.deps.transport.send('shift.progress', { shiftId: s.msg.shiftId, items });
  }

  /** Not the CEO's and not the DevOps engineer's shifts: they hold wider powers and never delegate. */
  private scriptGate(shiftId: string) {
    return makePackScriptGate((id, m, p) => this.deps.rpc(id, m, p), shiftId);
  }

  private mayDelegate(msg: ShiftStartMsg): boolean {
    return msg.kind !== 'ceo' && msg.kind !== 'devops' && !msg.agent.isDevops && msg.agent.roleKey !== 'ceo';
  }

  /** The shift as the caller of a delegate: its permissions are the ceiling of every child, its worktree is shared with a working one. */
  private delegateCaller(s: ActiveShift): DelegateCaller {
    const work = s.delegateWork;
    return {
      id: s.msg.shiftId,
      runtime: s.msg.agent.runtime,
      ...(s.msg.brief?.project?.id ? { projectId: s.msg.brief.project.id } : {}),
      ...(s.msg.orgId ? { orgId: s.msg.orgId } : {}),
      viewer: { agentId: s.msg.agent.agentId },
      permissions: s.msg.agent.permissions,
      delegation: s.msg.delegation,
      ...(s.msg.agent.packScriptsGated ? { packScriptsGated: true } : {}),
      ...(work
        ? {
            work: {
              ...work,
              env: {
                ...(s.env?.AOM_WORKDIR ? { AOM_WORKDIR: s.env.AOM_WORKDIR } : {}),
                ...(s.env?.PATH ? { PATH: s.env.PATH } : {}),
              },
            },
            ...(s.identity ? { identity: { name: s.identity.name, email: s.identity.email } } : {}),
          }
        : {}),
      ...(s.sandbox ? { agentTmp: s.sandbox.tmp } : {}),
    };
  }

  /**
   * GWP-519: the one outer rule: why this DevOps agent cannot work outside the inner box (its runtime or backend, or the guard
   * shell its runtime needs cannot run on this computer: the adapter's probe, fail closed), or null when a yes runs it in the
   * outer safety box. The same rule the runner applies before it holds anything.
   */
  private outerProblemOf(msg: ShiftStartMsg): string | null {
    const adapter = this.deps.adapters.get(msg.agent.runtime);
    return devopsOuterProblem(
      msg,
      adapter?.guardShellMissing?.() ?? null,
      adapter?.devopsEnvironment?.() ?? {},
    );
  }

  /** GWP-563: a read-only scan the runner runs in its inner box (opencode); never for Claude Code. */
  private scanInBox(msg: ShiftStartMsg): boolean {
    return (
      msg.kind === 'devops' &&
      msg.agent.isDevops === true &&
      isReadOnlyScan(msg) &&
      devopsScanInBox(msg.agent.runtime)
    );
  }

  /** GWP-519: what the agent's runtime's outer box cannot provide yet (opencode: Docker, the tool-folder write). */
  private outerBoxLacksOf(msg: ShiftStartMsg): { docker?: string; toolWrite?: string } {
    return this.deps.adapters.get(msg.agent.runtime)?.outerBoxLacks?.() ?? {};
  }

  /** The tool folder an outer run may write: this computer's (the tick), unless the runtime's outer box cannot write it. */
  private outerToolchainWrite(msg: ShiftStartMsg): import('../adapters/types.ts').ToolchainWrite | null {
    if (this.outerBoxLacksOf(msg).toolWrite) return null;
    return this.deps.toolchainWrite?.() ?? null;
  }

  /** `aom toolchain ensure <tool>` of a DevOps shift (in the box, or outside it): the runner's recipe of one tool. */
  private async toolchainEnsureRpc(s: ActiveShift, params: IpcRpcRequest['params']): Promise<IpcRpcResponse> {
    const tool = typeof params.tool === 'string' ? params.tool.trim() : '';
    if (!/^[a-z0-9][a-z0-9._-]{0,60}$/.test(tool))
      return { ok: false, error: 'usage: aom toolchain ensure <tool>' } as IpcRpcResponse;
    return this.deps.toolchainEnsure
      ? this.deps.toolchainEnsure(s.msg, tool)
      : ({ ok: false, error: boxRefusal('toolchain ensure', this.outerProblemOf(s.msg)) } as IpcRpcResponse);
  }

  /**
   * `aom fetch-pinned` of a builder or DevOps shift (in the box too). The result always carries `ok:true` and the body, so the
   * CLI can return the body's exit code. Every call is logged on the card and in `logs/fetch-pinned.jsonl`.
   */
  private async fetchPinnedRpc(s: ActiveShift, params: IpcRpcRequest['params']): Promise<IpcRpcResponse> {
    const { msg } = s;
    if (!mayFetchPinned(msg))
      return { ok: false, error: '`aom fetch-pinned` is for builder and DevOps shifts' } as IpcRpcResponse;
    if (!this.deps.fetchPinned)
      return {
        ok: false,
        error: '`aom fetch-pinned` is not available on this Guildwise app',
      } as IpcRpcResponse;
    const outDirs = [s.sandbox?.tmp, s.sandbox?.scratch].filter((d): d is string => typeof d === 'string');
    const body = await this.deps.fetchPinned(msg, params, { outDirs });
    const url = body.file.url;
    const verification = body.ok && body.status === 'verified' ? body.verification : undefined;
    const key = body.ok ? verification?.key : body.key;
    const keyText = key ? `${key.name} (${key.fingerprint ?? key.keyId ?? ''})` : 'no key';
    const note = fetchNote(body);
    const twoSource = body.status === 'sources_agree' || !body.ok ? body.twoSource : undefined;
    try {
      appendFileSync(
        join(this.deps.paths.logs, 'fetch-pinned.jsonl'),
        `${JSON.stringify({
          ts: new Date().toISOString(),
          shiftId: msg.shiftId,
          card: msg.kind === 'devops' ? undefined : msg.brief?.card?.ref,
          url,
          signature: verification ? (verification.signatureUrl ?? verification.checksumUrl) : undefined,
          ...(twoSource ? { mirror: twoSource.sources[1].url, twoSource } : {}),
          key: key ? keyText : undefined,
          status: body.status,
          sha256: body.ok ? body.file.sha256 : undefined,
          size: body.ok ? body.file.size : undefined,
        })}\n`,
        { mode: 0o600 },
      );
    } catch (err) {
      this.log.warn(
        `could not write logs/fetch-pinned.jsonl: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    try {
      if (msg.kind === 'devops') await this.deps.rpc(msg.shiftId, 'card.comment', { note });
      else await this.submit(s, { kind: 'comment', note });
    } catch (err) {
      this.log.warn(`could not post the fetch note: ${err instanceof Error ? err.message : String(err)}`);
    }
    return { ok: true, result: body } as IpcRpcResponse;
  }

  /** Refuses a verb outside the consultation allowlist and has the server record the refusal on the consultation. */
  private async refuseInConsult(s: ActiveShift, method: string): Promise<IpcRpcResponse> {
    const error = consultRefusalText(method);
    try {
      await this.deps.rpc(s.msg.shiftId, 'consult.refusal', { rule: 'rpc', detail: error });
    } catch (err) {
      this.log.warn(`could not record the refusal: ${err instanceof Error ? err.message : String(err)}`);
    }
    return { ok: false, error } as IpcRpcResponse;
  }

  /** The persisted records (`active-shifts/<id>.json`) of shifts that are not in the active list. */
  private strayRecords(): Map<string, PersistedShift> {
    const out = new Map<string, PersistedShift>();
    let files: string[] = [];
    try {
      files = readdirSync(this.deps.paths.activeShifts).filter((f) => f.endsWith('.json'));
    } catch {
      return out;
    }
    for (const f of files) {
      const id = f.slice(0, -5);
      if (this.active.has(id)) continue;
      try {
        out.set(
          id,
          JSON.parse(readFileSync(join(this.deps.paths.activeShifts, f), 'utf8')) as PersistedShift,
        );
      } catch {
        // unreadable: not a record this action can prove anything about
      }
    }
    return out;
  }

  /** GWP-598: what `clear-stopped-shift` and `restart-check` need from the supervisor. */
  private shiftControl(): ShiftControl {
    const linux = process.platform === 'linux';
    const evidence = (shiftId: string): StopEvidence => {
      const s = this.active.get(shiftId);
      const rec = s ? undefined : this.strayRecords().get(shiftId);
      const msg = s?.msg ?? rec?.msg;
      if (!msg) return { stopped: false, why: `the Guildwise app holds no shift ${shiftId}` };
      const leftovers: string[] = [];
      if (s) leftovers.push('active entry');
      if (existsSync(join(this.deps.paths.activeShifts, `${shiftId}.json`)))
        leftovers.push('persisted record');
      if (s?.worktree && worktreeHolders(s.worktree.path).includes(shiftId)) leftovers.push('worktree hold');
      if (s?.releaseCardBarrier) leftovers.push('card barrier hold');
      if (s?.checkAbort || s?.prepAbort) leftovers.push('work of the Guildwise app');
      if (s?.credential || s?.token) leftovers.push('shift credential');
      const outbox = this.deps.outbox
        .list()
        .some((e) => e.type === 'shift.report' && e.frame.shiftId === shiftId);
      const envFile = s?.credential?.file;
      return stopEvidenceOf(
        {
          shiftId,
          kind: msg.kind,
          ...(msg.brief?.card?.ref ? { cardRef: msg.brief.card.ref } : {}),
          ...(msg.brief?.project?.key ? { projectKey: msg.brief.project.key } : {}),
          inActive: !!s,
          ...(s ? { startedAt: s.startedAt.getTime() } : {}),
          hasSession: !!s?.session,
          ...(s?.streamEndedAt !== undefined ? { streamEndedAt: s.streamEndedAt } : {}),
          reportPending: s?.reportState === 'pending' || (s?.pendingReports.size ?? 0) > 0 || outbox,
          delegates: this.delegates.runningOf(shiftId),
          leftovers,
          record: {
            shiftId,
            cardRef: msg.brief?.card?.ref,
            agentId: msg.agent.agentId,
            worktree: s?.worktree?.path,
            startedAt: s?.startedAt.toISOString(),
            streamEndedAt: s?.streamEndedAt,
            reportState: s?.reportState,
            stopReason: s?.stopReason,
            checksRunning: !!s?.checkAbort,
            ...(rec ? { persisted: rec } : {}),
          },
        },
        linux ? shiftProcessPids(shiftId, envFile ? dirname(envFile) : undefined) : null,
        Date.now(),
      );
    };
    return {
      stoppedShifts: (cardRef) => {
        const ids = new Set<string>();
        for (const a of this.active.values())
          if (a.msg.kind === 'card' && a.msg.brief?.card?.ref === cardRef) ids.add(a.msg.shiftId);
        for (const [id, rec] of this.strayRecords())
          if (rec.msg.kind === 'card' && rec.msg.brief?.card?.ref === cardRef) ids.add(id);
        return [...ids].filter((id) => evidence(id).stopped);
      },
      stopEvidence: evidence,
      clearStopped: (shiftId) => {
        // the check and the clear run with no await between them
        const ev = evidence(shiftId);
        if (!ev.stopped) return { running: ev.why };
        const cleared: string[] = [];
        const s = this.active.get(shiftId);
        if (s) {
          s.prepAbort?.abort();
          if (s.checkAbort) cleared.push('work of the Guildwise app');
          for (const [id, cb] of s.pendingReports) {
            s.pendingReports.delete(id);
            cb({ accepted: false, error: 'claim lost: cleared by DevOps' } as unknown as ReportVerdict);
          }
          s.cleared = true;
          if (s.credential || s.token) cleared.push('shift credential');
          if (s.releaseWorktree) cleared.push('worktree hold');
          if (s.releaseCardBarrier) cleared.push('card barrier hold');
          cleared.push('active entry');
          // its synchronous part (the aborts, revokes and releases) runs now; the rest follows off the request
          void (s.teardown?.() ?? Promise.resolve()).catch((err) =>
            this.log.error(`shift ${shiftId}: teardown after the clear failed`, err),
          );
          this.active.delete(shiftId);
        }
        if (existsSync(join(this.deps.paths.activeShifts, `${shiftId}.json`)))
          cleared.push('persisted record');
        this.forget(shiftId);
        if (dropWorktreeHolder(shiftId).length && !cleared.includes('worktree hold'))
          cleared.push('worktree hold');
        if (this.cardBarrier.drop(shiftId) && !cleared.includes('card barrier hold'))
          cleared.push('card barrier hold');
        this.log.info(`shift ${shiftId} cleared by DevOps: ${cleared.join(', ')}`);
        return { cleared };
      },
      installRunning: (dir) => installRunning(dir),
      runRepairCheck: async (input) => {
        const runs = this.deps.runs;
        if (!runs)
          return { status: 'error', summary: 'no check private space on this Guildwise app', durationMs: 0 };
        const key = `repair-${input.headSha.slice(0, 8)}`;
        const tmps: string[] = [];
        try {
          return await runRepairCheckWith(input, {
            launch: async (worktree, argv, k) => {
              const l = await runs.checkLaunch({
                key: `${key}-${k}`,
                worktree,
                argv,
                network: 'none',
                minimalHostEnv: true,
              });
              tmps.push(l.tmp);
              return l;
            },
          });
        } finally {
          for (const t of tmps) rmSync(t, { recursive: true, force: true });
        }
      },
    };
  }

  /**
   * GWP-597 `aom repair <action>`: a named repair of the DevOps request's own card (worktree and branch). The runner checks,
   * backs up, acts, audits and reports; the card fence is checked first and restarted after the repair.
   */
  private async repairRpc(s: ActiveShift, params: IpcRpcRequest['params']): Promise<IpcRpcResponse> {
    const { msg } = s;
    const result = await repairRpc(
      {
        msg,
        dataDir: this.deps.paths.root,
        worktreesRoot: this.deps.paths.worktrees,
        policyRoot: localPolicyDir(),
        ledger: this.ledger,
        readOnlyScan: isReadOnlyScan(msg),
        cardShiftActive: (ref, except) =>
          [...this.active.values()].some(
            (a) =>
              a !== s &&
              a.msg.kind !== 'devops' &&
              a.msg.brief?.card?.ref === ref &&
              !except?.has(a.msg.shiftId),
          ),
        shifts: this.shiftControl(),
        ...(this.deps.runs
          ? {
              install: prepareInstallRunner({
                launch: (worktree, argv, key) =>
                  (this.deps.runs as NonNullable<typeof this.deps.runs>).checkLaunch({
                    key: `repair-${msg.shiftId.slice(0, 8)}-${key}`,
                    worktree,
                    argv,
                    network: 'none',
                  }),
                platform: process.platform as Platform,
                trustLockfile: this.deps.config.prepTrustLockfile !== false,
                budgetMs: REINSTALL_BUDGET_MS,
              }),
            }
          : {}),
        fenceCheck: () => this.checkCardFence(s),
        fenceRefresh: async () => {
          if (!s.cardFence) return;
          s.cardFence.before = await snapshotCardWorktrees(this.deps.paths.worktrees);
          s.cardFence.startedAtMs = Date.now() + 1;
        },
        ...(this.deps.serverTakesRepair?.() === true
          ? {
              sendAudit: (entry: Record<string, unknown>) => {
                const full = { at: new Date().toISOString(), ...entry };
                try {
                  appendFileSync(
                    join(this.deps.paths.logs, 'devops-audit.jsonl'),
                    `${JSON.stringify(full)}\n`,
                    {
                      mode: 0o600,
                    },
                  );
                } catch {}
                void this.deps.transport.send('devops.audit', { entries: [full] });
              },
            }
          : {}),
        comment: async (note) => {
          if (msg.kind === 'devops' && msg.devops?.card)
            await this.deps.rpc(msg.shiftId, 'card.comment', { note });
        },
      },
      params ?? {},
    );
    return { ok: true, result } as IpcRpcResponse;
  }

  /**
   * Owner's Card 71: Ada's repair, from the server's `repair.run` command (not a shift). Any running shift of the card, a
   * DevOps shift included, refuses it, so it never races DevOps. The audit goes the same way as a DevOps repair's.
   */
  async adaRepair(p: RepairRunPayload, permitted: (orgId: string) => boolean): Promise<RepairResult> {
    return adaRepairCommand(
      {
        dataDir: this.deps.paths.root,
        worktreesRoot: this.deps.paths.worktrees,
        policyRoot: localPolicyDir(),
        protectedBranches: [],
        ledger: this.ledger,
        anyCardShift: (ref) =>
          [...this.active.values()].some(
            (a) => a.msg.brief?.card?.ref === ref || a.msg.devops?.card?.ref === ref,
          ),
        permitted,
        ...(this.deps.serverTakesRepair?.() === true
          ? {
              sendAudit: (entry: Record<string, unknown>) => {
                const full = { at: new Date().toISOString(), ...entry };
                try {
                  appendFileSync(
                    join(this.deps.paths.logs, 'devops-audit.jsonl'),
                    `${JSON.stringify(full)}\n`,
                    {
                      mode: 0o600,
                    },
                  );
                } catch {}
                void this.deps.transport.send('devops.audit', { entries: [full] });
              },
            }
          : {}),
      },
      p,
    );
  }

  private handlerFor(s: ActiveShift): ShiftIpcHandler {
    return {
      report: async (req: IpcReportRequest) => this.submit(s, req.report),
      rpc: async (req: IpcRpcRequest) => {
        // A consult shift is read-only (GWP-614): only the consultation allowlist is served, before anything else; a
        // refused verb is recorded on the consultation by the server.
        if (s.msg.kind === 'consult' && !isConsultRpc(req.method)) return this.refuseInConsult(s, req.method);
        // A consultation question or reply leaves with registered secrets masked, like the consult answers.
        if (req.method === 'consult.ask' || req.method === 'consult.reply') req = redactConsultParams(req);
        // GWP-652: `aom file` reads inside the box; the runner only says which folders, and only to the session that may
        if (req.method === 'file.roots')
          return s.session?.inBoxReadRoots?.length
            ? ({ ok: true, result: { roots: s.session.inBoxReadRoots } } as IpcRpcResponse)
            : ({ ok: false, error: FILE_ROOTS_UNAVAILABLE } as IpcRpcResponse);
        // a read-only scan never changes the machine under the maintenance permission: its change verbs (benchmark start,
        // tool folder restore) are refused here, before the permission is looked up, so no grant can open them. The read
        // verbs (benchmark status, restore points) take the path below as today.
        if (isReadOnlyScan(s.msg) && isMaintenanceChangeRpc(req.method))
          return this.refuseMaintenanceInScan(s, req.method);
        // the maintenance permission: answered by the runner only for a DevOps shift of an organization that has it on
        // for the verb's kind; otherwise the verb falls through untouched (the box refusal, or the server), as today
        if (
          isMaintenanceRpc(req.method) &&
          s.msg.kind === 'devops' &&
          s.msg.agent.isDevops === true &&
          s.msg.orgId &&
          this.deps.maintenance?.allowed(s.msg.orgId, req.method) === true
        )
          return this.deps.maintenance.handle(
            {
              shiftId: s.msg.shiftId,
              orgId: s.msg.orgId,
              requestId: s.msg.devops?.requestId ?? '',
              remoteNormalized: s.msg.devops?.card?.remoteUrlNormalized ?? '',
              workingBranch: s.msg.devops?.card?.workingBranch ?? null,
              requestDir:
                s.sandbox && s.msg.devops?.requestId
                  ? devopsRequestDir(s.sandbox.root, s.msg.devops.requestId)
                  : null,
            },
            req.method,
            req.params ?? {},
          );
        // `aom shift context`: the shift's own `# This shift` notes, read-only, answered here for every kind of shift
        // (box, scan and consult too): the text was already given to this session in its first message
        if (req.method === SHIFT_CONTEXT_RPC)
          return { ok: true, result: { text: s.shiftContext ?? '' } } as IpcRpcResponse;
        // GWP-597: `aom repair` is answered by the runner itself (also in the box and in a scan: the service lets a scan
        // reach only `list` and dry-runs, and refuses every caller that is not a DevOps shift)
        if (req.method === REPAIR_RPC) return this.repairRpc(s, req.params);
        if (req.method === REPAIR_STATUS_RPC)
          return { ok: true, result: repairStatusRpc(req.params ?? {}) } as IpcRpcResponse;
        // T3: a read-only scan reaches only its read-only verbs, whatever its shell managed to run.
        if (isReadOnlyScan(s.msg) && !SCAN_RPC_ALLOWED.has(req.method))
          return { ok: false, error: scanRpcRefusal(req.method) } as IpcRpcResponse;
        // The maintenance permission's verbs are answered by the runner, which checks the permission first (also in the
        // box: the runner, not the session, decides what is removed or run). The scope query is the runner's own.
        if (req.method === 'maintenance.containers') return this.maintenanceContainersRpc(s, req.params);
        if (req.method === 'maintenance.ci_rerun') return this.maintenanceCiRerunRpc(s, req.params);
        if (req.method === 'maintenance.container_scope')
          return { ok: false, error: 'only the Guildwise app asks this' } as IpcRpcResponse;
        // quiet-approvals [B1]: inside the box only builder-equivalent verbs, beside T3's scan allowlist (fail closed)
        if (s.devopsMode === 'box') {
          if (!insideBoxRpc(req.method))
            return { ok: false, error: boxRefusal(req.method, this.outerProblemOf(s.msg)) } as IpcRpcResponse;
          if (req.method === 'devops.outside') {
            if (s.recheckOnly)
              return {
                ok: false,
                error:
                  'This session only re-checks the request: report `aom devops-not-needed` or `aom devops-still-needed`.',
              } as IpcRpcResponse;
            return this.devopsOutside(s, req.params);
          }
          if (req.method === 'devops.still_needed') return this.devopsStillNeeded(s, req.params);
          if (req.method === 'toolchain.ensure') return this.toolchainEnsureRpc(s, req.params);
        } else if (req.method === 'toolchain.ensure' && s.devopsMode === 'outside')
          // card 22: an outside run uses the same signed, checksum-verified recipe (never a hand-built toolchain)
          return this.toolchainEnsureRpc(s, req.params);
        else if (req.method === 'devops.outside' && s.devopsMode === 'outside')
          // gate-fixes-1 F3: the old refusal was right, its text was not (a shift read it as "ask again")
          return { ok: false, error: DEVOPS_ALREADY_OUTSIDE } as IpcRpcResponse;
        else if (req.method === 'devops.still_needed')
          return {
            ok: true,
            result: { message: 'Only a re-check session uses this; carry on with the request.' },
          };
        else if (req.method === 'devops.outside' || req.method === 'toolchain.ensure')
          return {
            ok: false,
            error: `\`${req.method}\` is only for a DevOps shift inside the box`,
          } as IpcRpcResponse;
        if (req.method === 'fetch.pinned') return this.fetchPinnedRpc(s, req.params);
        if (req.method === 'skill.show' || req.method === 'skill.list')
          return skillRpc(
            this.deps.capabilities,
            req.method,
            req.params,
            s.msg.brief?.project?.id,
            s.msg.orgId,
            { agentId: s.msg.agent.agentId },
            s.msg.agent.packScriptsGated ? this.scriptGate(s.msg.shiftId) : undefined,
          );
        // `aom delegate`: a sub-task for a granted target. Not for the CEO's and the DevOps engineer's shifts; the server decides
        // (and the runner only knows the targets it was told about at the start).
        if (req.method === DELEGATE_RPC) {
          if (!this.mayDelegate(s.msg))
            return { ok: false, error: '`aom delegate` is not available to this agent' };
          return this.delegates.run(this.delegateCaller(s), req.params);
        }
        // the `Agent` tool's guard hook (Claude Code native subagents)
        if (req.method === 'delegate.guard') {
          if (!this.mayDelegate(s.msg))
            return { ok: false, error: 'subagents are not available to this agent' };
          return this.delegates.guardNative(this.delegateCaller(s), req.params);
        }
        // The runner's own questions to the server about a delegate are not for the agent to ask.
        if (isDelegateServerRpc(req.method)) return { ok: false, error: `${req.method} is not available` };
        // `aom ceo ...` belongs to the CEO's own shifts (the server checks the agent again).
        // `aom ceo act file-doc`: the CEO's file is read here (her scratch and temp folders only), then staged and filed.
        if (req.method === 'ceo.file_doc') {
          if (!(s.msg.kind === 'ceo' && s.msg.agent.roleKey === 'ceo'))
            return { ok: false, error: 'not_ceo: only the CEO may use `aom ceo`' } as IpcRpcResponse;
          return this.ceoFileDoc(s, req.params);
        }
        if (req.method === 'ceo') {
          if (!(s.msg.kind === 'ceo' && s.msg.agent.roleKey === 'ceo'))
            return { ok: false, error: 'not_ceo: only the CEO may use `aom ceo`' } as IpcRpcResponse;
          // `aom ceo route`: read-only, answered here from the organization graph in the organization vault
          if (req.params.op === 'route') return this.orgRoute(s.msg.orgGraph, req.params);
          return this.deps.rpc(s.msg.shiftId, req.method, req.params);
        }
        // `aom runner restart` in a DevOps shift (design 5.6): the restart waits for this shift's end to be acknowledged.
        if (req.method === 'runner.restart') {
          if (s.msg.kind !== 'devops' || !this.deps.onRunnerRestart)
            return {
              ok: false,
              error: '`aom runner restart` is available in the CEO chat and in DevOps shifts only',
            };
          const reason = typeof req.params.reason === 'string' ? req.params.reason.slice(0, 500) : undefined;
          this.deps.onRunnerRestart(s.msg.shiftId, reason);
          return {
            ok: true,
            result: { message: 'Restart scheduled after this shift. Finish your work now.' },
          };
        }
        // A BA task reads a member card of the phase by ref (`aom card <REF>`): the server answers that.
        // A DevOps shift reads its request's card (`aom card show`) through the server, which serves only that card.
        if (req.method === 'card.get' && s.msg.kind === 'devops' && (req.params.ref || req.params.linked))
          return this.deps.rpc(s.msg.shiftId, req.method, req.params);
        if (s.msg.kind === 'ba_task' && s.msg.baTask?.batch && req.method.startsWith('source.'))
          return this.batchSource(s, req.method, req.params);
        if (s.msg.kind === 'ba_task' && s.msg.baTask?.batch && req.method === 'card.attach')
          return this.batchAttach(s, req.params);
        // `aom doc file`: any shift with a working directory, any stage (not an outcome, so no stage gate).
        if (req.method === 'doc.file') return this.docFile(s, req.params);
        // `aom checks rerun`: the next handoff runs every check again (not an outcome, so no stage gate)
        if (req.method === 'checks.rerun') return this.checksRerun(s);
        if (req.method === 'card.get' && s.msg.kind === 'ba_task' && req.params.ref)
          return this.deps.rpc(s.msg.shiftId, req.method, req.params);
        if (req.method === 'card.get')
          return { ok: true, result: cardPayload({ ...s.msg, brief: s.brief ?? s.msg.brief }) };
        // `aom graph ...`: answered here from the vault's graph, never by the server (the holdout arm gets none).
        if (req.method.startsWith('graph.')) {
          const g = this.deps.graph?.();
          if (!g)
            return {
              ok: false,
              error: 'the code graph is not available on this computer',
            } as IpcRpcResponse;
          const r = await g.rpc(req.method, req.params, s.msg.graph);
          if (r.ok)
            s.counter?.onGraphVerb(
              Buffer.byteLength(String((r.result as { text?: string } | undefined)?.text ?? '')),
            );
          return r;
        }
        // `aom maintenance vault-file` (DevOps, under the maintenance permission of this computer)
        if (req.method === 'maintenance.vault_file') return this.maintenanceVaultFile(s, req.params);
        // `aom recipe save` (DevOps): the workstation writes the drafted recipe into the project vault and reports its hash.
        if (req.method === 'recipe.save')
          return s.msg.kind === 'devops' && s.msg.agent.isDevops === true && this.deps.recipeSave
            ? this.recipeSave(s, req.params)
            : ({ ok: false, error: 'only the DevOps engineer saves a recipe' } as IpcRpcResponse);
        if (req.method === 'deploy.probe')
          return s.msg.kind === 'devops' && s.msg.agent.isDevops === true && this.deps.deployProbe
            ? this.deps.deployProbe(
                s.msg.shiftId,
                req.params,
                (s.msg.devops?.scan?.deploy?.targets ?? []).map((t) => ({ name: t.name, host: t.host })),
              )
            : ({ ok: false, error: 'only the DevOps engineer probes' } as IpcRpcResponse);
        if (req.method === 'card.attachments') return this.cardAttachments(s, req.params);
        if (req.method === 'card.e2e_change') return this.e2eChangeRpc(s, req.params);
        if (req.method === 'transcript.fetch') return this.transcriptFetch(s, req.params);
        if (req.method === DEVOPS_INSTALL_RPC) return this.devopsInstall(s, req.params);
        if (req.method === STARTER_ADD_RPC) return this.starterAddRpc(s, req.params);
        if (req.method === 'devops.audit') {
          // runner-bare-bin (S4): a boxed session's in-box refusals are its own word and are dropped below; the runner judges
          // each one again with the guard configuration it wrote and records its OWN verdict (the trusted record)
          if (s.boxed && s.msg.agent.isDevops === true) this.runnerRefusals(s, req.params);
          return recordDevopsAudit(inBoxAuditParams(req.params, s.msg.shiftId, s.boxed === true), {
            isDevops: s.msg.agent.isDevops === true,
            logFile: join(this.deps.paths.logs, 'devops-audit.jsonl'),
            send: (entries) => {
              // T10 (R4-S3): the guard's own refusals of this shift, by exact command. runner-bare-bin (S4): never from a box,
              // whose guard pipe a command in the box can forge (the runner judges a boxed switch itself, B5)
              if (!s.boxed)
                for (const e of entries)
                  if (e.decision === 'refused')
                    s.guardRefusals.set(e.command.trim().replace(/\s+/g, ' '), {
                      rule: e.rule,
                      ...(e.target ? { target: e.target } : {}),
                      ...(e.target && e.targetIsDir ? { targetIsDir: true } : {}),
                    });
              void this.deps.transport.send('devops.audit', { entries });
            },
            redact: redactCommand,
          });
        }
        if (req.method === 'browser') {
          if (!browserShift(s.msg) || !this.deps.browser)
            return {
              ok: false,
              error:
                '`aom browser` is for card shifts of roles that run browsers, on a computer whose Guildwise app provides it',
            };
          return this.deps.browser.rpc(s.msg.shiftId, req.params);
        }
        if (req.method.startsWith('run.')) return this.runRpc(s, req.method, req.params);
        // `aom test run`: named test files of the shift's own card through the merge-check service
        if (req.method === 'test.files') return this.testFilesRpc(s, req.params ?? {});
        if (req.method === 'test.files.status') {
          if (s.msg.kind !== 'card' || s.msg.agent.isDevops)
            return { ok: false, error: "only a card shift can run its card's tests" } as IpcRpcResponse;
          return this.deps.rpc(s.msg.shiftId, 'test.files.status', req.params ?? {});
        }
        if (req.method.startsWith('env.') || req.method === 'test.suite')
          return this.testerRpc(s, req.method, req.params);
        if (req.method.startsWith('toolchain.'))
          return toolchainRpc(
            this.deps.toolchains,
            req.method,
            req.params,
            s.msg.kind === 'devops' && s.msg.agent.isDevops === true,
          );
        if (req.method === 'test.services.up') {
          if (s.devopsMode !== 'outside' || !this.deps.testServicesUp || !s.sandbox || !s.msg.devops)
            return {
              ok: false,
              error: 'test services from a recipe start only in an approved DevOps request',
            };
          const rel = typeof req.params.recipe === 'string' ? req.params.recipe : '';
          const base = devopsRequestDir(s.sandbox.root, s.msg.devops.requestId);
          const file = resolve(base, rel);
          if (!rel || !underRoot(file, base))
            return { ok: false, error: 'the recipe must be a file in your working folder' };
          // REVIEW S1: the folder is box-writable: no link, no FIFO, a regular file of at most 64 KB
          const text = readBoxFile(file, base, 64 * 1024);
          if (typeof text !== 'string') return { ok: false, error: `${rel}: ${text.error}` };
          return this.deps.testServicesUp(s.msg, text);
        }
        if (
          (req.method === 'git.push' || req.method === 'git.fetch') &&
          s.msg.kind === 'devops' &&
          s.msg.agent.isDevops === true
        )
          return this.devopsGit(s, req.method, req.params);
        if (req.method === 'git.update_branch') return this.updateBranchGit(s, req.params);
        // the builder finishing the merge `aom git update-branch --resolve` left
        if (
          req.method === 'git.verify_merge' &&
          s.inShiftUpdate?.state === 'merging' &&
          !(s.msg.kind === 'card' && s.msg.brief.shift.stage.startsWith('investigate'))
        )
          return this.updateBranchGit(s, { mode: 'verify' });
        if (
          req.method === 'git.push' ||
          req.method === 'git.fetch' ||
          req.method === 'git.merge_main' ||
          req.method === 'git.verify_merge'
        )
          return this.architectGit(s, req.method, req.params);
        if (req.method === 'git.status' || req.method === 'git.connect') {
          if (s.msg.kind !== 'devops' || !s.msg.agent.isDevops || !this.deps.git)
            return { ok: false, error: 'only the DevOps engineer can use `aom git`' } as IpcRpcResponse;
          return this.deps.git.handle(req.method, req.params);
        }
        return this.deps.rpc(s.msg.shiftId, req.method, req.params);
      },
    };
  }

  private orgRoute(scope: OrgGraphScope | undefined, params: Record<string, unknown>): IpcRpcResponse {
    const q = typeof params.q === 'string' ? params.q : '';
    const drafts = params.drafts === true;
    const text = q.trim() || drafts ? this.deps.graph?.()?.route(scope, q, { drafts }) : null;
    return text
      ? { ok: true, result: { text } }
      : {
          ok: false,
          error:
            'the organization graph is not available on this computer (it is read where the organization vault is kept)',
        };
  }

  /**
   * Batch intake (#63): `aom source read|attachments|attachment` for the ticket of this shift, with the runner's own
   * ticket credentials (the sandbox has no network). Attachments are limited to that ticket.
   */
  private async batchSource(
    s: ActiveShift,
    method: string,
    params: Record<string, unknown>,
  ): Promise<IpcRpcResponse> {
    const batch = s.msg.baTask?.batch;
    const external = this.deps.external?.();
    if (!batch || !external) return { ok: false, error: 'this Guildwise app has no ticket adapters' };
    try {
      if (method === 'source.read') {
        const ref = String(params.ref ?? '').trim();
        if (!ref) return { ok: false, error: 'usage: aom source read --ref <KEY>' };
        return {
          ok: true,
          result: formatSource(
            await external.readText(ref, s.msg.trackerApp ? { app: s.msg.trackerApp } : undefined),
          ),
        };
      }
      if (!s.sandbox) return { ok: false, error: 'this shift has no workspace yet' };
      const deps = {
        jira: () => external.jira,
        scratch: s.sandbox.scratch,
        allowed: batch.system === 'jira' ? [batch.ticketKey.toUpperCase()] : [],
      };
      if (method === 'source.attachments')
        return { ok: true, result: await listJiraAttachments(deps, params.key) };
      if (method === 'source.attachment')
        return {
          ok: true,
          result: await downloadJiraAttachments(
            deps,
            params.key,
            typeof params.name === 'string' ? params.name : undefined,
            params.all === true,
          ),
        };
      return { ok: false, error: `${method} is not available in this task` };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /** `aom ceo act file-doc` in a CEO shift: a file of its scratch or temp folder, staged then filed under her policy. */
  private async ceoFileDoc(s: ActiveShift, params: Record<string, unknown>): Promise<IpcRpcResponse> {
    const http = this.deps.http;
    if (!http) return { ok: false, error: 'this Guildwise app cannot reach the server for files' };
    const sb = s.sandbox;
    if (!sb) return { ok: false, error: 'this shift has no working directory' };
    try {
      return {
        ok: true,
        result: await ceoFileDocument({
          req: ceoFileDocRequest(params),
          roots: [sb.scratch, sb.tmp],
          ceo: (p) => this.deps.rpc(s.msg.shiftId, 'ceo', p),
          http,
        }),
      };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /**
   * `aom recipe save`: a `maintenance` the caller sent is dropped (an agent can talk to the socket itself); the delivery
   * service gets the maintenance permission only when this computer has it on for the shift's organization.
   */
  private recipeSave(s: ActiveShift, params: Record<string, unknown>): Promise<IpcRpcResponse> {
    const { maintenance: _ignored, ...clean } = params;
    const orgId = s.msg.orgId;
    const m = this.deps.maintenance;
    const save = this.deps.recipeSave!;
    if (orgId && m && m.refusal(orgId, 'delivery.file.write') === null)
      return save(s.msg.shiftId, clean, maintenanceScope(m, orgId, 'delivery.file.write', s.msg.shiftId));
    return save(s.msg.shiftId, clean);
  }

  /** `aom maintenance vault-file`: a document at a fixed path of this organization's project vault, under the grant. */
  private async maintenanceVaultFile(
    s: ActiveShift,
    params: Record<string, unknown>,
  ): Promise<IpcRpcResponse> {
    if (s.msg.kind !== 'devops' || s.msg.agent.isDevops !== true)
      return { ok: false, error: 'only the DevOps engineer uses the maintenance permission' };
    const m = this.deps.maintenance;
    const http = this.deps.http;
    const orgId = s.msg.orgId;
    const roots = [s.worktree?.path, s.sandbox?.scratch].filter((x): x is string => !!x);
    // no permission wiring, no organization: off, with the same words
    if (!m || !orgId || !http || !m.withVault) return { ok: false, error: MAINTENANCE_WORDS.refusedVault };
    const withVault = m.withVault;
    try {
      return await maintenanceVaultFile(vaultFileRequest(params), {
        scope: maintenanceScope(m, orgId, 'vault.document.write', s.msg.shiftId),
        roots,
        rpc: (method, p) => this.deps.rpc(s.msg.shiftId, method, p),
        http,
        withVault,
      });
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /** `aom doc file`: a file of the shift's working directory becomes a document that waits for the owner's approval. */
  private async docFile(s: ActiveShift, params: Record<string, unknown>): Promise<IpcRpcResponse> {
    const http = this.deps.http;
    if (!http) return { ok: false, error: 'this Guildwise app cannot reach the server for files' };
    const workDir = s.worktree?.path ?? s.sandbox?.scratch;
    if (!workDir) return { ok: false, error: 'this shift has no working directory' };
    try {
      return {
        ok: true,
        result: await fileDocumentFromAgent({
          req: docFileRequest(params),
          workDir,
          rpc: (m, p) => this.deps.rpc(s.msg.shiftId, m, p),
          http,
        }),
      };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /** `aom card attach <path> --card <REF>` in a batch intake shift: the BA puts a downloaded file on a card it created. */
  private async batchAttach(s: ActiveShift, params: Record<string, unknown>): Promise<IpcRpcResponse> {
    const sb = s.sandbox;
    const http = this.deps.http;
    if (!sb || !http) return { ok: false, error: 'this Guildwise app cannot reach the server for files' };
    try {
      return {
        ok: true,
        result: await attachFileFromAgent({
          path: String(params.path ?? ''),
          ref: typeof params.ref === 'string' && params.ref ? params.ref : undefined,
          roots: [sb.scratch, sb.tmp],
          rpc: (m, p) => this.deps.rpc(s.msg.shiftId, m, p),
          http,
        }),
      };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /**
   * `aom run ...`: only the DevOps engineer of a `run` request, only for that request's environment (an `--env` for
   * another one is refused, and without `--env` the shift's own environment is meant).
   */
  private async runRpc(
    s: ActiveShift,
    method: string,
    params: Record<string, unknown>,
  ): Promise<IpcRpcResponse> {
    const run = s.msg.kind === 'devops' ? s.msg.devops?.run : undefined;
    if (!this.deps.runs)
      return { ok: false, error: 'running a branch is not available on this Guildwise app' };
    if (!run || s.msg.kind !== 'devops' || !s.msg.agent.isDevops || !s.msg.devops)
      return { ok: false, error: '`aom run` is only for the DevOps engineer of a "run this branch" request' };
    const asked = typeof params.env === 'string' && params.env ? params.env : run.envId;
    if (asked !== run.envId)
      return { ok: false, error: `this request works environment ${run.envId}, not ${asked}` };
    return this.deps.runs.rpc(run.envId, method, params, {
      requestId: s.msg.devops.requestId,
      declared: run.declared ?? [],
    });
  }

  /**
   * `aom env ...` and `aom test suite` of a tester (docs/design/run-and-integration-tests.md 4.4, 4.6): only the tester
   * of a card, only for the environment this shift was briefed with. The runner answers what it knows (state, ports,
   * logs, restart) and parses reports and logs; the server holds suites and results.
   */
  private async testerRpc(
    s: ActiveShift,
    method: string,
    params: Record<string, unknown>,
  ): Promise<IpcRpcResponse> {
    if (s.msg.kind !== 'card' || s.msg.agent.isDevops)
      return { ok: false, error: '`aom env` and `aom test suite` are for an agent working a card' };
    if (
      method === 'test.suite' &&
      typeof params.name === 'string' &&
      s.regressionUnits?.isUnitSuite(params.name)
    )
      return {
        ok: false,
        error: `"${params.name}" is a unit suite: the Guildwise app runs it on this card and reports the result itself. Do not run or report unit tests.`,
      };
    return testerRpc(
      {
        env: s.msg.brief.environment,
        runs: this.deps.runs,
        sandbox: s.sandbox,
        worktree: s.worktree?.path,
        commit: () => this.sourceCommit(s),
        rpc: (m, p) => this.deps.rpc(s.msg.shiftId, m, p),
        http: this.deps.http,
      },
      method,
      params,
    );
  }

  /**
   * `aom test run <file>...`: the runner checks each path at the committed head and the service's health, and forwards
   * only the files and the head; the server takes the card and the repository from the shift.
   */
  private async testFilesRpc(s: ActiveShift, params: Record<string, unknown>): Promise<IpcRpcResponse> {
    return (await testFilesRpc({
      kind: s.msg.kind,
      isDevops: s.msg.agent.isDevops === true,
      worktree: s.worktree?.path,
      params,
      git: (cwd, args) => git(cwd, args),
      health: () => new MergeCheckClient(mergeCheckSocket(this.deps.paths.root), 5_000).health(),
      forward: (p) => this.deps.rpc(s.msg.shiftId, 'test.files', p),
    })) as IpcRpcResponse;
  }

  /** The commit of the card's repository in the running environment (shown in the results table). */
  private sourceCommit(s: ActiveShift): string | undefined {
    const envId = s.msg.brief.environment?.envId;
    if (!envId || !this.deps.runs) return undefined;
    const view = this.deps.runs.testEnvironment(envId);
    const own = view?.sources.find((x) => x.repoId === s.msg.worktree?.repoId) ?? view?.sources[0];
    return own?.commit ?? undefined;
  }

  /**
   * `aom e2e-change`: the planner, the architect or a reviewer records a change to an existing E2E spec for the tester.
   * The runner checks the role and each path (E2E test content that exists at the checkout's HEAD; a new spec is the
   * tester's normal work), forwards only `paths` and `change` (never an agent-sent source) and lets the server record it.
   */
  private async e2eChangeRpc(s: ActiveShift, params: Record<string, unknown>): Promise<IpcRpcResponse> {
    const fail = (error: string): IpcRpcResponse => ({ ok: false, error });
    if (!(E2E_CHANGE_ROLES as readonly string[]).includes(s.msg.agent.roleKey))
      return fail('only the planner, the architect or a reviewer records an E2E change');
    const parsed = E2eChangeInputSchema.safeParse({ paths: params.paths, change: params.change });
    if (!parsed.success)
      return fail(
        `aom e2e-change needs --path <spec> (1 to 10) and --change "<what to change>": ${parsed.error.message}`,
      );
    const globs = s.msg.brief.project.e2eGlobs;
    const isE2e = builderE2eMatcher(globs);
    const checkout = s.worktree?.path ?? s.readOnlyCheckout?.path;
    if (!checkout)
      return fail('this shift has no checkout of the repository to check the spec paths against');
    const paths = [...new Set(parsed.data.paths.map((p) => p.replace(/^\.\//, '')))];
    for (const p of paths) {
      if (p.startsWith('/') || p.split('/').includes('..') || !isE2e(p))
        return fail(
          `${p} is not an E2E spec of this project (${globs.join(', ') || 'no E2E paths configured'})`,
        );
      if ((await git(checkout, ['cat-file', '-e', `HEAD:${p}`])).exitCode !== 0)
        return fail(
          `${p} does not exist: E2E change required covers existing specs only; a new spec is the tester's normal work`,
        );
    }
    return this.deps.rpc(s.msg.shiftId, 'card.e2e_change', { paths, change: parsed.data.change });
  }

  /** `aom card attachments`: copies the attachments of the shift's card again (the server says which ones it may read). */
  private async cardAttachments(s: ActiveShift, params: Record<string, unknown>): Promise<IpcRpcResponse> {
    if (!this.deps.http || !s.sandbox)
      return { ok: false, error: 'attachments are not available on this Guildwise app' };
    const listed = await this.deps.rpc(
      s.msg.shiftId,
      'card.attachments',
      params.ref ? { ref: params.ref } : {},
    );
    if (!listed.ok) return listed;
    const cards = (listed.result as { cards: Array<{ ref: string; attachments: BriefAttachment[] }> }).cards;
    const synced = await syncCardAttachments({
      dest: cardAttachmentsDir(s.sandbox.tmp),
      shiftId: s.msg.shiftId,
      http: this.deps.http,
      items: cards.flatMap((c) => c.attachments.map((attachment) => ({ ref: c.ref, attachment }))),
    });
    return { ok: true, result: describeSynced(synced) };
  }

  /** The leftovers commit of a shift: a refusal (mass deletion, tree revert) is logged and noted on the card once. */
  /**
   * The last known commits of the card branch from the runner's own records, best first: its private tip record and the
   * shift's start. Never the worktree's reflog (the agent session can write it).
   */
  private async trustedCardTips(s: ActiveShift): Promise<string[]> {
    const wt = s.worktree;
    if (!wt) return [];
    const recorded = (await latestTip(wt.path, `refs/heads/${wt.branchName}`))?.sha;
    const start = s.startSha;
    if (!recorded || !start || recorded === start) return [recorded ?? start].filter((x): x is string => !!x);
    // the record wins when the shift's start is the same commit or an ancestor of it
    const startIsOlder =
      (await git(wt.path, ['merge-base', '--is-ancestor', start, recorded])).exitCode === 0;
    return startIsOlder ? [recorded, start] : [start, recorded];
  }

  /**
   * Shift end: a card branch that is gone from the clone is put back on its last recorded commit, or the shift's
   * leftovers are held back (and the refusal is noted once). Returns true when nothing may be committed.
   */
  private async cardBranchGone(s: ActiveShift): Promise<boolean> {
    const wt = s.worktree;
    if (!wt) return false;
    const trusted = await this.trustedCardTips(s);
    const gone = await vanishedBranch(wt.path, trusted);
    if (!gone) return false;
    if (
      gone.restorable &&
      (await restoreBranch(wt.path, gone.branch, gone.restorable, 'card branch put back')).ok
    ) {
      this.log.warn(
        `${s.msg.brief.card.ref}: the card branch ${gone.branch} was gone from the clone; put back on ${gone.restorable.slice(0, 8)}`,
      );
      return false;
    }
    const f = branchGoneRefusal(gone);
    this.log.warn(
      `refused to auto-commit the leftovers of shift ${s.msg.shiftId} (${f.reason}): ${gone.branch}`,
    );
    const key = `${f.reason}:${f.tree}`;
    if (!s.autoCommitRefusals.has(key)) {
      s.autoCommitRefusals.add(key);
      await this.submit(s, {
        kind: 'comment',
        note: autoCommitRefusedNote(f, { shiftId: s.msg.shiftId, branch: wt.branchName, where: 'shift_end' }),
      });
    }
    return true;
  }

  private async leftoversCommit(s: ActiveShift, where: 'shift_end' | 'report'): Promise<AutoCommitResult> {
    const wt = s.worktree;
    if (!wt) return { committed: false, skipped: 'clean' };
    const r = await autoCommit({
      worktree: wt.path,
      ticket: ticketOf(s.msg),
      env: s.env,
      signOff: this.signOffOn(s),
      mergeWaits: keepsMerge(s.msg),
      foreignSources: await this.foreignSourcesOf(s),
      cardBranch: { trusted: await this.trustedCardTips(s), restore: true },
    });
    if (r.committed && r.restored) {
      const sha7 = r.restored.sha.slice(0, 7);
      this.log.warn(
        `${s.msg.brief.card.ref}: the card branch ${r.restored.branch} was gone; put back on ${sha7}`,
      );
      await this.submit(s, {
        kind: 'comment',
        note:
          `The card branch \`${r.restored.branch}\` was gone from the clone; the Guildwise app put it back on ${sha7} (its last recorded commit) and committed the work on top. ` +
          `Commits made in this shift after ${sha7} are not separate commits any more; their files are in that commit.` +
          (r.restored.hint && r.restored.hint !== r.restored.sha
            ? ` The worktree's own history ended at ${r.restored.hint.slice(0, 7)}.`
            : ''),
      });
    }
    if (r.refused) {
      const f = r.refused;
      this.log.warn(
        `refused to auto-commit the leftovers of shift ${s.msg.shiftId} (${f.reason}): ${f.deleted} of ${f.tracked} tracked files deleted, ${f.added} added, ${f.modified} modified${f.revertsTo ? `, tree of ${f.revertsTo.slice(0, 8)}` : ''}`,
      );
      const key = `${f.reason}:${f.tree}`;
      if (!s.autoCommitRefusals.has(key)) {
        s.autoCommitRefusals.add(key);
        await this.submit(s, {
          kind: 'comment',
          note: autoCommitRefusedNote(f, { shiftId: s.msg.shiftId, branch: wt.branchName, where }),
        });
      }
    } else if (!r.committed && r.skipped === 'git_failed') {
      this.log.warn(`could not auto-commit the leftovers of shift ${s.msg.shiftId}`);
    }
    return r;
  }

  /**
   * The commits whose files a failed rebase or merge may have left in the worktree: the base, working and main tips
   * (shift start, origin, local). Session-writable refs are fine for this: a planted ref can only make the session's own
   * files be set aside (kept recoverable), never let another branch's files in.
   */
  private async foreignSourcesOf(s: ActiveShift): Promise<ForeignSource[]> {
    const wt = s.worktree;
    if (!wt) return [];
    const names = [wt.baseBranch, s.msg.brief.project.workingBranch, s.msg.worktree?.mainBranch].filter(
      (b): b is string => !!b && b !== wt.branchName,
    );
    const refs = [...new Set(names)].flatMap((b) => [`refs/heads/${b}`, `refs/remotes/origin/${b}`]);
    const local: string[] = [];
    for (const ref of refs) {
      const r = await git(wt.path, ['rev-parse', '-q', '--verify', `${ref}^{commit}`]);
      if (r.exitCode === 0 && r.stdout.trim()) local.push(r.stdout.trim());
    }
    const tips = await this.originTipsFor(s).catch(() => [] as string[]);
    const shas = [...new Set([...(s.baseSha ? [s.baseSha] : []), ...tips, ...local])];
    return shas.map((sha) => ({ sha }));
  }

  /**
   * A half-finished rebase, merge, cherry-pick or revert (or another branch's files a failed one left) taken out of the
   * worktree: kept under a set-aside ref, aborted, restored. Never while another shift works in the worktree. What was
   * found and done goes to the log and the shift's activity; the card note is returned for the caller to post.
   */
  private async settleWorktree(
    s: ActiveShift,
    where: 'shift_end' | 'shift_start',
  ): Promise<{ result: SettleResult; note: string } | null> {
    const wt = s.worktree;
    if (!wt || otherShiftsUse(wt.path, s.msg.shiftId)) return null;
    const result = await settleHalfDone(wt.path, {
      branch: wt.branchName,
      sources: await this.foreignSourcesOf(s),
      keepMerge: keepsMerge(s.msg),
      shiftId: s.msg.shiftId,
    }).catch((err) => {
      const r: SettleResult = {
        aborted: false,
        setAside: [],
        problems: [`the clean-up failed: ${String(err)}`],
      };
      return r;
    });
    if (!settleDidSomething(result)) return null;
    const note = halfDoneNote(result, { branch: wt.branchName, where, shiftId: s.msg.shiftId });
    this.log.warn(`${s.msg.brief.card.ref} shift ${s.msg.shiftId}: ${note.split('\n').join(' ')}`);
    this.addProgress(s, 'status', note.split('\n')[0] ?? note);
    return { result, note };
  }

  /** The guard accepted the runner's own moves of the card branch: one line on the card thread, once per move. */
  private async noteRunnerMove(
    s: ActiveShift,
    m: { from: string; to: string; links: RunnerMove[] },
  ): Promise<void> {
    const key = `${m.from}>${m.to}`;
    s.runnerMovesNoted ??= new Set();
    if (s.runnerMovesNoted.has(key)) return;
    s.runnerMovesNoted.add(key);
    const line = runnerMoveNote(m.from, m.to, m.links);
    this.log.info(`${s.msg.brief.card.ref} shift ${s.msg.shiftId}: ${line}`);
    this.addProgress(s, 'status', line);
    await this.submit(s, { kind: 'comment', note: line });
  }

  /** "Sign off commits (DCO)" is in effect for the repository this shift commits in. */
  private signOffOn(s: ActiveShift): boolean {
    return (
      !!s.msg.worktree &&
      s.msg.agent.permissions.mayCommit &&
      signOffFor(s.msg.postAs, s.msg.worktree.remoteUrlNormalized)
    );
  }

  /**
   * "Sign off commits (DCO)": signs the commits of the card branch that lack the line (the agent runs git itself, and no
   * hook can force a trailer), with the identity the shift commits as (the author in `s.env`). Called at a handoff, before
   * the diff is measured, and at the end of the shift, before the Rule D record. Never touches what is on origin.
   */
  private async sealSignOff(s: ActiveShift): Promise<void> {
    const wt = s.worktree;
    if (!wt || !this.signOffOn(s)) return;
    const id = identityOfEnv(s.env);
    if (!id) return;
    try {
      const r = await sealBranch(wt.path, {
        branch: wt.branchName,
        base: wt.baseBranch,
        id,
        cardRef: s.msg.brief.card.ref,
      });
      if (r.rewritten > 0)
        this.log.info(`${s.msg.brief.card.ref}: signed off ${r.rewritten} commit(s) on ${wt.branchName}`);
    } catch (err) {
      this.log.warn(
        `${s.msg.brief.card.ref}: could not sign off the commits on ${wt.branchName}: ${String(err)}`,
      );
    }
  }

  /**
   * gate-fixes-4 B1: at a build handoff, a card branch carrying commits that exist only on this clone's local base
   * branch is rebased onto origin's tip without them (a WARN line and a card note); the stats, the diff and the checks
   * then measure that head. Returns a refusal for the handoff, or nothing.
   */
  private async dropLocalOnlyAtHandoff(
    s: ActiveShift,
    /** Origin's base tip already resolved for this handoff (`ReviewRefs`): no second ls-remote and fetch. */
    known?: { originSha: string | null },
  ): Promise<string | undefined> {
    const { msg } = s;
    const wt = s.worktree;
    if (!wt || !msg.worktree || (await mergeInProgress(wt.path))) return undefined;
    try {
      const dropped = await dropLocalOnlyCommits(
        wt.path,
        wt.baseBranch,
        msg.commitAs ?? null,
        boundPostAsFor(msg.postAs, msg.worktree.remoteUrlNormalized, this.deps.appProbe),
        msg.postAs ? this.shiftAuth(msg) : undefined,
        'build handoff',
        known,
      );
      if (dropped.length) {
        const note = droppedNote(wt.baseBranch, dropped);
        this.addProgress(s, 'status', note);
        this.log.warn(`${msg.brief.card.ref}: ${note}`);
        await this.submit(s, { kind: 'comment', note });
      }
      return undefined;
    } catch (err) {
      if (err instanceof RebaseConflictError || err instanceof RebaseError)
        return `the card branch carries commits that are only on this clone's local ${wt.baseBranch}, and the Guildwise app could not leave them out: ${err.message}`;
      if (err instanceof AppIdentityError) return appIdentityWire(err);
      return `the card branch could not be checked for commits only on this clone's local ${wt.baseBranch}: ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  /**
   * gate-fixes-4 S1: the card's base sha for a new shift: the pre-shift rebase's Rule B sha, else origin's tip from
   * ls-remote (Rule B). Never a clone ref or reflog (GWP-108: no `refs/remotes/origin/<base>` fallback). The same single
   * ls-remote (`--symref HEAD`, from the runner's private repository) gives origin's default branch (`s.originHead`,
   * which the guard protects) and origin's tips of the base, working and main branch (`s.originStartTips`, the guard's
   * trusted origin tips). A failed read is kept on the shift (`originReadError`, `originHeadWhy`).
   */
  private async startBaseSha(
    s: ActiveShift,
    preShift: { base?: string; originHead?: string | null } = {},
  ): Promise<string | undefined> {
    const wt = s.worktree;
    if (!wt || !isSafeGitRef(wt.baseBranch)) return undefined;
    // Build ahead: the base of a stacked card is its base card's commit (verified in the branch): the guard and the
    // agent's base count only the commits after it as this card's own. Origin is still read below: its default branch
    // and its tips stay the guard's protected branches and trusted tips (the base card's commit is not on origin, so it
    // is never a trusted origin sha).
    const stack = s.msg.worktree?.stack;
    const stackBase = stack && !stack.landed && wt.stackedOn ? wt.stackedOn.baseSha : undefined;
    if (preShift.base && !stackBase) {
      s.baseFromOrigin = true;
      if (preShift.originHead !== undefined) s.originHead = preShift.originHead;
      return preShift.base;
    }
    if (!(await hasRemote(wt.path))) return stackBase;
    const clone = await cloneRootOf(wt.path);
    if (!clone) return stackBase;
    const auth = s.msg.postAs ? this.shiftAuth(s.msg) : undefined;
    const a = auth ? await originAuth(wt.path, auth) : undefined;
    const branches = [
      ...new Set(
        [
          wt.baseBranch,
          s.msg.brief.project.workingBranch,
          s.msg.prepare.syncMain?.mainBranch ?? s.msg.worktree?.mainBranch,
        ].filter((b): b is string => !!b && isSafeGitRef(b)),
      ),
    ];
    const repo = basename(clone);
    const read = await withMergeRepo(clone, async (mr) => {
      try {
        const refs = await originRefsIn(mr, branches, a ?? undefined);
        const tip = refs.tips.get(wt.baseBranch) ?? null;
        let present = false;
        let why: string | undefined;
        if (tip) {
          present = await hasCommitIn(mr, tip);
          if (!present) {
            const got = await ingest(mr, tip, { what: `origin's ${wt.baseBranch}` });
            present = got.ok;
            if (!got.ok) why = got.reason;
          }
        }
        return { refs, tip, present, why };
      } catch (err) {
        return { error: err };
      }
    }).catch((err: unknown) => ({ error: err }));
    if ('error' in read) {
      const err = read.error;
      const reason =
        err instanceof OriginReadError
          ? err.reason
          : redactOriginReason(err instanceof Error ? err.message : String(err));
      s.originReadError = { repo, branch: wt.baseBranch, reason };
      s.originHeadWhy = err instanceof Error ? err.message : String(err);
      return stackBase;
    }
    s.originHead = read.refs.head?.branch ?? null;
    s.originStartTips = Object.fromEntries(read.refs.tips);
    if (stackBase) return stackBase;
    if (read.tip && read.present) {
      s.baseFromOrigin = true;
      return read.tip;
    }
    if (read.tip)
      s.originReadError = {
        repo,
        branch: wt.baseBranch,
        reason: `origin's tip ${read.tip.slice(0, 10)} is not in this clone${read.why ? `: ${redactOriginReason(read.why)}` : ''}`,
      };
    return undefined;
  }

  /**
   * GWP-80 fail closed: without a configured main branch and without origin's default branch (unreadable, or a shift
   * resumed from an older record) the guard protects only the working and base branch; main is then judged by
   * provenance. Said once at the start, on the card and in the log.
   */
  private noteUnknownOriginHead(s: ActiveShift): void {
    const wt = s.worktree;
    if (!wt || s.originHead !== undefined) return;
    if (s.msg.prepare.syncMain?.mainBranch ?? s.msg.worktree?.mainBranch) return;
    const guarded = [...new Set([s.msg.brief.project.workingBranch, wt.baseBranch].filter(Boolean))].join(
      ', ',
    );
    const why = s.originHeadWhy ?? 'not read at the shift start';
    const repoName = s.msg.worktree?.remoteUrlNormalized?.split('/').pop() ?? basename(wt.path);
    const note = `origin's default branch of ${repoName} could not be read (${why}): the guard protects ${guarded}; set the main branch in the project settings`;
    this.log.warn(`${s.msg.brief.card.ref}: ${note}`);
    this.addProgress(s, 'status', `note: ${note}`);
  }

  /**
   * Records the tips of the card's base and working branch: merges of them are base content. GWP-108: origin's tips only
   * as the runner itself learned them (the start-of-shift read, its later ls-remote answers and pushes), never the
   * clone's `refs/remotes/origin/*` or their reflogs, which sessions can write. Without a remote: the local branches
   * at the start.
   */
  private async recordBaseTips(s: ActiveShift, onlyFetched = false): Promise<void> {
    const wt = s.worktree?.path;
    if (!wt) return;
    const branches = [
      ...new Set(
        [s.worktree?.baseBranch, s.msg.brief.project.workingBranch].filter(
          (b): b is string => !!b && isSafeGitRef(b),
        ),
      ),
    ];
    let added = false;
    const add = (sha: string | null | undefined): void => {
      if (sha && !s.baseTips.includes(sha)) {
        s.baseTips.push(sha);
        added = true;
      }
    };
    if (onlyFetched) {
      // after the start: tips origin had since the shift began, as the runner learned them (other shifts of this clone
      // read and push while this one runs)
      const since = (s.startedAtMs ?? s.startedAt.getTime()) - 1000;
      for (const sha of await originTipsSeen(wt, { branches, sinceMs: since })) add(sha);
    } else if (await hasRemote(wt)) {
      // gate-fixes-4 F2: with a remote the local branches are not base content (they can hold commits not on origin)
      if (s.baseFromOrigin) add(s.baseSha);
      for (const b of branches) add(s.originStartTips?.[b]);
    } else {
      for (const b of branches) {
        const r = await git(wt, ['rev-parse', '--verify', '--quiet', `refs/heads/${b}`]);
        if (r.exitCode === 0) add(r.stdout.trim());
      }
    }
    if (added) this.persist(s);
  }

  /** GWP-108: the shas origin had, as the runner itself learned them (the guard's sync and provenance anchor). */
  private async originTipsFor(s: ActiveShift): Promise<string[]> {
    const wt = s.worktree?.path;
    const seen = wt ? await originTipsSeen(wt) : [];
    return [
      ...new Set([
        ...Object.values(s.originStartTips ?? {}).filter((x): x is string => !!x),
        ...seen,
        ...s.baseTips,
        ...s.mainShas,
        ...(s.baseFromOrigin && s.baseSha ? [s.baseSha] : []),
      ]),
    ];
  }

  /** GWP-358: what the guard needs to compare a read-only shift's repository with its snapshot. */
  private repoGuardInput(
    s: ActiveShift,
  ): Pick<
    GuardInput,
    | 'repoAtStart'
    | 'refJournal'
    | 'committingBranches'
    | 'originNow'
    | 'runnerConfigKeys'
    | 'cardRef'
    | 'projectKey'
    | 'ownTicketBranchPart'
    | 'cardBranchPrefix'
    | 'protectedBranches'
    | 'baseBranch'
    | 'otherWriterLive'
  > {
    const snap = s.repoAtStart;
    if (!snap) return {};
    const { msg } = s;
    const protectedBranches = protectedBranchesOf(s);
    return {
      repoAtStart: snap,
      refJournal: () => getRefJournal()?.since(snap.takenAtMs) ?? [],
      runnerConfigKeys: () => getRefJournal()?.configKeysSince(snap.takenAtMs) ?? new Set<string>(),
      committingBranches: () => committingBranchesSince(snap.takenAtMs, msg.shiftId),
      originNow: () => this.originNow(s),
      // GWP-538: what tells another writer's branch change from this shift's
      cardRef: msg.brief.card.ref,
      projectKey: msg.brief.project.key,
      ...workRefGuardInput(msg.brief.card, msg.brief.project),
      ...(protectedBranches.length ? { protectedBranches } : {}),
      ...(s.worktree?.baseBranch ? { baseBranch: s.worktree.baseBranch } : {}),
      otherWriterLive: () => otherWriterLiveSince(snap.takenAtMs, msg.shiftId, snap.pin.commonDir),
    };
  }

  /**
   * GWP-358: why a shift may not start on this clone, or undefined. A quarantined clone gets one compare-and-swap retry of
   * its restore (when this runner still holds the snapshot); verified, the quarantine is lifted.
   */
  private async quarantineBlock(clonePath: string): Promise<string | undefined> {
    const rec = this.quarantine.list().find((r) => r.scope === 'clone' && this.sameClone(r.path, clonePath));
    if (!rec) return undefined;
    const kept = this.quarantinedSnapshots.get(rec.path);
    if (kept?.pending) {
      try {
        // only the items the failed restore left wrong, each only while it is still at that wrong value
        await retryPending(kept.pin, kept.pending);
        this.quarantine.lift('clone', rec.path);
        this.quarantinedSnapshots.delete(rec.path);
        this.log.info(`quarantine of ${rec.path} lifted: the restore verified`);
        return undefined;
      } catch (err) {
        return `the repository ${rec.path} is quarantined: ${rec.reason}; the retry failed: ${err instanceof Error ? err.message : String(err)}`;
      }
    }
    return `the repository ${rec.path} is quarantined: ${rec.reason}; remove its record from quarantine.json after checking it`;
  }

  /** Whether a quarantine record's path is this clone: compared as written, then with symlinks resolved on both sides. */
  private sameClone(commonDir: string, clonePath: string): boolean {
    return sameClonePath(commonDir, clonePath);
  }

  /** A fresh read of origin's heads and tags (the owner's `git pull` is accepted when it lands exactly there). */
  private async originNow(s: ActiveShift): Promise<Map<string, string> | null> {
    // a read-only checkout is read through the clone the runner owns, never through the checkout the agent can repoint
    const dir = s.worktree?.path ?? s.readOnlyCheckout?.repoPath;
    if (!dir || !(await hasRemote(dir))) return null;
    try {
      const clone = await cloneRootOf(dir);
      if (!clone) return null;
      const auth = s.msg.postAs ? this.shiftAuth(s.msg) : undefined;
      const a = auth ? await originAuth(dir, auth) : undefined;
      return await withMergeRepo(clone, async (mr) => {
        const heads = await originRefsIn(mr, 'all', a ?? undefined);
        const out = new Map<string, string>();
        for (const [b, sha] of heads.tips) if (sha) out.set(`refs/heads/${b}`, sha);
        const tags = await gitIn(mr, [...(a?.args ?? []), 'ls-remote', '--tags', 'origin'], { env: a?.env });
        if (tags.exitCode !== 0) return null;
        for (const line of tags.stdout.split('\n')) {
          const [sha, ref] = line.split('\t');
          if (sha && ref && !ref.endsWith('^{}')) out.set(ref, sha);
        }
        return out;
      });
    } catch {
      return null;
    }
  }

  /**
   * GWP-358: pins the repository of `checkout` (the card worktree, or a read-only checkout) from the clone the runner owns
   * and takes its start snapshot (a resumed shift reloads the one of its first start). `cardBranch` is left out of the
   * compare: '' on a read-only checkout, which has no branch of its own, so every branch is watched. Rejects the shift and
   * returns false when it cannot.
   */
  private async takeRepoSnapshot(
    s: ActiveShift,
    checkout: string,
    clonePath: string,
    cardBranch: string,
  ): Promise<boolean> {
    const { msg } = s;
    try {
      const pin = await pinRepo(checkout, clonePath);
      if (s.resumed) {
        // a resumed shift is compared with the snapshot of its first start, never a new one: what it changed
        // before the runner restarted would otherwise be taken as the start (fail closed without one)
        const stored = s.storedRepoAtStart;
        if (!stored)
          throw new RepoUnverifiable(pin.commonDir, 'the start snapshot of this resumed shift is gone');
        let snap: RepoSnapshot;
        try {
          snap = loadSnapshot(stored);
        } catch (e) {
          throw new RepoUnverifiable(pin.commonDir, e instanceof Error ? e.message : String(e));
        }
        if (!samePin(snap.pin, pin))
          throw new RepoUnverifiable(
            pin.commonDir,
            `the worktree now belongs to ${pin.commonDir}, not ${snap.pin.commonDir}`,
          );
        s.repoAtStart = snap;
      } else s.repoAtStart = await snapshotRepo(pin, cardBranch);
      this.quarantine.lift('worktree', checkout);
      return true;
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      // what a resumed read-only shift changed before the restart cannot be told apart: the clone waits for a person
      if (err instanceof RepoUnverifiable)
        this.quarantine.add({
          scope: 'clone',
          path: err.commonDir,
          shiftId: msg.shiftId,
          cardRef: msg.brief.card.ref,
          reason: why,
        });
      else if (err instanceof PinError)
        this.quarantine.add({
          scope: 'worktree',
          path: checkout,
          shiftId: msg.shiftId,
          cardRef: msg.brief.card.ref,
          reason: why,
        });
      s.releaseWorktree?.();
      this.reject(
        msg.shiftId,
        'worktree_failed',
        `the repository of ${checkout} could not be pinned: ${why}`,
      );
      return false;
    }
  }

  /**
   * GWP-358: puts the shared repository (refs, config, hooks, info) and the worktree pointer of a read-only shift back to
   * its snapshot, pointer first. A restore that cannot be proven ends the shift with `readonly_rollback_failed` and
   * quarantines the clone.
   */
  private async restoreRepoAtEnd(s: ActiveShift): Promise<void> {
    const snap = s.repoAtStart;
    if (!snap || (!s.worktree && !s.readOnlyCheckout)) return;
    const ref = s.msg.brief.card.ref;
    try {
      const { undone, left } = await restoreRepo(
        snap,
        snapshotBranchOf(s),
        repoCompareOpts(this.repoGuardInput(s)),
      );
      if (left.length > 0) {
        // GWP-538: other writers' ref changes are never put back and are no violation of this shift
        const kept = left
          .slice(0, 10)
          .map((c) => `${c.detail} (${c.why ?? 'another writer'})`)
          .join('; ');
        this.log.warn(`${ref} shift ${s.msg.shiftId}: the read-only rollback left as is: ${kept}`);
        await this.submit(s, {
          kind: 'comment',
          note: `Left as is (changed by another writer during this shift): ${kept}. Check them if they look wrong.`,
        }).catch(() => undefined);
      }
      if (undone.length === 0) return;
      for (const c of undone) {
        const v = { rule: c.rule, detail: c.detail };
        if (!s.guardViolations.some((x) => x.rule === v.rule && x.detail === v.detail))
          s.guardViolations.push(v);
      }
      const list = undone
        .slice(0, 10)
        .map((c) => c.detail)
        .join('; ');
      this.log.warn(
        `${ref} shift ${s.msg.shiftId}: the runner put back what a read-only shift changed: ${list}`,
      );
      await this.submit(s, {
        kind: 'comment',
        note: `The Guildwise app put back what this ${s.msg.agent.roleKey} shift changed in the repository: ${list}. A read-only role may not change refs, git configuration, hooks or the worktree pointer. If a ref was moved by hand (for example a commit on main in the clone), run \`git update-ref <ref> <value>\` in ${snap.pin.commonDir} to put it back; the clone's index and files were not touched.`,
      }).catch(() => undefined);
    } catch (err) {
      await this.failRestore(
        s,
        err instanceof Error ? err.message : String(err),
        err instanceof RestoreError ? err.pending : undefined,
      );
    }
  }

  /**
   * GWP-538: at the end of a committing shift whose session ran without the other-branch fence, puts back other cards'
   * branches it moved, created or deleted (compare-and-swap through the runner's git). The shift's own work on such a
   * branch is a `commits_on_other_branch` violation; anything else a card comment naming the removed value. The card's
   * own branch is never touched.
   */
  private async undoOtherBranches(s: ActiveShift): Promise<void> {
    const wt = s.worktree;
    if (!wt) return;
    const { msg } = s;
    // the start state is unknown (the listing failed): every other branch would look created by this shift
    if (!s.branchesAtStart || !(wt.branchName in s.branchesAtStart)) {
      this.log.warn(
        `${msg.brief.card.ref} shift ${msg.shiftId}: the branches at the start are unknown; other cards' branches are left as they are`,
      );
      return;
    }
    const since = s.startedAtMs ?? Date.now();
    const protectedBranches = protectedBranchesOf(s);
    const originTips = await this.originTipsFor(s).catch(() => [] as string[]);
    const changes = await otherBranchChanges({
      worktree: wt.path,
      branchName: wt.branchName,
      branchesAtStart: s.branchesAtStart,
      startedAtMs: since,
      cardRef: msg.brief.card.ref,
      projectKey: msg.brief.project.key,
      ...workRefGuardInput(msg.brief.card, msg.brief.project),
      ...(protectedBranches.length ? { protectedBranches } : {}),
      ...(wt.baseBranch ? { baseBranch: wt.baseBranch } : {}),
      ...(originTips.length ? { originTips } : {}),
      refJournal: () => getRefJournal()?.since(since) ?? [],
      committingBranches: () => committingBranchesSince(since, msg.shiftId),
    });
    if (changes.length === 0) return;
    const { restored, raced } = await restoreOtherBranches(wt.path, changes);
    const own = restored.filter((c) => c.own);
    if (own.length > 0) {
      const v = {
        rule: 'commits_on_other_branch',
        detail: `Branches other than ${wt.branchName} changed with this shift's commits and were put back: ${own.map(describeOtherBranch).join(', ')}`,
      };
      if (!s.guardViolations.some((x) => x.rule === v.rule && x.detail === v.detail))
        s.guardViolations.push(v);
    }
    const list = restored.map(describeOtherBranch).join('; ');
    const keep = restored
      .map((c) =>
        c.to ? `git update-ref refs/heads/${c.branch} ${c.to}` : `git update-ref -d refs/heads/${c.branch}`,
      )
      .join('; ');
    if (restored.length > 0) {
      this.log.warn(`${msg.brief.card.ref} shift ${msg.shiftId}: put back other cards' branches: ${list}`);
      await this.submit(s, {
        kind: 'comment',
        note: `The Guildwise app put back ${list}: it changed during this shift, which ran without the other-branch fence (main-clone shield unavailable). To keep the change, run \`${keep}\` in ${wt.path}.`,
      }).catch(() => undefined);
    }
    if (raced.length > 0)
      this.log.warn(
        `${msg.brief.card.ref} shift ${msg.shiftId}: left as is (moved again while being put back): ${raced.map(describeOtherBranch).join('; ')}`,
      );
  }

  /**
   * The shared failure path of a restore: `readonly_rollback_failed`, a card comment and a quarantine of the clone.
   * `pending` is what was still wrong (the only items the retry at the next start may put back); undefined: the
   * quarantine is lifted by hand only.
   */
  private async failRestore(
    s: ActiveShift,
    why: string,
    pendingIn: PendingItem[] | undefined,
  ): Promise<void> {
    const snap = s.repoAtStart;
    if (!snap || (!s.worktree && !s.readOnlyCheckout)) return;
    // a read-only checkout is removed after the shift: what was still wrong inside it cannot be retried later
    const pending =
      !s.worktree && pendingIn ? pendingIn.filter((p) => !insideCheckout(p.name, snap.pin)) : pendingIn;
    const v = {
      rule: 'readonly_rollback_failed',
      detail: `the repository could not be restored after a read-only shift: ${why}`,
    };
    if (!s.guardViolations.some((x) => x.rule === v.rule && x.detail === v.detail)) s.guardViolations.push(v);
    this.log.error(`${s.msg.brief.card.ref} shift ${s.msg.shiftId}: ${v.detail}`);
    this.quarantine.add({
      scope: 'clone',
      path: snap.pin.commonDir,
      shiftId: s.msg.shiftId,
      cardRef: s.msg.brief.card.ref,
      reason: why,
    });
    // a second failure of the same shift (the re-check after the rollback) adds its items; one unknown set: by hand only.
    // GWP-725: a failure of another (overlapping) shift on the same clone merges too, never replaces the first list; an
    // item both name with a different expected value cannot be retried safely (by hand only)
    const prev = this.quarantinedSnapshots.get(snap.pin.commonDir);
    const items = !prev
      ? pending
      : prev.pending && pending
        ? prev.shiftId !== s.msg.shiftId &&
          pending.some((p) =>
            prev.pending?.some(
              (q) =>
                q.kind === p.kind &&
                q.name === p.name &&
                JSON.stringify(q.expected) !== JSON.stringify(p.expected),
            ),
          )
          ? undefined
          : [
              ...prev.pending,
              ...pending.filter((p) => !prev.pending?.some((q) => q.kind === p.kind && q.name === p.name)),
            ]
        : undefined;
    this.quarantinedSnapshots.set(snap.pin.commonDir, {
      pin: snap.pin,
      shiftId: s.msg.shiftId,
      pending: items,
    });
    await this.submit(s, {
      kind: 'comment',
      note: `The Guildwise app could not put the repository ${snap.pin.commonDir} back after this shift: ${why}. It is quarantined: no shift starts on it until the restore is verified.`,
    }).catch(() => undefined);
  }

  /** The guard's view of this shift: the role's scope plus what the project and the main-branch merges add. */
  private async guardInput(s: ActiveShift, worktree: string, startSha: string): Promise<GuardInput> {
    const { msg } = s;
    const originTips = await this.originTipsFor(s);
    const extra = extraWritableGlobsOf(msg);
    const protectedBranches = protectedBranchesOf(s);
    return {
      worktree,
      roleKey: msg.agent.roleKey,
      permissions: msg.agent.permissions,
      cardRef: msg.brief.card.ref,
      projectKey: msg.brief.project.key,
      ...workRefGuardInput(msg.brief.card, msg.brief.project),
      ...(protectedBranches.length ? { protectedBranches } : {}),
      branchName: s.worktree?.branchName ?? '',
      startSha,
      branchesAtStart: s.branchesAtStart,
      e2eGlobs: msg.brief.project.e2eGlobs,
      ...(s.worktree?.baseBranch ? { baseBranch: s.worktree.baseBranch } : {}),
      ...(extra.length ? { extraWritableGlobs: extra } : {}),
      ...(s.mainShas.length ? { mainMergeShas: s.mainShas } : {}),
      ...(s.baseTips.length ? { baseTipShas: s.baseTips } : {}),
      ...(s.startedAtMs ? { startedAtMs: s.startedAtMs } : {}),
      ...(s.dirtyAtStart && Object.keys(s.dirtyAtStart).length ? { dirtyAtStart: s.dirtyAtStart } : {}),
      ...(s.baseSha ? { baseSha: s.baseSha } : {}),
      ...(s.baseFromOrigin ? { baseFromOrigin: true } : {}),
      ...(msg.worktree?.stack?.mergeOnto && !msg.worktree.stack.landed
        ? { stackTargetSha: msg.worktree.stack.mergeOnto }
        : {}),
      ...(originTips.length ? { originTips } : {}),
      ...(s.originReadError ? { originReadError: s.originReadError } : {}),
      // the builder text of an unfinished merge names only the commands this shift offers
      unfinishedMergeCommands: {
        abort: updateBranchOffered(msg) && !!s.worktree,
        verify: s.inShiftUpdate?.state === 'merging',
      },
      ...this.repoGuardInput(s),
      onWarn: (m: string) => {
        this.log.warn(`${msg.brief.card.ref}: ${m}`);
        // review 9-1: the owner sees it on the card's activity too, not only in the runner log
        this.addProgress(s, 'status', `note: ${m}`);
      },
    };
  }

  /** Path-limited edit: the globs a session's write scope is built from (the same ones the guard judges by). */
  private scopeGlobsOf(msg: ActiveShift['msg']): string[] | undefined {
    return (
      effectiveWritableGlobs({
        roleKey: msg.agent.roleKey,
        permissions: msg.agent.permissions,
        e2eGlobs: msg.brief.project.e2eGlobs,
        extraWritableGlobs: extraWritableGlobsOf(msg),
      }) ?? undefined
    );
  }

  /**
   * A later game upload this card brings in (`prepare.gameFiles`): its commit is built on the previous upload's commit
   * and merged into the card branch; a conflict is left for the builder like `aom git update-branch --resolve`. Returns
   * the rejection code when the step failed (the shift does not start), else null.
   */
  private async bringInGameFiles(s: ActiveShift): Promise<string | null> {
    const { msg } = s;
    if (msg.kind !== 'card' || !msg.prepare.gameFiles || !s.worktree) return null;
    const http = this.deps.http;
    if (!http) return 'internal';
    const p = msg.prepare.gameFiles;
    const wt = s.worktree.path;
    const pathLimited = msg.agent.permissions.allowedTools.includes('edit') && isPathLimitedEdit(msg.agent);
    const globs = this.scopeGlobsOf(msg) ?? msg.agent.permissions.writableGlobs ?? [];
    const r = await bringInGameFiles(wt, p, {
      downloadPart: (n) => http.gameFilesPart(p.versionId, n, msg.shiftId),
      commitAs: msg.commitAs ?? null,
      postAs: boundPostAsFor(msg.postAs, msg.worktree?.remoteUrlNormalized, this.deps.appProbe),
      ...(this.signOffOn(s) ? { signOff: true } : {}),
      ...(pathLimited
        ? {
            scopeCheck: (files: string[]) => {
              const sc = writeScopeFor(wt, globs, { conflicted: files });
              return sc.ok ? outsideScope(wt, sc.scope, files) : files;
            },
          }
        : {}),
      log: (m) => this.log.warn(`${msg.brief.card.ref}: ${m}`),
    }).catch((err: unknown) => {
      this.log.warn(
        `${msg.brief.card.ref}: the new game files could not be brought in: ${String(err).slice(0, 300)}`,
      );
      return { ok: false as const, code: 'internal' as const };
    });
    if (!r.ok) return r.code;
    s.gameFiles = r.started;
    if (!s.mainShas.includes(r.started.commitSha)) s.mainShas.push(r.started.commitSha);
    if (r.merging) s.inShiftUpdate = { ...r.merging, state: 'merging', source: 'game_files' };
    if (r.started.result === 'merging')
      s.gameFilesNote = gameFilesNote(p.kind, r.started.files ?? [], r.outOfScope);
    this.addProgress(s, 'status', `the new game files: ${r.started.result}`);
    this.persist(s);
    return null;
  }

  /**
   * After the card worktree exists: the working branch could not take the latest main, so the card branch does. A
   * conflict is left in the worktree when the architect holds the shift (it resolves it); anyone else gets the merge
   * aborted and the work goes ahead on the working branch as it is.
   */
  private async finishMainSync(s: ActiveShift, sync: SyncMainOutcome): Promise<void> {
    const { msg } = s;
    if (!s.worktree) return;
    if (sync.kind === 'merged_into_working') {
      s.syncMain = { result: 'merged_into_working', commit: sync.commit };
      return;
    }
    if (sync.kind !== 'needs_card_merge') return;
    // what the host refused and the bypass or permission the app needs, for the owner to grant
    if (sync.report) this.log.warn(`${msg.brief.card.ref}: ${sync.report}`);
    const wt = s.worktree.path;
    const main = msg.prepare.syncMain?.mainBranch ?? msg.worktree?.mainBranch;
    // path-limited edit: the scope the session will get (its conflicted regular files join it, as at every start); a conflict
    // in a path that cannot be bound into it (a symlink, a protected git path, a deleted file) is undone, never handed over
    const pathLimited = msg.agent.permissions.allowedTools.includes('edit') && isPathLimitedEdit(msg.agent);
    const globs = this.scopeGlobsOf(msg) ?? msg.agent.permissions.writableGlobs ?? [];
    const r = await mergeMainIntoCard(wt, {
      ...(main ? { mainBranch: main } : {}),
      baseBranch: s.worktree.baseBranch,
      ref: msg.brief.card.ref,
      commitAs: msg.commitAs ?? null,
      postAs: boundPostAsFor(msg.postAs, msg.worktree?.remoteUrlNormalized, this.deps.appProbe),
      signOff: signOffFor(msg.postAs, msg.worktree?.remoteUrlNormalized),
      ...(this.shiftAuth(msg) ? { auth: this.shiftAuth(msg) } : {}),
      ...(pathLimited
        ? {
            scopeCheck: (files: string[]) => {
              const sc = writeScopeFor(wt, globs, { conflicted: files });
              // a refused scope (too many files): nothing is writable
              return sc.ok ? outsideScope(wt, sc.scope, files) : files;
            },
          }
        : {}),
    });
    if ('error' in r) {
      this.log.warn(`merging the latest main into ${msg.brief.card.ref} failed: ${r.error}`);
      return;
    }
    if (r.result === 'up_to_date') return;
    if (r.result === 'merged_into_card') {
      s.mainShas.push(r.main);
      s.syncMain = { result: 'merged_into_card', commit: r.commit };
      return;
    }
    if (r.result === 'aborted_out_of_scope') {
      // already undone; the wire value stays `skipped_conflict` (the paths are kept for the note only)
      s.syncMain = { result: 'skipped_conflict', files: r.files };
      s.syncMainOutOfScope = r.outOfScope;
      this.log.warn(
        `${msg.brief.card.ref}: the latest main conflicts in files this session cannot write (${r.outOfScope.join(', ')}); the merge was undone`,
      );
      this.addProgress(
        s,
        'status',
        `note: the latest main conflicts in files this session cannot write (${r.outOfScope.join(', ')}); the merge was undone`,
      );
      return;
    }
    // A conflict: the architect resolves it in this shift; no one else can.
    if (keepsMainMerge(msg)) {
      s.mainShas.push(r.main);
      s.syncMain = { result: 'conflict_in_card', files: r.files };
      return;
    }
    await abortMerge(wt);
    s.syncMain = { result: 'skipped_conflict', files: r.files };
  }

  /**
   * A main-branch merge left unresolved by an earlier architect shift (it ended or timed out before finishing): this shift
   * inherits it, so it is told about the conflict and the guard still exempts what the merge brought in.
   */
  private async resumeMainMerge(s: ActiveShift): Promise<void> {
    const wt = s.worktree?.path;
    if (!wt || !(await mergeInProgress(wt))) return;
    // only the architect's merge of the main branch is exempt in the guard (an agent's own merge never is)
    const sha = (await git(wt, ['rev-parse', 'MERGE_HEAD'])).stdout.trim();
    if (keepsMainMerge(s.msg) && sha && !s.mainShas.includes(sha)) s.mainShas.push(sha);
    if (s.msg.agent.roleKey === 'architect' && !s.syncMain) {
      const files = (await git(wt, ['diff', '--name-only', '--diff-filter=U'])).stdout
        .split('\n')
        .filter(Boolean);
      s.syncMain = { result: 'conflict_in_card', files };
    }
  }

  /** `aom devops install ...`: a card shift's package install, run for it by the DevOps side of the runner. */
  private async devopsInstall(s: ActiveShift, params: Record<string, unknown>): Promise<IpcRpcResponse> {
    if (s.msg.agent.isDevops)
      return { ok: false, error: 'the DevOps engineer runs the package manager itself' };
    if (!s.worktree || !s.msg.worktree)
      return {
        ok: false,
        error:
          '`aom devops install` works in a card shift with a worktree; otherwise ask with `aom devops "<request>"`',
      };
    if (!s.msg.agent.permissions.allowedTools.includes('edit'))
      return { ok: false, error: 'your role does not change the worktree, so it does not install packages' };
    if (!this.deps.devopsInstall)
      return { ok: false, error: '`aom devops install` is not available on this computer' };
    const parsed = parseDependencyChange(params);
    if (!parsed.ok) return { ok: false, error: parsed.reason };
    const dir = s.worktree.path;
    try {
      return await this.deps.devopsInstall({
        shiftId: s.msg.shiftId,
        dir,
        repo: s.msg.worktree.remoteUrlNormalized,
        change: parsed.change,
      });
    } finally {
      // the environment of this worktree changed (also after a failed or partial install): the cached check results of
      // its shifts are from before, so the next `aom handoff` runs the checks again
      this.forgetCheckResults(dir, 'after a package install');
    }
  }

  /** `aom starter add <starter>`: one run per worktree at a time, for the builder of a card in its own worktree. */
  private async starterAddRpc(s: ActiveShift, params: IpcRpcRequest['params']): Promise<IpcRpcResponse> {
    const msg = s.msg;
    if (
      msg.kind !== 'card' ||
      msg.agent.isDevops ||
      msg.agent.roleKey !== 'builder' ||
      !s.worktree ||
      !msg.worktree ||
      msg.worktree.mode === 'readonly' ||
      !msg.agent.permissions.allowedTools.includes('edit')
    )
      return {
        ok: false,
        error: '`aom starter add` is for the builder of a card, in its worktree',
      } as IpcRpcResponse;
    const p = (params ?? {}) as Record<string, unknown>;
    const keys = Object.keys(p);
    if (keys.length !== 1 || keys[0] !== 'starter' || typeof p.starter !== 'string')
      return { ok: false, error: 'aom starter add takes only the starter name' } as IpcRpcResponse;
    const starterId = p.starter;
    if (!STARTER_NAME.test(starterId))
      return { ok: false, error: `'${starterId.slice(0, 60)}' is not a starter name` } as IpcRpcResponse;
    const found = addableStarter(starterId);
    if ('refused' in found) return { ok: false, error: found.refused } as IpcRpcResponse;
    if (!s.identity)
      return {
        ok: false,
        error: 'no commit identity is set for this shift, so the Guildwise app cannot commit the starter',
      } as IpcRpcResponse;
    if (!this.deps.addStarter)
      return { ok: false, error: '`aom starter add` is not available on this computer' } as IpcRpcResponse;
    const dir = s.worktree.path;
    if (this.starterAdds.has(dir))
      return {
        ok: false,
        error: 'a starter is being added to this worktree already; wait for it',
      } as IpcRpcResponse;
    this.starterAdds.add(dir);
    try {
      const res = await this.deps.addStarter({
        shiftId: msg.shiftId,
        dir,
        repo: msg.worktree.remoteUrlNormalized,
        starterId,
        identity: { name: s.identity.name, email: s.identity.email },
      });
      const note = (res as { result?: { note?: string } }).result?.note;
      if (note) {
        try {
          await this.submit(s, { kind: 'comment', note });
        } catch (err) {
          this.log.warn(
            `could not post the starter note: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
      return res;
    } finally {
      this.starterAdds.delete(dir);
      this.forgetCheckResults(dir, 'after a starter was added');
    }
  }

  /**
   * `aom checks rerun`: drops the cached handoff check results of the shift's worktree, so the next handoff runs every
   * check again at this commit (after a change outside git, such as a removed or reinstalled ignored folder). The gate is
   * unchanged: only the cache is emptied, and the fresh result decides the handoff.
   */
  private checksRerun(s: ActiveShift): IpcRpcResponse {
    if (!s.worktree)
      return { ok: false, error: 'this shift has no card worktree, so it has no handoff checks' };
    if (s.checksInFlight || s.checksRunning)
      return {
        ok: false,
        error:
          'the handoff checks are running now: wait for `aom handoff` to finish, then run this again if you still need it',
      };
    this.forgetCheckResults(s.worktree.path, 'on request (aom checks rerun)');
    return {
      ok: true,
      result: {
        message:
          'The cached handoff check results of this worktree were dropped. The next `aom handoff` (or your outcome command) runs every check again; its result decides the handoff as always.',
      },
    };
  }

  /** Drops the cached handoff check results of every shift working in `dir` (other worktrees keep theirs). */
  private forgetCheckResults(dir: string, why: string): void {
    const n = forgetCheckResultsIn(this.active.values(), dir);
    if (n) this.log.info(`handoff checks: cached results of ${n} shift(s) in ${dir} dropped ${why}`);
  }

  /** REVIEW S3: the origin URLs of the request's main clones (the runner's own clones: trusted config). */
  private async remotesOf(dirs: readonly string[]): Promise<string[]> {
    const out: string[] = [];
    for (const d of dirs) {
      const r = await git(d, ['remote', 'get-url', 'origin']).catch(() => null);
      const u = r?.exitCode === 0 ? r.stdout.trim() : '';
      if (u) out.push(u);
    }
    return out;
  }

  /** [B2] The local clones of a DevOps request's project (read-only in the box): its card's repository and its plan's. */
  private async devopsCloneDirs(msg: ShiftStartMsg): Promise<string[]> {
    const urls = new Set<string>();
    if (msg.devops?.card?.remoteUrlNormalized) urls.add(msg.devops.card.remoteUrlNormalized);
    for (const r of msg.postAs?.repos ?? []) if (r.remoteUrlNormalized) urls.add(r.remoteUrlNormalized);
    const out: string[] = [];
    for (const u of urls) {
      const found = await this.deps.findRepo(u).catch(() => undefined);
      if (found?.localPath && !out.includes(found.localPath)) out.push(found.localPath);
    }
    return out;
  }

  /**
   * quiet-approvals [B4]: a repository hygiene request as a fixed routine: no Claude session and no server text, only
   * `runHygiene` (T1's rules and ledger, `cleanFinishedCards`), every clone inside this computer's code folders, then
   * `devops_done` with the run's report and summary.
   */
  private async runHygieneShift(s: ActiveShift): Promise<void> {
    const { msg } = s;
    const spec = msg.devops?.hygiene;
    if (msg.kind !== 'devops' || !msg.agent.isDevops || !spec) {
      this.reject(msg.shiftId, 'internal', 'a hygiene run without its repository list');
      return;
    }
    let identity: { name: string; email: string } | null = null;
    try {
      identity = await resolveCommitIdentity(this.deps.paths.root, msg.commitAs);
    } catch {
      identity = null;
    }
    if (!s.startedSent) {
      this.deps.transport.send('shift.started', { shiftId: msg.shiftId });
      s.startedSent = true;
    }
    this.addProgress(s, 'status', 'repository tidy-up: the fixed routine (no AI session)');
    const started = Date.now();
    let summary: string;
    let report: ShiftReport;
    try {
      // The runner's routine housekeeping does the git work on this workstation: this request does the containers only.
      const run = spec.gitByRunner
        ? {
            report: { repos: [] },
            commands: [],
            summary: "Repository hygiene: the git work runs as the Guildwise app's routine housekeeping.",
          }
        : await runHygiene(spec, this.worktreePaths(), {
            ledger: this.ledger,
            repoRoots: this.deps.config.repoRoots ?? [],
            changeState: async (q) => {
              try {
                const r = await this.deps.rpc(msg.shiftId, 'hygiene.change_state', q);
                return r.ok
                  ? ((r.result as { state?: 'open' | 'merged' | 'closed' | null }).state ?? null)
                  : null;
              } catch {
                return null;
              }
            },
            ...this.devopsAppAuth(msg.postAs),
            signOff: (url: string) => signOffFor(msg.postAs, url),
            postAs: (url: string) => boundPostAsFor(msg.postAs, url, this.deps.appProbe),
            ...(identity ? { identity: { name: identity.name, email: identity.email } } : {}),
          });
      const routine = await this.hygieneContainers(msg.shiftId);
      // the maintenance permission (grant on for this shift's organization): the leftover test containers too
      let containers = routine;
      let maintenanceLine = '';
      const org = msg.orgId;
      if (routine && !routine.skipped && org && this.maintenanceOn(org, 'test.container.cleanup')) {
        const swept = await this.maintenanceSweep(msg.shiftId, org, false);
        if (swept) {
          containers = {
            ...routine,
            maintenance: { removed: swept.removed, ...(swept.refused ? { refused: swept.refused } : {}) },
          };
          maintenanceLine = `\n${maintenanceSweepLine(swept)}`;
        }
      }
      const withContainers = containers ? { ...run.report, containers } : run.report;
      summary = containers
        ? `${run.summary}\nContainers: removed ${containers.removed.length}, ${containers.findings.length} listed on the Desk${containers.skipped ? ` (${containers.skipped})` : ''}.${maintenanceLine}`
        : run.summary;
      report = {
        kind: 'outcome',
        outcomeId: 'devops_done',
        note: summary,
        data: { summary, commands: run.commands, hygiene: withContainers },
      } as ShiftReport;
    } catch (err) {
      summary = `Repository hygiene could not run: ${err instanceof Error ? err.message : String(err)}`;
      report = {
        kind: 'outcome',
        outcomeId: 'devops_done',
        note: summary,
        data: { summary, commands: [] },
      } as ShiftReport;
    }
    const r = await this.submit(s, report);
    this.flushProgress(s);
    const accepted = 'accepted' in r && r.accepted;
    const endedFrame = this.deps.transport.send('shift.ended', {
      shiftId: msg.shiftId,
      outcome: accepted ? 'reported' : 'no_report',
      exitCode: 0,
      durationMs: Date.now() - started,
      usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0 },
      finalText: summary.slice(0, 4000),
      guardViolations: [],
    });
    this.deps.onShiftEnded?.(msg.shiftId, typeof endedFrame === 'string' ? endedFrame : undefined);
  }

  /** GWP-183: the hygiene container scan (never throws). Removes only containers of finished requests and expired keeps. */
  private async hygieneContainers(shiftId: string): Promise<HygieneContainers | undefined> {
    const gate = this.deps.dockerGate?.();
    if (!gate)
      return {
        skipped: this.deps.dockerUnavailable?.() ?? 'Docker is not available on this computer',
        removed: [],
        findings: [],
      };
    try {
      const active = this.activeRequestIds();
      const runEnvs = this.deps.runs?.hygieneRunEnvs(gate.instance);
      return await scanContainers(dockerApi(gate.upstream), {
        ...(runEnvs
          ? {
              runEnvs: {
                ...runEnvs,
                // GWP-277: what the server says about the environments; a failed ask removes nothing
                states: async (envIds: string[], requestIds: string[]) => {
                  const r = await this.deps.rpc(shiftId, 'hygiene.run_envs', { envIds, requestIds });
                  if (!r.ok) throw new Error(r.error ?? 'hygiene.run_envs failed');
                  return r.result as RunEnvStates;
                },
              },
            }
          : {}),
        instance: gate.instance,
        now: Date.now,
        log: this.log,
        activeRequestIds: active,
        runOwnedPorts: new Set(this.deps.runs?.ownedPorts() ?? []),
        requestStates: async (ids) => {
          try {
            const r = await this.deps.rpc(shiftId, 'hygiene.request_states', { ids });
            return r.ok ? ((r.result as { states?: Record<string, string | null> }).states ?? {}) : {};
          } catch {
            return {};
          }
        },
      });
    } catch (err) {
      return {
        skipped: `container scan failed: ${err instanceof Error ? err.message : String(err)}`,
        removed: [],
        findings: [],
      };
    }
  }

  /** The maintenance permission for this organization and action, read again on every call (absent deps: off). */
  private maintenanceOn(orgId: string, kind: MaintenanceKind): boolean {
    try {
      return this.deps.maintenanceAllowed?.(orgId, kind) === true;
    } catch {
      return false;
    }
  }

  /**
   * One action done (or refused) under the maintenance permission: the workstation's local DevOps log, and the server's
   * (workstation and organization view) when it stores maintenance entries. Never through `recordDevopsAudit`, which drops
   * maintenance entries on purpose.
   */
  recordMaintenance(a: {
    orgId: string;
    kind: MaintenanceKind;
    sessionRef: string;
    decision: 'allowed' | 'refused';
    command: string;
  }): void {
    const entry = maintenanceActionEntry({ ...a, command: redactCommand(a.command) });
    try {
      const file = join(this.deps.paths.logs, 'devops-audit.jsonl');
      mkdirSync(dirname(file), { recursive: true });
      appendFileSync(file, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
    } catch {
      // the server copy below is still sent
    }
    if (this.deps.serverTakesMaintenance?.() === true)
      void this.deps.transport.send('devops.audit', { entries: [entry] });
  }

  /**
   * The leftover test containers of one organization under the maintenance permission (`test.container.cleanup`). The
   * caller checked the permission; the sweep asks again before each removal. Each removal goes into the DevOps log.
   */
  private async maintenanceSweep(shiftId: string, orgId: string, dryRun: boolean): Promise<MaintenanceSweep> {
    const gate = this.deps.dockerGate?.();
    if (!gate)
      return {
        removed: [],
        kept: [],
        refused: this.deps.dockerUnavailable?.() ?? 'Docker is not available on this computer',
      };
    const runEnvs = this.deps.runs?.hygieneRunEnvs(gate.instance);
    const swept = await maintenanceContainerSweep(dockerApi(gate.upstream), {
      instance: gate.instance,
      now: Date.now,
      log: this.log,
      orgId,
      inUseRequestIds: this.inUseRequestIds(),
      runningShiftIds: this.runningShiftIds(),
      runOwnedPorts: new Set(this.deps.runs?.ownedPorts() ?? []),
      ...(runEnvs ? { runEnvs: { envOf: runEnvs.envOf, liveEnvIds: runEnvs.liveEnvIds } } : {}),
      scope: async (requestIds, envIds) => {
        const r = await this.deps.rpc(shiftId, 'maintenance.container_scope', { requestIds, envIds });
        if (!r.ok) throw new Error(r.error ?? 'maintenance.container_scope failed');
        const res = (r.result ?? {}) as { requests?: unknown; envs?: unknown };
        const ids = (v: unknown) =>
          Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
        return { requests: ids(res.requests), envs: ids(res.envs) };
      },
      allowed: () => this.maintenanceOn(orgId, 'test.container.cleanup'),
      ...(dryRun ? { dryRun: true } : {}),
    });
    if (!dryRun)
      for (const r of swept.removed)
        this.recordMaintenance({
          orgId,
          kind: 'test.container.cleanup',
          sessionRef: shiftId,
          decision: 'allowed',
          command: maintenanceRemovalText(r),
        });
    return swept;
  }

  /**
   * A maintenance verb that changes the machine, asked by a read-only scan: refused and logged like the other refusals at
   * this dispatch point. The permission is never read (neither `maintenance.allowed` nor `maintenanceAllowed/Refusal`).
   * The log line is built from the verb only; without an organization nothing is logged.
   */
  private refuseMaintenanceInScan(s: ActiveShift, method: string): IpcRpcResponse {
    const kind = KIND_OF[method];
    if (kind && s.msg.orgId)
      this.recordMaintenance({
        orgId: s.msg.orgId,
        kind,
        sessionRef: s.msg.shiftId,
        decision: 'refused',
        command: `${method} refused: not available in a read-only scan (the maintenance permission was not checked)`,
      });
    return { ok: false, error: scanRpcRefusal(method) };
  }

  /** `aom maintenance containers [--dry-run]` from a DevOps request shift. */
  private async maintenanceContainersRpc(
    s: ActiveShift,
    params: Record<string, unknown>,
  ): Promise<IpcRpcResponse> {
    const org = s.msg.orgId;
    if (s.msg.kind !== 'devops' || s.msg.agent.isDevops !== true || !org)
      return { ok: false, error: MAINTENANCE_DEVOPS_ONLY };
    const dryRun = params.dryRun === true;
    if (!this.maintenanceOn(org, 'test.container.cleanup')) {
      if (!dryRun)
        this.recordMaintenance({
          orgId: org,
          kind: 'test.container.cleanup',
          sessionRef: s.msg.shiftId,
          decision: 'refused',
          command: `remove leftover test containers: ${this.deps.maintenanceRefusal?.(org, 'test.container.cleanup') ?? 'the maintenance permission is off'}`,
        });
      return { ok: false, error: MAINTENANCE_CONTAINERS_OFF };
    }
    const swept = await this.maintenanceSweep(s.msg.shiftId, org, dryRun);
    return {
      ok: true,
      result: {
        message: maintenanceSweepLine(swept, dryRun),
        removed: swept.removed.map((r) => ({
          name: r.name,
          image: r.image,
          ageDays: r.ageDays,
          ok: r.ok,
          ...(r.error ? { error: r.error } : {}),
        })),
        kept: swept.kept.slice(0, 50),
        ...(swept.refused ? { refused: swept.refused } : {}),
        ...(dryRun ? { dryRun: true } : {}),
      },
    };
  }

  /**
   * `aom maintenance ci-rerun` from a DevOps request shift: the permission first (off: refused, nothing sent), then the
   * server re-runs the CI checks through its normal CI path. The server writes the request and the result to the DevOps
   * log; the runner keeps its local line.
   */
  private async maintenanceCiRerunRpc(
    s: ActiveShift,
    params: Record<string, unknown>,
  ): Promise<IpcRpcResponse> {
    const org = s.msg.orgId;
    if (s.msg.kind !== 'devops' || s.msg.agent.isDevops !== true || !org)
      return { ok: false, error: MAINTENANCE_DEVOPS_ONLY };
    const target = ciRerunTarget(params);
    if ('error' in target) return { ok: false, error: target.error };
    const what = `CI re-run of ${ciRerunTargetText(target)}`;
    if (!this.maintenanceOn(org, 'ci.rerun')) {
      this.recordMaintenance({
        orgId: org,
        kind: 'ci.rerun',
        sessionRef: s.msg.shiftId,
        decision: 'refused',
        command: `${what}: ${this.deps.maintenanceRefusal?.(org, 'ci.rerun') ?? 'the maintenance permission is off'}`,
      });
      return { ok: false, error: MAINTENANCE_CI_OFF };
    }
    const { kind: _kind, ...rest } = target;
    const r = await this.deps.rpc(s.msg.shiftId, 'maintenance.ci_rerun', { target: target.kind, ...rest });
    const message = r.ok
      ? String((r.result as { message?: unknown } | undefined)?.message ?? `${what}: requested`)
      : `${what}: ${r.error ?? 'refused'}`;
    // local line only: the server writes its own entry of the request (one record there)
    const entry = maintenanceActionEntry({
      orgId: org,
      kind: 'ci.rerun',
      sessionRef: s.msg.shiftId,
      decision: r.ok ? 'allowed' : 'refused',
      command: redactCommand(message),
    });
    try {
      const file = join(this.deps.paths.logs, 'devops-audit.jsonl');
      mkdirSync(dirname(file), { recursive: true });
      appendFileSync(file, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
    } catch {}
    return r;
  }

  /**
   * GWP-164 / GWP-183: what a `devops_done` report says about the conflict move and the containers is the runner's
   * measurement; whatever the agent sent for them is dropped.
   */
  async withRequestContainers<R extends Extract<ShiftReport, { kind: 'outcome' }>>(
    s: ActiveShift,
    report: R,
  ): Promise<R> {
    if (!report.data) return report;
    const { conflictMove: _forgedMove, containers: _forgedContainers, ...clean } = report.data;
    const { msg } = s;
    const listed =
      msg.devops && !msg.devops.hygiene && s.docker?.state === 'gate'
        ? await this.requestContainersFor(s)
        : null;
    return {
      ...report,
      ...(listed?.line ? { note: `${report.note.trimEnd()}\n\n${listed.line}`.slice(0, 20000) } : {}),
      data: {
        ...(s.conflictMove ? { ...clean, conflictMove: s.conflictMove } : clean),
        ...(listed?.containers ? { containers: listed.containers } : {}),
        ...(listed?.line && typeof clean.summary === 'string'
          ? { summary: `${clean.summary.trimEnd()}\n\n${listed.line}`.slice(0, 20000) }
          : {}),
      },
    };
  }

  /** GWP-183: the containers of this DevOps request now (kept and to be removed), for its result. Never throws. */
  private async requestContainersFor(s: ActiveShift): Promise<{
    containers: {
      kept: KeptContainer[];
      removing: Array<{ id: string; name: string; image: string; keepRejected?: string }>;
    };
    line: string;
  } | null> {
    if (s.docker?.state !== 'gate' || !s.msg.devops) return null;
    try {
      const api = dockerApi(s.docker.gate.upstream);
      const r = await Promise.race([
        requestContainers(api, {
          instance: s.docker.gate.instance,
          requestId: s.msg.devops.requestId,
          now: Date.now,
        }),
        new Promise<null>((res) => setTimeout(() => res(null), 2000).unref()),
      ]);
      if (!r || (!r.kept.length && !r.removing.length)) return null;
      const parts: string[] = [];
      for (const k of r.kept) parts.push(`kept ${k.name} until ${k.until} (${k.reason})`);
      if (r.removing.length)
        parts.push(`removed at the end of the request: ${r.removing.map((c) => c.name).join(', ')}`);
      for (const c of r.removing)
        if (c.keepRejected) parts.push(`keep refused for ${c.name} (${c.keepRejected})`);
      return { containers: r, line: `Containers: ${parts.join('; ')}.` };
    } catch {
      return null;
    }
  }

  /** GWP-34: `aom devops-still-needed --checked` in a held re-check: the request keeps waiting; the session ends. */
  private devopsStillNeeded(s: ActiveShift, params: Record<string, unknown>): IpcRpcResponse {
    if (!s.recheckOnly)
      return {
        ok: true,
        result: { message: 'Only a re-check session uses this; carry on with the request.' },
      };
    const checked =
      typeof params.checked === 'string'
        ? params.checked
            .replace(/[\p{Cc}\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/gu, ' ')
            .trim()
            .slice(0, 500)
        : '';
    s.recheckStill = checked || 'still needed';
    setTimeout(() => void s.session?.stop('recheck_done'), 1_000).unref?.();
    return { ok: true, result: { message: 'Noted: it keeps waiting. Stop now.' } };
  }

  /**
   * quiet-approvals R1: `aom devops-outside --why --needs` in the box. The session ends; at its end the runner holds the
   * same shift start as one `devops.task` with the reason, so one local yes runs it outside the box.
   */
  private devopsOutside(s: ActiveShift, params: Record<string, unknown>): IpcRpcResponse {
    // GWP-443: a runtime that cannot work outside the box (opencode) is never told the owner will be asked; the session
    // goes on and reports what it could not do (the runner's holdOutside refuses the same ask as a backstop)
    const outer = this.outerProblemOf(s.msg);
    if (outer)
      return {
        ok: false,
        error: `This request cannot work outside the box: ${outer}. Nothing was asked and this session goes on: ${NO_OUTSIDE_REPORT}`,
      } as IpcRpcResponse;
    const clean = (v: unknown) =>
      typeof v === 'string'
        ? v.replace(/[\p{Cc}\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/gu, ' ').trim()
        : '';
    const why = clean(params.why).slice(0, 2000);
    const needs = clean(params.needs).slice(0, 500);
    if (!why || !needs) return { ok: false, error: `usage: ${OUTSIDE_HINT}` } as IpcRpcResponse;
    if (s.devopsOutside) return { ok: true, result: { message: 'Already asked. Stop now.' } };
    // p3 card 8 (a, c): each `--write` folder is checked HERE, before anything is held: a folder no yes could open is never
    // asked for (and one above the ceiling raises the local step, b)
    const asked = Array.isArray(params.writes) ? (params.writes as unknown[]) : [];
    if (asked.length > 8)
      return { ok: false, error: 'at most 8 --write folders in one ask' } as IpcRpcResponse;
    const writes: string[] = [];
    const refused: string[] = [];
    for (const w of asked) {
      const r = this.outsideWriteCheck(s, w);
      if ('refused' in r) refused.push(r.refused);
      else if (!writes.includes(r.folder)) writes.push(r.folder);
    }
    if (asked.length && !writes.length)
      return {
        ok: false,
        error: `${refused.join('\n')}\nNothing to approve: name it in \`aom devops-done\` and say the write was not done; ask again without \`--write\` for other outside work.`,
      } as IpcRpcResponse;
    const unasked = writes.length > 0 && this.deps.devopsOutsideUnasked?.(s.msg) === true;
    s.devopsOutside = { why, needs, ...(writes.length && !unasked ? { writes } : {}) };
    this.addProgress(s, 'status', `asked to work outside the box: ${needs}`);
    setTimeout(() => void s.session?.stop('devops_outside'), 1_000).unref?.();
    const notes = [
      ...(refused.length ? [`Not asked for (no yes opens them): ${refused.join('; ')}.`] : []),
      ...(unasked
        ? [
            'This computer runs DevOps requests outside the box without asking: the --write folders are NOT opened; name them in `aom devops-done`.',
          ]
        : []),
    ];
    return {
      ok: true,
      result: {
        message: [
          'Asked. This session ends now; the owner is asked once on this computer, and the request then continues outside the box. Stop now.',
          ...notes,
        ].join(' '),
      },
    };
  }

  /**
   * p3 card 8 (a, S2): one `--write` folder of `aom devops-outside`: a full path (no \`~\`, no $HOME, no control or bidi
   * characters, at most 4000 characters, so the folder shown is the folder opened), not an existing file, never a refused
   * folder (\`pathGrantRefusal\`), under a ceiling root (else the local "needs a change on your computer" step, b) and
   * passing \`grantPrecheck\`, on Linux. The box checks it again when it opens it.
   */
  private outsideWriteCheck(s: ActiveShift, raw: unknown): { folder: string } | { refused: string } {
    if (typeof raw !== 'string' || !raw) return { refused: '--write needs a full path' };
    const shown = raw.slice(0, 200);
    if (raw.length > 4000) return { refused: `${shown}...: longer than 4000 characters` };
    if (/[\p{Cc}\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/u.test(raw))
      return { refused: `${JSON.stringify(shown)}: contains control or direction characters` };
    if (!isAbsolute(raw) || /~|\$\{?HOME\b/.test(raw))
      return {
        refused: `${shown}: write the full path from / (\`~\` and $HOME are your private box home)`,
      };
    if (process.platform !== 'linux') return { refused: `${shown}: folders are opened only on Linux` };
    const g = resolve(raw);
    try {
      if (existsSync(g) && !statSync(g).isDirectory())
        return { refused: `${g}: an existing file; name the folder it is in` };
    } catch {
      return { refused: `${g}: cannot be checked` };
    }
    const nl = {
      home: homedir(),
      policyRoot: localPolicyDir(),
      worktrees: this.deps.paths.worktrees,
      runnerRoot: this.deps.paths.root,
    };
    const deny = pathGrantRefusal(g, { ...nl, accountHome: accountHome() });
    if (deny) return { refused: `${g} is never opened for writing: ${deny}` };
    const roots = this.deps.ceilingRoots?.() ?? [];
    if (!roots.some((r) => underRoot(g, resolve(r)) || underRoot(realBase(g), realBase(r)))) {
      if (s.msg.devops?.requestId) this.deps.ceilingStep?.(s.msg.devops.requestId, s.msg.shiftId, g);
      return {
        refused: `${g} is above the limit set on this computer: the owner was asked on the Desk to change it there`,
      };
    }
    const why = grantPrecheck(g, { roots, nl, avoid: [], accountHome: accountHome() });
    if (why) return { refused: why };
    return { folder: g };
  }

  /** What routine housekeeping (devops/housekeeping.ts) reuses of the DevOps hygiene routine: ledger and app auth. */
  housekeepingDeps(plan: PostAsPlan | null | undefined): Pick<HygieneDeps, 'appAuth' | 'ledger' | 'postAs'> {
    return {
      ledger: this.ledger,
      postAs: (url) => boundPostAsFor(plan, url, this.deps.appProbe),
      ...this.devopsAppAuth(plan),
    };
  }

  /** Per-repository app auth of a DevOps shift's plan; empty for a runner without post-as credentials. */
  private devopsAppAuth(plan: PostAsPlan | null | undefined): Pick<HygieneDeps, 'appAuth'> {
    const creds = this.deps.shiftCredentials?.(plan);
    if (!creds?.appFor) return {};
    const appFor = creds.appFor.bind(creds);
    return {
      appAuth: async (url) => {
        const app = appFor(url);
        if (!app) return null;
        const a = await creds.auth(url);
        return { ...a, identity: { name: app.botName, email: app.botEmail } };
      },
    };
  }

  /**
   * GWP-6: the registered project clones of this workstation whose origin is on this computer or the local network,
   * for the DevOps prompt. The host is read from the registered url (the server's), the folder from the runner's scan.
   */
  private async brokerClonesOf(msg: ShiftStartMsg): Promise<BrokerClone[]> {
    const out: BrokerClone[] = [];
    for (const r of msg.devops?.registeredRepos ?? []) {
      const o = parseOrigin(r.remoteUrl);
      if (!('host' in o)) continue;
      const cls = await classifyOriginHost(o.host).catch(() => null);
      if (cls !== 'private' && cls !== 'loopback') continue;
      const found = await this.deps.findRepo(r.remoteUrlNormalized).catch(() => undefined);
      if (!found?.localPath) continue;
      out.push({
        projectKey: r.projectKey,
        repo: r.name,
        dir: found.localPath,
        endpoint: `${o.host}:${o.port}`,
      });
    }
    return out;
  }

  /**
   * `aom git push|fetch --repo <dir>` of the DevOps engineer: the runner talks to origin, so an app repository is
   * reached with the app's token (the agent never sees it), and a repository not on an app with plain git, exactly as
   * the engineer's own `git push` would. No force, no options in refspecs, no delete of a main branch.
   */
  private async devopsGit(
    s: ActiveShift,
    method: string,
    params: Record<string, unknown>,
  ): Promise<IpcRpcResponse> {
    const denied = (error: string): IpcRpcResponse => ({ ok: false, error });
    const repo = typeof params.repo === 'string' ? params.repo : '';
    if (!repo) return denied('usage: aom git push|fetch --repo <dir> [<refspec>...]');
    const real = (p: string): string => {
      try {
        return realpathSync(p);
      } catch {
        return resolve(p);
      }
    };
    // GWP-6: by real path, and never the temporary folder: a DevOps box writes `<agentTmpRoot>/aom-<hash>` and so the
    // `.git/config` of a clone there, which would start programs on this workstation
    const dir = real(resolve(repo));
    const inside = (p: string, r: string): boolean => p === r || p.startsWith(`${r}/`);
    const roots = [...(this.deps.config.repoRoots ?? []), this.deps.paths.worktrees].map((r) => real(r));
    if (!roots.some((r) => inside(dir, r)))
      return denied(`${repo} is not inside a repository folder or a worktree of this Guildwise app`);
    let agentIds: string[] = [];
    try {
      agentIds = readdirSync(this.deps.paths.agents);
    } catch {
      // no agent folder yet
    }
    const agentTmps = [s.msg.agent?.agentId, ...agentIds]
      .filter((id): id is string => typeof id === 'string' && id.length > 0)
      .map((id) => real(agentTmpDir(this.deps.paths, id)));
    if (inside(dir, real(this.deps.paths.agents)) || agentTmps.some((t) => inside(dir, t)))
      return denied(`${repo} is in a folder an agent can write: the Guildwise app does not run git there`);
    // review 22-3: a clone in a folder a DevOps box could write holds box-written config; the runner's git never runs there
    const granted = inGrantFolder(dir, grantFolders(this.deps.paths.root));
    if (granted)
      return denied(
        `${repo} is in ${granted}, a folder opened for DevOps to write: the Guildwise app does not run git there. Work in the clone the Guildwise app made (it clones project repositories itself).`,
      );
    const refspecs = Array.isArray(params.refspecs)
      ? params.refspecs.filter((r): r is string => typeof r === 'string' && r.length > 0)
      : [];
    const op = method === 'git.push' ? 'push' : 'fetch';
    const plan = devopsPushPlan(
      op,
      refspecs,
      params.delete === true,
      params.tags === true,
      devopsGuardFor(s.msg)?.protectedBranches ?? [],
    );
    if ('error' in plan) return denied(plan.error);
    // check first, then act: any refusal below runs no git network command
    const refuse = (why: string): IpcRpcResponse => {
      // `why` names a key (its subsection redacted) or a host, never a value of the configuration
      this.addProgress(s, 'status', `aom git ${op} --repo ${repo}: refused (${why})`);
      return denied(why);
    };
    // GWP-6: origin as written in the clone's own file (includes and insteadOf off), never `git remote get-url`
    const cfg = await readCloneConfig(dir);
    if ('error' in cfg) return refuse(cfg.error);
    const url = cfg.origin.trim();
    if (!url) return denied(`${repo} has no origin`);
    const origin = parseOrigin(url);
    if ('error' in origin) return refuse(origin.error);
    if ('local' in origin && !allowLocalRemotes())
      return refuse('the origin is a local path: aom git serves a remote git host only');
    const creds = this.deps.shiftCredentials?.(s.msg.postAs);
    const authFor = this.shiftAuth(s.msg);
    // the runner's own ssh command for this url, asked only when a decision needs it (a core.sshCommand to compare, an ssh origin to run)
    const hasSshKey = cfg.entries.some(([k]) => k.toLowerCase() === 'core.sshcommand');
    const sshOf = async (): Promise<string | null> =>
      authFor ? ((await authFor(url).catch(() => null))?.env.GIT_SSH_COMMAND ?? null) : null;
    const runnerSsh = hasSshKey ? await sshOf() : null;
    // the credential helper the runner wrote into a clone it made over https (the gh login), compared exactly
    const hasCred = cfg.entries.some(([k]) => k.toLowerCase().startsWith('credential.'));
    const helper =
      hasCred && authFor && 'host' in origin && origin.scheme === 'https'
        ? runnerHelperOf(
            (await authFor(url).catch(() => null))?.args ?? [],
            origin.port !== 443 ? `${origin.host}:${origin.port}` : origin.host,
          )
        : null;
    let strict: { args: string[]; env: Record<string, string> } | null = null;
    if ('host' in origin) {
      const cls = await classifyOriginHost(origin.host);
      if (typeof cls === 'object') return refuse(cls.error);
      if (cls === 'forbidden')
        return refuse(
          `origin host ${origin.host} is an address the Guildwise app never reaches (link-local or reserved)`,
        );
      const t1 = tier1Refusal(cfg.entries, runnerSsh, helper);
      if (t1) return refuse(t1);
      if (cls === 'public') {
        const rw = await rewriteTargetRefusal(cfg.entries, allowLocalRemotes());
        if (rw) return refuse(rw);
      } else {
        const t2 = tier2Refusal(cfg.entries, runnerSsh, helper);
        if (t2) return refuse(t2);
        const repos = s.msg.devops?.registeredRepos;
        if (!repos)
          return refuse(
            'this server does not send the registered repositories; update the server to use the broker for a self-hosted git server',
          );
        const registered = registeredMatch(origin, repos);
        if ('error' in registered) return refuse(registered.error);
        strict = hardenedBrokerEnv(origin, origin.scheme === 'ssh' ? await sshOf() : null);
      }
    } else {
      // a local origin (tests only) still must not carry a key that starts a program
      const t1 = tier1Refusal(cfg.entries, runnerSsh, helper);
      if (t1) return refuse(t1);
    }
    const brokered = async (): Promise<IpcRpcResponse> => {
      if (strict && (await liveWriter(dir)))
        return refuse(
          'a card session is running in this clone (live writer); try again when it has finished',
        );
      const app = strict ? null : (creds?.appFor?.(url) ?? null);
      let auth = strict ?? { args: [] as string[], env: {} as Record<string, string> };
      if (creds && app) {
        const refusal = creds.originRefusal(url);
        if (refusal) return denied(refusal);
        try {
          auth = await creds.auth(url);
        } catch (err) {
          if (!(err instanceof AppIdentityError)) throw err;
          const entry = postAsFor(s.msg.postAs, normalizeRemoteUrl(url));
          return denied(
            appIdentityWire(
              inContext(err, {
                ...(entry?.projectKey ? { projectKey: entry.projectKey } : {}),
                operation: plan.operation,
                repo: repoNameOf(normalizeRemoteUrl(url)),
              }),
            ),
          );
        }
      }
      return this.devopsGitRun(s, { dir, repo, op, plan, refspecs, params, auth, app });
    };
    return strict ? withRepoLock(cfg.cloneRoot, brokered) : brokered();
  }

  private async devopsGitRun(
    s: ActiveShift,
    c: {
      dir: string;
      repo: string;
      op: 'push' | 'fetch';
      plan: { args: string[]; operation: string };
      refspecs: string[];
      params: Record<string, unknown>;
      auth: { args: string[]; env: Record<string, string> };
      app: { label: string } | null;
    },
  ): Promise<IpcRpcResponse> {
    const denied = (error: string): IpcRpcResponse => ({ ok: false, error });
    const { dir, repo, op, plan, refspecs, params, auth, app } = c;
    // gate-fixes-2 B4 / Rule A: protected branches and tags go by the shas the runner checked
    let args = plan.args;
    let refspecsOut = refspecs;
    if (op === 'push' && params.delete !== true) {
      const resolved = await resolveBrokerPush(
        dir,
        refspecs,
        devopsGuardFor(s.msg)?.protectedBranches ?? [],
        auth,
      );
      if ('error' in resolved) return denied(resolved.error);
      if (resolved.refspecs.length === 0) return { ok: true, result: { message: 'nothing to push' } };
      args = ['push', 'origin', '--', ...resolved.refspecs];
      refspecsOut = resolved.refspecs;
    }
    // D1: a push leaves from the runner's private repository, never from the clone the DevOps session can write
    const r =
      op === 'push'
        ? await brokerPushFromPrivate(dir, { refspecs: refspecsOut, del: params.delete === true, auth })
        : await git(dir, [...auth.args, ...args], { env: auth.env });
    this.addProgress(s, 'status', `aom git ${op} --repo ${repo}: ${r.exitCode === 0 ? 'done' : 'failed'}`);
    if (r.exitCode !== 0) return denied(redactGitError(r.stderr || r.stdout || `git ${op} failed`));
    return {
      ok: true,
      result: {
        message: (r.stderr || r.stdout).trim() || `${op} done${app ? ` as the app ${app.label}` : ''}`,
      },
    };
  }

  /**
   * Rolls the card worktree back to `target` (`resetReadOnlyWorktree`, fail closed). When it does not complete, the shift
   * ends with `readonly_rollback_failed` and the card says which branch should be where. Returns true when something
   * was undone.
   */
  private async rollBack(s: ActiveShift, target: string, what: string): Promise<boolean> {
    const wt = s.worktree;
    if (!wt) return false;
    try {
      return await resetReadOnlyWorktree({
        worktree: wt.path,
        branchName: wt.branchName,
        startSha: target,
        otherShiftsUse: otherShiftsUse(wt.path, s.msg.shiftId),
      });
    } catch (err) {
      const why = err instanceof RollbackError ? err.message : String(err);
      const v = {
        rule: 'readonly_rollback_failed',
        detail: `the ${what} of ${wt.branchName} to ${target.slice(0, 8)} did not complete: ${why}`,
      };
      if (!s.guardViolations.some((x) => x.rule === v.rule && x.detail === v.detail))
        s.guardViolations.push(v);
      this.log.error(`${s.msg.brief.card.ref} shift ${s.msg.shiftId}: ${v.detail}`);
      await this.submit(s, {
        kind: 'comment',
        note: `The Guildwise app could not roll ${wt.branchName} back to ${target.slice(0, 8)} after this shift: ${why}. The branch may still hold changes this shift was not allowed to make; it should be at ${target}.`,
      }).catch(() => undefined);
      return false;
    }
  }

  /**
   * GWP-317 G1: a committing role that may not move its branch rewrote it below its restore point (a `reset --soft`, an
   * amend of an earlier commit): the branch goes back to the restore point, the shift ends with `history_rewritten`
   * and the card says what was discarded.
   */
  private async undoHistoryRewrite(s: ActiveShift, input: GuardInput): Promise<void> {
    const wt = s.worktree;
    const restoreSha = s.restoreSha ?? s.startSha;
    if (!wt || !restoreSha) return;
    const moved = await branchRewritten({
      worktree: wt.path,
      branchName: wt.branchName,
      restoreSha,
      cardRef: s.msg.brief.card.ref,
      baseBranch: wt.baseBranch,
    });
    if (!moved) return;
    const from = moved.from.slice(0, 8);
    const to = moved.to.slice(0, 8) || 'nothing';
    const v = {
      rule: 'history_rewritten',
      detail: `${input.roleKey} moved ${wt.branchName} from ${from} to ${to}, which does not descend from it`,
    };
    if (!s.guardViolations.some((x) => x.rule === v.rule && x.detail === v.detail)) s.guardViolations.push(v);
    this.log.warn(`${s.msg.brief.card.ref} shift ${s.msg.shiftId}: ${v.detail}; resetting it`);
    // (a failed rollback already said so on the card)
    if (!(await this.rollBack(s, restoreSha, 'history rollback'))) return;
    await this.submit(s, {
      kind: 'comment',
      note: `The Guildwise app reset ${wt.branchName} from ${to} back to ${from}: a ${input.roleKey} shift may not rewrite the branch below its starting point. Changes of this shift after ${from} were discarded.`,
    }).catch(() => undefined);
  }

  /**
   * After an accepted report of a committing role, its branch tip (signed, committed by the runner) is the new restore
   * point of `undoHistoryRewrite`; only when it descends from the current one, so a rewrite never becomes the baseline.
   */
  private async advanceRestorePoint(s: ActiveShift): Promise<void> {
    const wt = s.worktree;
    const current = s.restoreSha ?? s.startSha;
    if (!wt || !current || !s.msg.agent.permissions.mayCommit) return;
    const tip = (
      await git(wt.path, ['rev-parse', '--verify', '-q', `refs/heads/${wt.branchName}`])
    ).stdout.trim();
    if (!tip || tip === current) return;
    const moved = await branchRewritten({
      worktree: wt.path,
      branchName: wt.branchName,
      restoreSha: current,
      cardRef: s.msg.brief.card.ref,
      baseBranch: wt.baseBranch,
    }).catch(() => ({ from: current, to: tip }));
    if (!moved) s.restoreSha = tip;
  }

  /**
   * `aom git update-branch [--resolve | --abort]` (and `aom git verify-merge` after `--resolve`): the builder's update of
   * the card branch with origin's working branch, run by the runner outside the box. Allowed only when the server offered
   * it (`prepare.updateBranchCommand`) without a refusal, for a role that commits and edits, never for a stacked card.
   */
  private async updateBranchGit(s: ActiveShift, params: Record<string, unknown>): Promise<IpcRpcResponse> {
    const { msg } = s;
    const denied = (error: string): IpcRpcResponse => ({ ok: false, error });
    // the merge of a later game upload is verified the same way, whether or not the update command is offered
    const gameFilesVerify = params.mode === 'verify' && s.inShiftUpdate?.source === 'game_files';
    const refusal = gameFilesVerify ? null : updateBranchRefusal(msg);
    if (refusal) return denied(refusal);
    if (!s.worktree) return denied('this shift has no card worktree');
    const wt = s.worktree;
    const offer = msg.kind === 'card' ? msg.prepare.updateBranchCommand : undefined;
    const working = offer?.workingBranch ?? wt.baseBranch;
    const mode = params.mode;
    let r: UpdateBranchCommandResult;
    if (mode === 'verify') {
      const target = s.inShiftUpdate?.target;
      const v = await architectVerifyMerge({
        worktree: wt.path,
        branchName: wt.branchName,
        ref: msg.brief.card.ref,
        recordMainSha: () => undefined,
        startMainSha: () => target,
      });
      r = {
        reply: v.ok
          ? {
              ok: true,
              message: gameFilesVerify
                ? "The merge of the person's new game files is complete."
                : `The merge of origin's ${working} is complete.`,
            }
          : v,
      };
      if (v.ok && gameFilesVerify && s.inShiftUpdate) {
        s.inShiftUpdate = { ...s.inShiftUpdate, state: 'done' };
        this.persist(s);
      } else if (v.ok && s.inShiftUpdate && target) {
        s.inShiftUpdate = { ...s.inShiftUpdate, state: 'done' };
        s.baseSha = target;
        await this.recordBaseTips(s, true);
        this.persist(s);
      }
    } else {
      if (mode !== 'update' && mode !== 'resolve' && mode !== 'abort')
        return denied('usage: aom git update-branch [--resolve | --abort]');
      r = await updateBranchInShift(
        {
          worktree: wt.path,
          workingBranch: working,
          ref: msg.brief.card.ref,
          commitAs: msg.commitAs ?? null,
          postAs: boundPostAsFor(msg.postAs, msg.worktree?.remoteUrlNormalized, this.deps.appProbe),
          ...(this.shiftAuth(msg) ? { auth: this.shiftAuth(msg) } : {}),
          ...(this.signOffOn(s) ? { signOff: true } : {}),
          ...(s.inShiftUpdate?.state === 'merging' ? { merging: true } : {}),
          ...(s.session?.writeScope
            ? {
                scopeCheck: (files: string[]) =>
                  outsideScope(wt.path, s.session?.writeScope ?? { dirs: [], files: [] }, files),
              }
            : {}),
        },
        mode,
      );
      if (r.logDetail) this.log.warn(`${msg.brief.card.ref}: aom git update-branch: ${r.logDetail}`);
      if (r.moved) {
        if (!s.mainShas.includes(r.moved.tip)) s.mainShas.push(r.moved.tip);
        s.baseSha = r.moved.tip;
        s.inShiftUpdate = { from: r.moved.from, target: r.moved.tip, state: 'done' };
        await this.recordBaseTips(s, true);
        this.persist(s);
      } else if (r.merging) {
        if (!s.mainShas.includes(r.merging.tip)) s.mainShas.push(r.merging.tip);
        s.inShiftUpdate = { from: r.merging.from, target: r.merging.tip, state: 'merging' };
        this.persist(s);
      } else if (r.aborted && s.inShiftUpdate?.state === 'merging') {
        const target = s.inShiftUpdate.target;
        s.mainShas = s.mainShas.filter((x) => x !== target);
        delete s.inShiftUpdate;
        this.persist(s);
      }
    }
    this.addProgress(
      s,
      'status',
      r.moved
        ? `aom git update-branch: moved ${r.moved.from.slice(0, 7)} → ${r.moved.to.slice(0, 7)}`
        : `aom git ${mode === 'verify' ? 'verify-merge' : 'update-branch'}: ${r.reply.ok ? 'done' : 'refused'}`,
    );
    return r.reply.ok ? { ok: true, result: { message: r.reply.message } } : denied(r.reply.error);
  }

  /** `aom git push|fetch|merge-main|verify-merge`: the architect's runner-run git (investigate stages only). */
  private async architectGit(
    s: ActiveShift,
    method: string,
    params: Record<string, unknown>,
  ): Promise<IpcRpcResponse> {
    const { msg } = s;
    const denied = (error: string): IpcRpcResponse => ({ ok: false, error });
    // a role that may not commit and edit never has the runner push or merge for it, whatever its stage is called
    if (!msg.agent.permissions.mayCommit || !msg.agent.permissions.allowedTools.includes('edit'))
      return denied('`aom git push|fetch|merge-main|verify-merge` are not available to a read-only role');
    if (msg.kind !== 'card' || !msg.brief.shift.stage.startsWith('investigate'))
      return denied(
        '`aom git push|fetch|merge-main|verify-merge` are for the architect in the Investigate & design stage',
      );
    if (!s.worktree) return denied('this shift has no card worktree');
    const main = msg.prepare.syncMain?.mainBranch ?? msg.worktree?.mainBranch;
    const ctx = {
      worktree: s.worktree.path,
      branchName: s.worktree.branchName,
      ...(main ? { mainBranch: main } : {}),
      baseBranch: s.worktree.baseBranch,
      ref: msg.brief.card.ref,
      postAs: boundPostAsFor(msg.postAs, msg.worktree?.remoteUrlNormalized, this.deps.appProbe),
      ...(this.shiftAuth(msg) ? { auth: this.shiftAuth(msg) } : {}),
      recordMainSha: (sha: string) => {
        if (!s.mainShas.includes(sha)) s.mainShas.push(sha);
        this.persist(s);
      },
      startMainSha: () => s.mainShas.at(-1),
      // path-limited edit: the box's bind mounts are fixed, so a conflict outside the scope it started with is undone
      ...(s.session?.writeScope
        ? {
            scopeCheck: (files: string[]) =>
              outsideScope(s.worktree?.path ?? '', s.session?.writeScope ?? { dirs: [], files: [] }, files),
          }
        : {}),
    };
    let r: GitReply;
    if (method === 'git.push')
      r = await architectPush(
        ctx,
        typeof params.branch === 'string' && params.branch ? params.branch : undefined,
      );
    else if (method === 'git.fetch') r = await architectFetch(ctx);
    else if (method === 'git.merge_main') r = await architectMergeMain(ctx);
    else r = await architectVerifyMerge(ctx);
    if (r.ok && (method === 'git.fetch' || method === 'git.merge_main')) await this.recordBaseTips(s, true);
    this.addProgress(
      s,
      'status',
      `${method.replace('git.', 'aom git ').replace('_', '-')}: ${r.ok ? 'done' : 'refused'}`,
    );
    return r.ok ? { ok: true, result: { message: r.message } } : denied(r.error);
  }

  /**
   * Checks the architect's report before the card moves on: it exists, has no obvious secret and, in the repository, is
   * committed on the card branch (the commit is attached); in the vault location it is copied into the project's vault.
   */
  private async prepareInvestigation(
    s: ActiveShift,
    data: InvestigationData,
  ): Promise<{ data: InvestigationData } | { error: string }> {
    const { msg } = s;
    const wt = s.worktree?.path;
    const inv = msg.brief.investigation;
    // No card branch yet (the dependencies have not landed): the report is written in the scratch directory.
    const detached = !wt && !!inv?.readOnly;
    if (!wt && !detached) return { error: 'this shift has no card worktree' };
    // The assumption review confirms the recorded design: there is no new report to check.
    if (data.review?.decision === 'confirm' && inv?.review)
      return {
        data: {
          ...data,
          reportPath: inv.report?.reportPath ?? data.reportPath,
          location: inv.report?.location ?? data.location,
        },
      };
    if (detached && !data.assumptions?.length && !data.noAssumptions)
      return {
        error:
          'this design is made before its dependencies landed: record the assumptions you made about them (`--assumption "<assumption> | <dependency ref> | <what changes if wrong>"`, repeatable) or say there are none with `--no-assumptions "<why>"`',
      };
    const location = inv?.location ?? 'repo';
    const asked = data.reportPath.trim();
    const secretsIn = (text: string): string | null => {
      const found = scanReportForSecrets(text);
      return found.length
        ? `the report seems to contain ${found.join(', ')}: remove it (never put secrets or credentials in a report)`
        : null;
    };
    if (location === 'repo' && wt) {
      const rel = asked.replace(/\\/g, '/').replace(/^\.\//, '');
      if (!isValidReportPath(rel) || rel.startsWith('vault:'))
        return { error: `the report path '${asked}' must be a relative path inside the worktree` };
      const abs = resolve(wt, rel);
      let real: string;
      try {
        real = realpathSync(abs);
      } catch {
        return { error: `the report '${rel}' does not exist: write it, commit it and report again` };
      }
      if (!real.startsWith(`${realpathSync(wt)}/`) || !statSync(real).isFile())
        return { error: `the report '${rel}' must be a file inside the worktree` };
      const reportText = readFileSync(real, 'utf8');
      const leak = secretsIn(reportText);
      if (leak) return { error: leak };
      if ((await git(wt, ['cat-file', '-e', `HEAD:${rel}`])).exitCode !== 0)
        return {
          error: `the report '${rel}' is not committed on the card branch: \`git add\` and commit it, then report again`,
        };
      if ((await git(wt, ['status', '--porcelain', '--', rel])).stdout.trim())
        return { error: `the report '${rel}' has uncommitted changes: commit them, then report again` };
      const commit = (await git(wt, ['rev-parse', 'HEAD'])).stdout.trim();
      return {
        data: {
          reportPath: rel,
          summary: data.summary,
          location: 'repo',
          commit,
          // the design gate shows the full report to the owner (the card branch is not pushed yet)
          reportText: reportText.slice(0, REPORT_TEXT_MAX),
          ...architectFields(data),
        },
      };
    }
    // Vault location: the architect wrote the file under its scratch or temp directory; the runner copies it.
    if (location === 'vault' && (!msg.vault || !this.deps.writeVault))
      return {
        error:
          'there is no knowledge vault for this project, so a vault report cannot be saved: ask the manager to use the repository location',
      };
    const sb = s.sandbox;
    const candidates = isAbsolute(asked)
      ? [asked]
      : [sb ? join(sb.tmp, asked) : '', sb ? join(sb.scratch, asked) : '', wt ? join(wt, asked) : ''].filter(
          Boolean,
        );
    const roots = [sb?.tmp, sb?.scratch, wt].flatMap((r) => (r && existsSync(r) ? [realpathSync(r)] : []));
    let file: string | undefined;
    for (const c of candidates) {
      try {
        const real = realpathSync(c);
        if (statSync(real).isFile() && roots.some((r) => real === r || real.startsWith(`${r}/`))) {
          file = real;
          break;
        }
      } catch {
        // try the next place
      }
    }
    if (!file)
      return {
        error: `the report '${asked}' was not found in your scratch directory ($TMPDIR) or the worktree`,
      };
    const text = readFileSync(file, 'utf8');
    const leak = secretsIn(text);
    if (leak) return { error: leak };
    const rel = inv?.reportPath ?? `${msg.brief.card.ref}.md`;
    if (location === 'repo') {
      // Written before the card branch exists: the text travels with the report and the builder commits it.
      if (!isValidReportPath(rel)) return { error: `the report path '${rel}' is not a valid relative path` };
      return { data: { ...data, reportPath: rel, summary: data.summary, location: 'repo', body: text } };
    }
    if (!msg.vault || !this.deps.writeVault) return { error: 'there is no knowledge vault for this project' };
    const vaultPath = `${msg.vault.folder}/${rel}`;
    try {
      await this.deps.writeVault({
        vaultId: msg.vault.vaultId,
        path: vaultPath,
        mode: 'replace',
        content: text,
        commitMessage: `Investigation: ${msg.brief.card.title}`.slice(0, 120),
        push: true,
      });
    } catch (err) {
      return {
        error: `could not write the report into the vault: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    this.addProgress(s, 'status', `report saved in the vault: ${vaultPath}`);
    return {
      data: {
        reportPath: vaultPath,
        summary: data.summary,
        location: 'vault',
        ...architectFields(data),
      },
    };
  }

  /**
   * `aom transcript --url <url>`: finds the transcript outside the agent sandbox, writes it into the card's vault
   * (`projects/<name>/transcripts/`), sends the text to the site (for the web pages) and counts the URL as opened.
   */
  private async transcriptFetch(s: ActiveShift, params: Record<string, unknown>): Promise<IpcRpcResponse> {
    const url = typeof params.url === 'string' ? params.url.trim() : '';
    if (!/^https?:\/\//i.test(url))
      return { ok: false, error: '--url must be an http(s) URL' } as IpcRpcResponse;
    const { msg } = s;
    const result: TranscriptResult =
      msg.agent.runtime === 'mock'
        ? mockTranscript(url)
        : await fetchTranscript(url, this.deps.transcript ?? defaultTranscriptDeps());
    let path: string | undefined;
    if (result.status === 'ok' && result.text) {
      if (msg.vault && this.deps.writeVault) {
        const p = transcriptPath(msg.vault.folder, s.startedAt, result.title ?? url, url);
        try {
          await this.deps.writeVault({
            vaultId: msg.vault.vaultId,
            path: p,
            mode: 'replace',
            content: renderTranscriptFile(result, s.startedAt),
            commitMessage: `Transcript: ${result.title ?? url}`.slice(0, 120),
            push: true,
          });
          path = p;
          this.addProgress(s, 'status', `transcript saved ${p}`);
        } catch (err) {
          this.addProgress(
            s,
            'status',
            `transcript not saved to the vault: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
      // The site keeps the text for the web pages; the vault file is the durable copy.
      await this.deps
        .rpc(msg.shiftId, 'transcript.store', {
          url,
          title: result.title ?? url,
          ...(result.language ? { language: result.language } : {}),
          ...(result.autoGenerated !== undefined ? { autoGenerated: result.autoGenerated } : {}),
          ...(path ? { vaultPath: path } : {}),
          text: result.text,
          truncated: result.truncated ?? false,
        })
        .catch(() => undefined);
      // A transcript fetched here counts as opening the source (research citations, feed items).
      s.fetched.add(url);
    }
    s.transcripts.set(normalizeUrl(url), {
      ref: refOf(result, path),
      title: result.title ?? url,
    });
    return {
      ok: true,
      result: { status: result.status, path, message: renderTranscriptMessage(result, path) },
    } as IpcRpcResponse;
  }

  /** `aom publish`: checks the note (citations, opened sources, path), writes it into the card's vault and commits it. */
  private async publishNote(
    s: ActiveShift,
    request: PublishRequest,
  ): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; error: string }> {
    const { msg } = s;
    if (!msg.vault)
      return {
        ok: false,
        error:
          'there is no knowledge vault for this project (register the organization vault or a project vault in Settings, Vaults), so the note cannot be published',
      };
    if (!this.deps.writeVault) return { ok: false, error: 'this Guildwise app cannot write into a vault' };
    const sub = msg.brief.card.fields.subCategory;
    const prepared = preparePublication({
      request,
      folder: msg.vault.folder,
      card: {
        ref: msg.brief.card.ref,
        ...(typeof sub === 'string' && sub.trim() ? { subCategory: sub.trim() } : {}),
      },
      fetched: s.fetched,
      transcripts: new Map(
        [...s.transcripts].flatMap(([k, v]) =>
          v.ref.path ? [[k, { path: v.ref.path, title: v.title }]] : [],
        ),
      ),
      at: s.startedAt,
    });
    if (!prepared.ok) return prepared;
    try {
      const w = await this.deps.writeVault({
        vaultId: msg.vault.vaultId,
        path: prepared.path,
        mode: 'create',
        content: prepared.content,
        commitMessage: `Research: ${prepared.publication.title}`.slice(0, 120),
        push: true,
      });
      this.addProgress(
        s,
        'status',
        `published ${prepared.path}${w.paused ? ' (vault sync paused: it is pushed once the conflict is resolved)' : ''}`,
      );
    } catch (err) {
      return {
        ok: false,
        error: `could not write the note into the vault: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    return { ok: true, data: prepared.publication as unknown as Record<string, unknown> };
  }

  /** Sets `transcript` on every video or podcast candidate from the lookups of this shift; rejects when one was skipped. */
  private attachTranscripts(
    s: ActiveShift,
    data: Record<string, unknown>,
  ): { data: Record<string, unknown> } | { error: string } {
    const items = Array.isArray(data.items) ? (data.items as Array<Record<string, unknown>>) : [];
    const missing: string[] = [];
    const next = items.map((i) => {
      const { transcript: _agentWrote, ...rest } = i;
      if (typeof i.kind !== 'string' || typeof i.url !== 'string' || !hasTranscript(i.kind)) return rest;
      const t = s.transcripts.get(normalizeUrl(i.url));
      if (!t) {
        missing.push(i.url);
        return rest;
      }
      return { ...rest, transcript: t.ref };
    });
    if (missing.length > 0)
      return {
        error: `these video/podcast candidates have no transcript lookup: ${missing.join(', ')}. Run \`aom transcript --url <url>\` for each (it reports "no transcript available" when there is none), or leave the item out.`,
      };
    return { data: { ...data, items: next } };
  }

  /**
   * Proposes `check` suites (and, when the server asks, `unit` suites) from what the card's repository declares (once per
   * repository: the server says when).
   */
  private async proposeChecks(s: ActiveShift, cb: NonNullable<ShiftBrief['checks']>): Promise<void> {
    try {
      if (!s.worktree) return;
      const wt = s.worktree;
      const projectPath = s.msg.brief.project.projectPath ?? '.';
      const detect = (ref: string, run?: RefReader) =>
        Promise.all([
          cb.detect ? detectChecksFromRef(wt.path, ref, projectPath, run) : [],
          cb.detectUnits ? detectUnitSuitesFromRef(wt.path, ref, run) : [],
        ]).then(([c, u]) => [...c, ...u]);
      let found: Awaited<ReturnType<typeof detect>>;
      if (await hasRemote(wt.path)) {
        // GWP-80: only origin's base as read from origin at the shift start, and its tree read in the runner's private
        // merge repository (never the clone's `origin/<base>` or its object store, which sessions can write)
        const sha = s.baseFromOrigin ? s.baseSha : undefined;
        const clone = sha ? await cloneRootOf(wt.path) : null;
        if (!sha || !clone) {
          this.log.warn(
            `check proposal for ${s.msg.brief.card.ref}: origin's ${wt.baseBranch} of ${basename(clone ?? wt.path)} was not read from origin at shift start: no checks proposed`,
          );
          return;
        }
        const inMr = await withMergeRepo(clone, async (mr) => {
          if (!(await hasCommitIn(mr, sha))) {
            const got = await ingest(mr, sha, { what: `origin's ${wt.baseBranch}` });
            if (!got.ok) return { error: got.reason };
          }
          return { suites: await detect(sha, (args) => gitIn(mr, args)) };
        });
        if ('error' in inMr) {
          this.log.warn(
            `check proposal for ${s.msg.brief.card.ref}: origin's ${wt.baseBranch} (${sha.slice(0, 10)}) could not be read into the runner's merge repository: ${inMr.error}; no checks proposed`,
          );
          return;
        }
        found = inMr.suites;
        // GWP-108: without a remote the base is the local branch itself (no `origin/<base>` can exist but a forged one)
      } else found = await detect(`refs/heads/${wt.baseBranch}`);
      const suites = found.slice(0, 10);
      if (suites.length === 0) return;
      const r = await this.deps.rpc(s.msg.shiftId, 'env.suites.propose', { suites });
      if (!r.ok) this.log.warn(`check proposal for shift ${s.msg.shiftId} refused: ${r.error ?? 'unknown'}`);
    } catch (err) {
      this.log.warn(`check proposal for shift ${s.msg.shiftId} failed`, err);
    }
  }

  /**
   * The handoff checks of a builder, tester or writer success handoff (docs/RUNNER.md "Handoff checks"): the confirmed
   * checks over the whole repository at the committed head, and a builder's unit test runs. Anything but passed, deferred
   * or regression_only refuses the handoff; the refusal is also posted on the card (once per distinct text in a shift).
   */
  private async handoffChecks(
    s: ActiveShift,
    data: string | undefined,
    toSend: ShiftReport,
    attach: Record<string, unknown>,
    cb: NonNullable<ShiftBrief['checks']>,
  ): Promise<{ refused: string } | { attach: Record<string, unknown>; summary: string }> {
    const { msg } = s;
    const wt = s.worktree;
    if (wt && (cb.detect || cb.detectUnits)) void this.proposeChecks(s, cb);
    const units = msg.agent.roleKey === 'builder' ? (cb.units ?? []) : [];
    // the guard tests (GWP-323) run in a builder's unit suites, or in the suites the server gives a tester for them
    const guardUnits =
      msg.agent.roleKey === 'builder' ? units : msg.agent.roleKey === 'tester' ? (cb.guardSuites ?? []) : [];
    const guards = wt && guardUnits.length ? presentGuards(wt.path) : [];
    // the built-in assistant pack check can apply with no confirmed suites (docs/RUNNER.md "Handoff checks")
    const packPossible = !!wt && !!s.startSha && existsSync(join(wt.path, ASSISTANT_PACK_GENERATOR_PATH));
    if (cb.suites.length === 0 && units.length === 0 && !packPossible && guards.length === 0)
      return { attach, summary: '' };
    if (!wt || !s.startSha)
      return {
        refused:
          'the project has confirmed handoff checks, but this shift has no card worktree or start commit on this computer, so they cannot run and nothing was handed on. Ask with `aom question --topic environment`, quoting this.',
      };
    if (data === 'buildHandoff') {
      // do not run minutes of checks for a refusal the server would give anyway
      const problem = buildEvidenceProblem(
        BuildHandoffDataSchema.parse(toSend.kind === 'outcome' ? toSend.data : {}).buildEvidence,
      );
      if (problem) return { refused: problem };
    }
    const callStarted = Date.now();
    const callWaitMs = this.deps.handoffCallWaitMs ?? HANDOFF_CALL_WAIT_MS;
    let flight = s.checksInFlight;
    if (flight) {
      // A repeat `aom handoff` at the same commit joins the running checks; another commit waits for them.
      const now = await gitOk(wt.path, ['rev-parse', 'HEAD']);
      if (flight.waiting)
        return {
          refused:
            'the checks of an earlier `aom handoff` are still running: wait for that command to finish',
        };
      if (now !== flight.headSha)
        return {
          refused: `the checks of an earlier \`aom handoff\` (commit ${flight.headSha.slice(0, 8)}) are still running, at most ${Math.max(1, Math.ceil((flight.startedAt + flight.totalMs - Date.now()) / 60_000))} more minutes: wait, then run \`aom handoff\` again`,
        };
    } else {
      if (s.checksRunning)
        return {
          refused:
            'the checks of an earlier `aom handoff` are still running: wait for that command to finish',
        };
      // The checks judge the committed tree: a tester's or writer's leftovers are committed first, as a builder's are.
      if (data !== 'buildHandoff' && data !== 'diffStats' && msg.agent.permissions.mayCommit) {
        const ac = await this.leftoversCommit(s, 'report');
        if (ac.refused) return { refused: refusedReport(ac.refused) };
      }
      let headSha =
        typeof attach.headSha === 'string' ? attach.headSha : await gitOk(wt.path, ['rev-parse', 'HEAD']);
      let changedPaths = Array.isArray(attach.changedPaths)
        ? (attach.changedPaths as string[])
        : await cardChangedPaths(wt.path, wt.baseBranch, msg.worktree?.stack);
      if (
        cb.suites.length === 0 &&
        units.length === 0 &&
        !assistantPackApplies(wt.path, changedPaths) &&
        matchingGuards(changedPaths, guards).length === 0
      )
        return { attach, summary: '' };
      // The whole handoff (dependency refresh, checks, unit runs) has one deadline: the sum of the suites' own limits, at
      // most the project's cap (docs/RUNNER.md "Handoff checks", time bound).
      const budget = handoffBudget(
        { checks: cb.suites, units },
        cb.handoffBudgetCapMin ?? HANDOFF_BUDGET_CAP_DEFAULT_MIN,
      );
      const totalMs = budget.totalMin * 60_000;
      const line = handoffBudgetLine(budget);
      this.log.info(`${msg.brief.card.ref}: handoff checks: ${line}`);
      this.addProgress(s, 'status', line);
      const startedAt = Date.now();
      s.checksRunning = true;
      s.checkAbort ??= new AbortController();
      s.checkCache ??= new Map();
      const startSha = s.startSha;
      const abort = s.checkAbort;
      const tmps: string[] = [];
      const startStatus = (await statusLinesWithoutStubs(wt.path)).lines.join('\n');
      const state = { att: attach, packNote: '' };
      const task = (async () => {
        try {
          // A worktree whose dependencies were never prepared (an in-flight card, a reused worktree): prepared once, offline.
          await this.refreshDependencies(s, Math.min(HANDOFF_PREP_BUDGET_MS, totalMs));
          const runs = this.deps.runs;
          if (
            runs &&
            msg.agent.roleKey === 'writer' &&
            data !== 'buildHandoff' &&
            data !== 'diffStats' &&
            msg.agent.permissions.mayCommit
          ) {
            // The docs stage: the pack follows the help articles (the writer normally ran the generator itself)
            const gen = await regenerateAssistantPack({
              worktree: wt.path,
              changedPaths,
              launch: async (argv) => {
                const l = await runs.checkLaunch({
                  key: `${msg.shiftId.slice(0, 8)}-pack`,
                  worktree: wt.path,
                  argv,
                  network: 'none',
                  minimalHostEnv: true,
                });
                tmps.push(l.tmp);
                return l;
              },
              run: (l) =>
                capture(
                  l,
                  wt.path,
                  Math.min(2 * 60_000, Math.max(1000, totalMs - (Date.now() - startedAt))),
                  abort.signal,
                  nodeSpawn,
                ),
              commit: async (files) => {
                const base = ticketOf(msg);
                let message = base
                  ? `${base}: Regenerate the assistant knowledge pack`
                  : 'Regenerate the assistant knowledge pack';
                if (this.signOffOn(s)) {
                  const id = identityOfEnv(s.env);
                  if (id) message = addSignOff(message, id);
                }
                await git(wt.path, ['add', '-A', '--', ...files], { env: s.env });
                const c = await git(wt.path, ['commit', '--no-verify', '-m', message, '--', ...files], {
                  env: s.env,
                });
                if (c.exitCode !== 0)
                  throw new Error(`could not commit the regenerated pack: ${c.stderr.trim()}`);
              },
            });
            if ('refused' in gen) throw new HandoffRefused(gen.refused);
            if (gen.ran && !gen.ok)
              this.addProgress(
                s,
                'status',
                `the assistant pack could not be regenerated: ${gen.reason}`.slice(0, 300),
              );
            if (gen.ran && gen.ok && gen.files.length) {
              this.addProgress(
                s,
                'status',
                `regenerated the assistant knowledge pack (${gen.files.length} files)`,
              );
              state.packNote = ` assistant pack regenerated (${gen.files.length} files).`;
              headSha = await gitOk(wt.path, ['rev-parse', 'HEAD']);
              changedPaths = await cardChangedPaths(wt.path, wt.baseBranch, msg.worktree?.stack);
              state.att = {
                ...attach,
                headSha,
                ...(Array.isArray(attach.changedPaths) ? { changedPaths } : {}),
              };
              if (s.checksInFlight) s.checksInFlight.headSha = headSha;
              // the pack commit is ours: the worktree must not count as changed by it
              if (s.checksInFlight)
                s.checksInFlight.status = (await statusLinesWithoutStubs(wt.path)).lines.join('\n');
            }
          }
          const gi = await this.guardInput(s, wt.path, startSha);
          const role = msg.agent.roleKey;
          // A builder's unit runs reach the declared local test services through the runner's forwarders (GWP-248)
          const guardJobs = matchingGuards(changedPaths, guards).length;
          const checkSvc =
            units.length || guardJobs
              ? decideCheckServices({
                  services: msg.testServices,
                  kind: msg.kind,
                  roleKey: role,
                  isDevops: !!msg.agent.isDevops,
                  platform: process.platform,
                  runnerPorts: this.runnerPorts(),
                  testerGuards: guardJobs > 0,
                })
              : [];
          const svcAllowed = allowedServices(checkSvc);
          let svcProbed = false;
          // Unit runs of independent packages run at once where this workstation allows (docs/RUNNER.md, parallel unit runs)
          const busy = [...this.active.values()].filter((x) => x.checksRunning).length;
          const isolated =
            runs && units.length + guardJobs > 1 ? await runs.checksIsolated().catch(() => false) : false;
          const concurrency = handoffConcurrency({
            cpus: availableParallelism(),
            isolated,
            override: this.deps.checksConcurrency?.(),
            busy,
            jobs: units.length + guardJobs,
          });
          if (concurrency > 1)
            this.addProgress(s, 'status', `handoff unit runs: up to ${concurrency} at a time`);
          return await runHandoffChecks({
            suites: cb.suites,
            units,
            guardUnits,
            worktree: wt.path,
            changedPaths,
            headSha,
            logDir: join(s.sandbox?.scratch ?? join(tmpdir(), 'aom-checks'), 'checks'),
            signal: abort.signal,
            cache: s.checkCache,
            postMergeUnits: s.msg.brief.project.postMergeUnits === true,
            ...(this.deps.checksBudgetMs ? { budgetMs: this.deps.checksBudgetMs } : {}),
            concurrency,
            totalBudgetMs: Math.max(0, totalMs - (Date.now() - startedAt)),
            handoffBudgetMs: totalMs,
            // GWP-454: a run stopped at its own limit runs once more; all retries add at most the budget again
            load: this.checkLoad(),
            timeoutRetry: {
              allowanceMs: totalMs,
              // GWP-744: an overloaded timeout waits for the load to drop before its one retry
              onWait: (w) => {
                const busy = w.load.busiest
                  .slice(0, 3)
                  .map((b) => `${b.label} ${Math.round(b.cpuPct)}%`)
                  .join(', ');
                const line = `${w.kind === 'unit' ? 'unit tests ' : ''}"${w.name}" timed out at its own ${w.firstLimitMin}-min limit while the machine was overloaded (${machineLoadLine(w.load)}${busy ? `; busiest: ${busy}` : ''}); waiting up to ${Math.max(1, Math.ceil(w.maxWaitMs / 60_000))} min for the load to drop before running it once more`;
                this.log.info(`${msg.brief.card.ref}: handoff checks: ${line}`);
                this.addProgress(s, 'status', line);
                if (s.checksInFlight) s.checksInFlight.totalMs += w.maxWaitMs;
              },
              onRetry: (r) => {
                const line = `${r.kind === 'unit' ? 'unit tests ' : ''}"${r.name}" timed out at its own ${r.firstLimitMin}-min limit; running it once more with ${r.retryLimitMin} min${r.waitedMs ? ` (after waiting ${Math.max(1, Math.round(r.waitedMs / 60_000))} min for the load to drop)` : ''}`;
                this.log.info(`${msg.brief.card.ref}: handoff checks: ${line}`);
                this.addProgress(s, 'status', line);
                // keeps "at most N more minutes" true for a repeat `aom handoff` (the wait was added by onWait)
                if (s.checksInFlight) s.checksInFlight.totalMs += r.retryMs - r.waitedMs;
              },
            },
            scope: {
              mayEdit: (p) => mayEdit(gi, p),
              ownerOf: (p) => ownerOf(msg.brief.project.e2eGlobs, p),
              defer: role === 'builder',
              ...(role === 'tester'
                ? {
                    reportHint:
                      'Report a product code finding with `aom test fail` (it files a bug card for a builder); at the Build stage ask with `aom question --topic code`.',
                  }
                : role === 'writer'
                  ? { reportHint: 'Ask with `aom question --topic code`, quoting the findings.' }
                  : {}),
            },
            ...(runs
              ? {
                  launch: async (argv: string[], key: string, opts: { unit: boolean }) => {
                    if (opts.unit && svcAllowed.length && !svcProbed) {
                      // informational only: the verdict comes from the run itself
                      svcProbed = true;
                      for (const d of await withReachability(checkSvc))
                        if (d.state === 'allowed' && d.answering === false)
                          this.addProgress(s, 'status', notAnsweringLine(d));
                    }
                    const l = await runs.checkLaunch({
                      key: `${msg.shiftId.slice(0, 8)}-${key}`,
                      worktree: wt.path,
                      argv,
                      network: 'none',
                      minimalHostEnv: true,
                      ...(opts.unit
                        ? { services: svcAllowed, runId: checkRunId(msg.shiftId, headSha), testRoot: true }
                        : {}),
                    });
                    tmps.push(l.tmp);
                    return opts.unit && checkSvc.length ? { ...l, services: checkSvc } : l;
                  },
                }
              : {}),
          });
        } finally {
          s.checksRunning = false;
          s.checksInFlight = undefined;
          for (const t of tmps) rmSync(t, { recursive: true, force: true });
        }
      })();
      // a run nobody waits for any more must not become an unhandled rejection
      task.catch(() => undefined);
      flight = s.checksInFlight = {
        headSha,
        startedAt: Date.now(),
        totalMs,
        status: startStatus,
        get att() {
          return state.att;
        },
        get packNote() {
          return state.packNote;
        },
        promise: task,
      };
    }
    const running = flight;
    running.waiting = true;
    let timer: NodeJS.Timeout | undefined;
    let waited: RunChecksResult | 'wait';
    try {
      waited = await Promise.race([
        running.promise,
        new Promise<'wait'>((res) => {
          timer = setTimeout(() => res('wait'), Math.max(0, callWaitMs - (Date.now() - callStarted)));
        }),
      ]);
    } catch (err) {
      if (err instanceof HandoffRefused) return { refused: err.message };
      throw err;
    } finally {
      clearTimeout(timer);
      running.waiting = false;
    }
    if (waited === 'wait') {
      const left = Math.max(1, Math.ceil((running.startedAt + running.totalMs - Date.now()) / 60_000));
      return {
        refused: `the handoff checks are still running (started ${Math.max(0, Math.round((Date.now() - running.startedAt) / 60_000))} min ago; the handoff budget is ${Math.round(running.totalMs / 60_000)} min, so at most ${left} more minutes). Nothing was handed on yet. Run the same command again to keep waiting: the running checks are not started again.`,
      };
    }
    const r = waited;
    const headSha = running.headSha;
    const att = running.att;
    const packNote = running.packNote;
    if ((await gitOk(wt.path, ['rev-parse', 'HEAD'])) !== headSha)
      return { refused: 'the branch moved while the checks ran: commit, then run `aom handoff` again' };
    if ((await statusLinesWithoutStubs(wt.path)).lines.join('\n') !== running.status)
      return {
        refused:
          'files in the worktree changed while the checks ran, so the result may not match the committed work: commit or undo those changes, then run `aom handoff` again',
      };
    // Unit runs that only ran out of time with no failing test: the server decides (first time on the card it refuses
    // and records it, later it accepts with a note), so the runner neither refuses nor keeps a count.
    if (r.blocking.length && !unfinishedOnly(r.evidence, CHECKS_POLICY)) {
      // posted once per refusal: the key leaves out the cached-result note, the agent still gets it
      this.postRefusal(s, r.refusalKey ?? r.refusal, r.evidence, headSha);
      return { refused: r.refusal };
    }
    return {
      attach: {
        ...att,
        headSha: att.headSha ?? headSha,
        checks: r.evidence,
        checksPolicy: CHECKS_POLICY,
      },
      summary: `${r.summary}${packNote}`.trim(),
    };
  }

  /**
   * builder_edited_e2e as the only violation, for existing specs the card asks to change: the edit is left out of the
   * branch and an "E2E change required" entry goes to the server in a runner-composed comment (the envelope's
   * `e2eChanges`, which no agent can set). Returns what a second guard run found (empty: the handoff goes on), or null
   * when nothing was routed and the original refusal stands.
   */
  private async routeRefusedE2e(
    s: ActiveShift,
    violations: GuardViolation[],
  ): Promise<GuardViolation[] | null> {
    const wt = s.worktree;
    if (!wt || !s.startSha) return null;
    const r = await routeRefusedE2eEdit({
      guard: await this.guardInput(s, wt.path, s.startSha),
      brief: s.msg.brief,
      violations,
      env: s.env,
      sendComment: (note, entries) =>
        this.deps.transport.send('shift.report', {
          shiftId: s.msg.shiftId,
          reportId: uuidv7(),
          report: { kind: 'comment', note: note.slice(0, 4000) },
          e2eChanges: entries,
        }),
    });
    if (!r.routed) {
      this.log.info(`${s.msg.brief.card.ref}: builder_edited_e2e not routed to the tester (${r.reason})`);
      return null;
    }
    this.log.info(
      `${s.msg.brief.card.ref}: builder spec edit left out of the branch${r.restoreCommit ? ` (${r.restoreCommit.slice(0, 10)})` : ''} and recorded for the tester`,
    );
    return r.violations;
  }

  /**
   * A refused handoff's checks go to the server as a card comment carrying the results (stored, shown on the card, and
   * counted for the desk alert). Not sent again for the same refusal text in this shift. Fire and forget.
   */
  /** How a check timeout reads the machine load and waits for it to drop (GWP-744). */
  private checkLoad(): NonNullable<Parameters<typeof runHandoffChecks>[0]['load']> {
    const src = this.deps.loadSource ?? realLoadSource();
    const factor = this.deps.overloadFactor?.() ?? OVERLOAD_FACTOR_DEFAULT;
    const labelOf = (id: string): ShiftLabel => {
      const a = this.active.get(id);
      if (!a) return { label: `session ${id.slice(0, 8)}` };
      const m = a.msg;
      const role = m.agent.isDevops ? 'devops' : m.agent.roleKey;
      if (m.kind === 'card' && m.brief.card?.ref)
        return { label: `${m.brief.card.ref} ${role}`, cardRef: m.brief.card.ref, role };
      return { label: `${m.kind} ${role}`, role };
    };
    return {
      snapshot: () => takeSnapshot(src, { factor, labelOf }),
      waitForDrop: (threshold, maxMs, signal) =>
        waitForLoadDrop(src, threshold, maxMs, signal ? { signal } : {}),
      maxWaitMs: (this.deps.overloadWaitMaxMin?.() ?? OVERLOAD_WAIT_MAX_MIN_DEFAULT) * 60_000,
    };
  }

  private postRefusal(s: ActiveShift, refusal: string, checks: CheckEvidence[], headSha: string): void {
    const hash = createHash('sha256').update(refusal).digest('hex').slice(0, 16);
    if (s.lastRefusalHash === hash) return;
    s.lastRefusalHash = hash;
    const blocking = checks.filter((c) => !checkStatusPasses(c.status));
    // GWP-744: a timeout row names the machine load and the busiest shifts at its timeout
    const loadText = (c: CheckEvidence): string => {
      const m = c.status === 'timeout' ? (c.load?.retry ?? c.load?.first) : undefined;
      if (!m) return '';
      const busy = busiestLine(m);
      return `; machine load: ${machineLoadLine(m)}${busy ? `; busiest shifts: ${busy}` : ''}${overloadedTimeout(c) ? '; an environment problem, not a failing check' : ''}`;
    };
    const note = `The handoff checks refused this handoff at ${headSha.slice(0, 10)}: ${blocking
      .map(
        (c) =>
          `${c.kind === 'unit' ? 'unit tests ' : ''}"${c.name}" ${c.status} (${c.summary}${loadText(c)})`,
      )
      .join('; ')}`.slice(0, 4000);
    this.deps.transport.send('shift.report', {
      shiftId: s.msg.shiftId,
      reportId: uuidv7(),
      report: { kind: 'comment', note },
      checks,
      headSha,
      checksPolicy: CHECKS_POLICY,
    });
  }

  /**
   * Starts a suite card's unit suites (`brief.regressionUnits`) in the background: whole, one after the other, in the
   * run-step sandbox with the host network (reviewed code on the working branch; a suite may reach a local database) and
   * the offline package-manager environment. Each result goes to the server as the runner's measurement.
   */
  private startRegressionUnits(s: ActiveShift): void {
    const suites = s.msg.brief.regressionUnits ?? [];
    const wt = s.worktree;
    const runs = this.deps.runs;
    if (!suites.length || !wt || s.regressionUnits) return;
    s.checkAbort ??= new AbortController();
    const tmps: string[] = [];
    const key = s.msg.shiftId.slice(0, 8);
    s.regressionUnits = new RegressionUnits({
      suites,
      worktree: wt.path,
      logDir: join(s.sandbox?.scratch ?? join(tmpdir(), 'aom-checks'), 'checks'),
      signal: s.checkAbort.signal,
      launch: async (argv, k) => {
        if (!runs) throw new Error('this Guildwise app cannot run unit suites');
        // An ordinary card's whole suites (its handoff did not finish them) get their own per-run test database, so two
        // testers never share `aom_test`; a suite card keeps the shared one.
        const runId = s.msg.brief.handoffUnfinished ? checkRunId(s.msg.shiftId, s.startSha ?? '') : undefined;
        const l = await runs.checkLaunch({
          key: `${key}-${k}`,
          worktree: wt.path,
          argv,
          network: 'host',
          ...(runId ? { runId } : {}),
          testRoot: true,
        });
        tmps.push(l.tmp);
        return l;
      },
      report: async (r) => {
        const res = await this.deps.rpc(s.msg.shiftId, 'test.suite', { ...r });
        if (!res.ok)
          this.log.warn(`unit suite ${r.name} of ${s.msg.brief.card.ref}: ${res.error ?? 'refused'}`);
        this.addProgress(s, 'status', `unit suite ${r.name}: ${r.status}`);
      },
    });
    this.addProgress(
      s,
      'status',
      `running the unit suites ${suites.map((x) => x.name).join(', ')} in the background`,
    );
    void s.regressionUnits
      .start()
      .then(() => this.collectHostedCi(s))
      .catch((err) => this.log.warn(`unit suites of ${s.msg.brief.card.ref} failed`, err))
      .finally(() => {
        for (const t of tmps) rmSync(t, { recursive: true, force: true });
      });
  }

  /** Starts reading GitHub Actions for the unit suites' commit when at least one suite failed (nothing to compare otherwise). */
  private collectHostedCi(s: ActiveShift): void {
    const units = s.regressionUnits;
    const collect = this.deps.hostedCi;
    const wt = s.worktree;
    const remote = s.msg.worktree?.remoteUrlNormalized;
    if (!units || !collect || !wt || !s.startSha || !remote || s.hostedCi) return;
    const failing = [...units.runs.values()].filter((r) => r.status === 'failed').flatMap((r) => r.failing);
    if (!failing.length) return;
    s.hostedCi = collect({
      remoteUrlNormalized: remote,
      commit: s.startSha,
      worktree: wt.path,
      onlyFiles: [...new Set(failing)].slice(0, 500),
    }).catch(
      (err): HostedCiEvidence => ({
        source: 'hosted',
        state: 'unavailable',
        commit: s.startSha!,
        detail: `GitHub Actions could not be read: ${err instanceof Error ? err.message : String(err)}`.slice(
          0,
          300,
        ),
        jobs: [],
      }),
    );
  }

  /** Prepares a worktree whose dependencies were never prepared, once per shift, before the checks (offline, no network). */
  private async refreshDependencies(s: ActiveShift, budgetMs: number): Promise<void> {
    if (s.depsRefreshed || !s.worktree || s.msg.agent.isDevops) return;
    if (this.deps.config.prepareWorktrees === false) return;
    const prepared = s.worktreePrep?.steps.some(
      (x) => x.status === 'done' && x.name !== 'submodules' && x.name !== 'restore changed files',
    );
    if (prepared) {
      s.depsRefreshed = true;
      return;
    }
    await this.prepareNewWorktree(s, s.msg.brief.project.projectPath, 'before the handoff checks', budgetMs);
    // a refresh cut off or failed is tried again at the next handoff (each try is bounded by `budgetMs`)
    if (s.worktreePrep?.ok) s.depsRefreshed = true;
  }

  /**
   * uat-runner-fixes-3 finding 2: compares the card worktrees with the DevOps shift's start, reverts what it changed and
   * records the violation (sent with `shift.ended`). Returns the refusal for the agent, or null when nothing changed.
   */
  private async checkCardFence(s: ActiveShift): Promise<string | null> {
    const fence = s.cardFence;
    if (!fence) return null;
    const findings = await enforceCardFence({
      root: this.deps.paths.worktrees,
      before: fence.before,
      shiftId: s.msg.shiftId,
      usedByOthers: (p) => usedSince(p, fence.startedAtMs),
    });
    if (findings.length === 0) return null;
    const v = fenceViolation(findings);
    if (!s.guardViolations.some((x) => x.rule === v.rule && x.detail === v.detail)) s.guardViolations.push(v);
    this.log.warn(`shift ${s.msg.shiftId.slice(0, 8)}: ${v.detail}`);
    // the next comparison starts from the reverted state
    fence.before = await snapshotCardWorktrees(this.deps.paths.worktrees);
    return `${v.detail}. Report again with what you did NOT do and why: the card's builder asks for a package with \`aom devops install\` from its own shift.`;
  }

  /**
   * T7: the branch a server conflict request is about, in a clone this runner knows. A card: its card branch in the card's
   * clone. A working branch: the request's clone only when it is the clone this runner found for that origin.
   */
  private async conflictTargetOf(msg: ShiftStartMsg): Promise<ConflictTarget | null> {
    const d = msg.devops;
    if (!d) return null;
    try {
      if (d.conflictCard && d.card?.remoteUrlNormalized) {
        const repo = await this.deps.findRepo(d.card.remoteUrlNormalized);
        return repo
          ? { kind: 'card', repoPath: repo.localPath, branch: d.conflictCard.branch, ref: d.conflictCard.ref }
          : null;
      }
      if (d.conflictRepo && !d.conflictCard) {
        const path = d.conflictRepo.localPath;
        const url = (await git(path, ['remote', 'get-url', 'origin'])).stdout.trim();
        const repo = url ? await this.deps.findRepo(normalizeRemoteUrl(url)) : undefined;
        const real = (p: string) => {
          try {
            return realpathSync(p);
          } catch {
            return p;
          }
        };
        return repo && real(repo.localPath) === real(path)
          ? { kind: 'working', repoPath: repo.localPath, branch: d.conflictRepo.workingBranch }
          : null;
      }
    } catch {
      return null;
    }
    return null;
  }

  /** applyConflictFf that never throws: once the move started, the report always carries the runner's conflictMove. */
  private async applyConflictFfSafe(s: ActiveShift, report: ShiftReport): Promise<void> {
    try {
      await this.applyConflictFf(s, report);
    } catch (err) {
      const c = s.conflictFf;
      if (c?.done && !s.conflictMove && !s.stopAbort.signal.aborted)
        s.conflictMove = {
          target: c.target.kind,
          branch: c.target.branch.slice(0, 300),
          repoPath: c.target.repoPath.slice(0, 1000),
          status: 'not_applied',
          reason: `the Guildwise app could not check the resolution: ${String(err)}`.slice(0, 2000),
          refusedBy: 'other',
          checksNotRun: [],
        };
      this.log.warn(`shift ${s.msg.shiftId.slice(0, 8)}: conflict move failed: ${String(err)}`);
    }
  }

  /** T7: after a terminal "Resolved:" report the runner moves the branch itself, within the bound of conflict-ff.ts. */
  private async applyConflictFf(s: ActiveShift, report: ShiftReport): Promise<void> {
    const c = s.conflictFf;
    if (!c || c.done || report.kind !== 'outcome' || report.outcomeId !== 'devops_done') return;
    const summary = String((report.data as { summary?: unknown } | undefined)?.summary ?? report.note ?? '');
    const resolved = /^\s*resolved:/i.test(summary);
    if (!resolved && !c.returned) return;
    c.done = true;
    const shiftTag = s.msg.shiftId.slice(0, 8);
    // GWP-634: the safe fixes the runner applied, and how often findings went back to this shift (on every result)
    let autoFix: PreMoveAutoFix | undefined;
    const move = (
      m: Omit<ConflictMove, 'target' | 'branch' | 'repoPath' | 'checksNotRun'> & {
        checksNotRun?: CheckNotRun[];
      },
    ) => {
      s.conflictMove = {
        target: c.target.kind,
        branch: c.target.branch.slice(0, 300),
        repoPath: c.target.repoPath.slice(0, 1000),
        ...m,
        ...(m.reason ? { reason: m.reason.slice(0, 2000) } : {}),
        checksNotRun: (m.checksNotRun ?? []).slice(0, 20),
        ...(autoFix ? { autoFix } : {}),
        ...(c.returns ? { returnedToShift: c.returns } : {}),
      };
    };
    const setAside = (why: string, by: 'guard' | 'check' | 'other', ref: string) => {
      move({ status: 'set_aside', reason: why, refusedBy: by, quarantineRef: ref });
      const text = `${c.target.branch} was set aside: ${why}; the resolution is kept on ${ref} in ${c.target.repoPath}`;
      this.addProgress(s, 'status', text);
      this.log.warn(`shift ${shiftTag}: ${text}`);
    };
    // GWP-634: findings went back to this shift and it cannot repair them (it says so, or the shift ended)
    if (c.returned && (!resolved || c.finalize)) {
      const why = c.finalize ?? 'the shift said it cannot fix them';
      return setAside(
        `${c.returned.reason}; returned to the DevOps shift ${c.returns ?? 1} time(s), not repaired (${why})`,
        'check',
        c.returned.quarantineRef,
      );
    }
    let checkedSha: string | undefined;
    let notRun: CheckNotRun[] = [];
    let quarantineRef: string | undefined;
    // S7: the runner checks the resolution in the scratch clone (guards, then the project's configured checks in the
    // check sandbox) and only then fetches it into the main clone (hardened git, never forced) for T7's move
    if (s.scratchClone) {
      const notMoved = (why: string) => {
        move({ status: 'not_applied', reason: why, refusedBy: 'other' });
        this.addProgress(s, 'status', `${c.target.branch} was not moved: ${why}`);
        this.log.warn(`shift ${shiftTag}: ${c.target.branch} was not moved: ${why}`);
      };
      // Rework 1 (REVIEW B3): read the result only through upload-pack into the main clone's quarantine, never running
      // git with the box-controlled scratch as the repository
      const read = quarantineResolution(c.target.repoPath, s.scratchClone, s.msg.shiftId);
      // GWP-158: the only read of the scratch clone; the shift end removes the clone only after it finished
      s.conflictRead = read.catch(() => undefined);
      const q = await read;
      if (!q.ok) return notMoved(q.reason);
      const stoppedBeforeMove = () => {
        if (!s.stopAbort.signal.aborted) return false;
        s.conflictAborted = true;
        this.log.info(`shift ${shiftTag}: the shift was stopped; ${c.target.branch} was not moved`);
        return true;
      };
      // GWP-634: the same resolution reported again (a retried `aom devops-done`): the same findings, no new check run
      if (c.returned && c.returned.sha === q.sha) {
        s.conflictReturn = c.returned.text;
        c.done = false;
        return;
      }
      const pre = await this.conflictPreMoveChecks(s, c.target.repoPath, c.target.branch, q.sha, {
        autoFix: c.target.kind === 'card',
        quarantineName: q.name,
        target: c.target,
        returnNo: (c.returns ?? 0) + 1,
      });
      if (pre.aborted) {
        s.conflictAborted = true;
        return;
      }
      autoFix = pre.autoFix;
      if (pre.refused !== null) {
        if (pre.fast) {
          if ((c.returns ?? 0) < CONFLICT_FAST_RETURNS_MAX && !s.stopAbort.signal.aborted && !s.stopReason) {
            c.returns = (c.returns ?? 0) + 1;
            c.returned = {
              sha: q.sha,
              text: pre.fast.text,
              reason: pre.refused,
              quarantineRef: q.ref,
              report,
            };
            c.done = false;
            s.conflictReturn = pre.fast.text;
            this.addProgress(
              s,
              'status',
              `format/lint findings returned to this shift (return ${c.returns} of ${CONFLICT_FAST_RETURNS_MAX}); no other check was started`,
            );
            this.flushProgress(s);
            return;
          }
          return setAside(
            (c.returns ?? 0) >= CONFLICT_FAST_RETURNS_MAX
              ? `${pre.refused}; the limit of ${CONFLICT_FAST_RETURNS_MAX} returns to the shift was reached`
              : `${pre.refused}; the shift is ending, so the findings could not go back to it`,
            'check',
            q.ref,
          );
        }
        return setAside(pre.refused, pre.by, q.ref);
      }
      notRun = pre.notRun;
      if (stoppedBeforeMove()) return;
      const tip = pre.tip ?? q.sha;
      try {
        await promoteHandover(c.target.repoPath, q.name, tip);
      } catch (err) {
        return setAside(String(err), 'other', q.ref);
      }
      checkedSha = tip;
      quarantineRef = q.ref;
    }
    if (!s.scratchClone && s.stopAbort.signal.aborted) {
      s.conflictAborted = true;
      this.log.info(`shift ${shiftTag}: the shift was stopped; ${c.target.branch} was not moved`);
      return;
    }
    const r = await applyConflictResolution({
      target: c.target,
      before: c.before,
      records: conflictRecords(),
      ledger: this.ledger,
      // gate-fixes-2 B2: exactly the resolution the runner checked, never the conflict ref re-read
      ...(checkedSha ? { tip: checkedSha } : {}),
    }).catch(
      (err): ConflictResolution => ({
        moved: false,
        note: `${c.target.branch} was not moved: ${String(err)}`,
      }),
    );
    if (!s.stopAbort.signal.aborted) this.addProgress(s, 'status', r.note);
    (r.moved ? this.log.info : this.log.warn).call(this.log, `shift ${shiftTag}: ${r.note}`);
    if (r.moved) {
      const sha =
        checkedSha ??
        (
          await git(c.target.repoPath, ['rev-parse', `refs/heads/${c.target.branch}`]).catch(() => undefined)
        )?.stdout.trim();
      move({ status: 'applied', ...(sha ? { sha: sha.slice(0, 64) } : {}), checksNotRun: notRun });
      if (notRun.length && !s.stopAbort.signal.aborted)
        this.addProgress(
          s,
          'status',
          `checks that did not run before the move (review and test run them again): ${notRun.map((n) => `${n.name} (${n.reason})`).join('; ')}`,
        );
    } else if (quarantineRef) {
      move({ status: 'set_aside', reason: r.note, refusedBy: 'other', quarantineRef });
    } else {
      move({ status: 'not_applied', reason: r.note, refusedBy: 'other' });
    }
    // the runner's own move is the new starting point of the card worktree check
    if (r.moved && s.cardFence) s.cardFence.before = await snapshotCardWorktrees(this.deps.paths.worktrees);
  }

  /**
   * quiet-approvals S7 / GWP-164: the checks before the runner moves a branch onto a box-made resolution.
   * 1. The guards (tree_revert, mass deletion) always run first and always refuse when they trip.
   * 2. The project's confirmed checks of the repository (sent with a conflict request) run in the check sandbox (no
   *    network) on a detached worktree of the resolution, after its submodules were filled from registered local clones
   *    (offline) and its dependencies installed offline from the shared package store.
   * A check that ran and failed refuses the move. A check that could not run (missing tool, no check sandbox, the offline
   * install could not finish) does not: it is returned in `notRun`, and review and test run it again.
   * GWP-634: for a card target, Biome's safe fixes are first applied to the files only the merge produced (a separate
   * commit, guarded again). Format and lint then run before every other check; when they fail, no other check starts and
   * the result carries `fast` (the text the DevOps shift is given back).
   */
  private async conflictPreMoveChecks(
    s: ActiveShift,
    mainRepo: string,
    branch: string,
    candidate: string,
    opts: {
      /** Apply Biome's safe fixes (card targets only). */
      autoFix: boolean;
      /** The DevOps conflict branch (`conflict/...`): names the fix commit's keep ref and the repair instructions. */
      quarantineName: string;
      target: ConflictTarget;
      /** Which return to the shift a format/lint failure would be (for its text). */
      returnNo: number;
    },
  ): Promise<PreMoveResult> {
    const head = (await git(mainRepo, ['rev-parse', `refs/heads/${branch}`])).stdout.trim();
    if (!head) return { refused: `the main clone has no ${branch}`, by: 'other' };
    const g = await resolutionGuards(mainRepo, head, candidate);
    if (!g.ok) return { refused: g.reason, by: 'guard' };
    const suites = s.msg.brief.checks?.suites ?? [];
    if (suites.length === 0) return { refused: null, notRun: [] };
    const runs = this.deps.runs;
    if (!runs)
      return {
        refused: null,
        notRun: suites.map((x) => ({
          name: x.name.slice(0, 200),
          command: x.cmd.join(' ').slice(0, 1000),
          reason: 'the checks cannot run on this computer (no check private space)',
        })),
      };
    const shiftKey = s.msg.shiftId.slice(0, 8);
    // GWP-168: the shift-lifetime stop signal; an aborted run is never classified (it would read as "could not run")
    const signal = s.stopAbort.signal;
    const aborted = (): PreMoveResult => {
      this.log.info(
        `shift ${shiftKey}: the shift was stopped during the checks before the move; nothing was moved or reported`,
      );
      return { refused: null, aborted: true };
    };
    if (signal.aborted) return aborted();
    // the checks run on a runner-made detached worktree of the main clone (its own config), in the check sandbox; under
    // the runner's data folder, so the offline install links from the shared store on the same file system
    const parent = join(this.deps.paths.root, 'conflict-checks');
    mkdirSync(parent, { recursive: true });
    const wt = mkdtempSync(join(parent, `${shiftKey}-`));
    rmSync(wt, { recursive: true, force: true });
    const add = await git(mainRepo, ['worktree', 'add', '--detach', '-q', wt, candidate], {
      env: { ...SAFE_GIT_ENV },
    });
    if (add.exitCode !== 0)
      return { refused: 'the resolution could not be checked out for its checks', by: 'other' };
    const tmps: string[] = [];
    try {
      // offline submodule fill: only registered local clones that already hold the pinned commit (no fetch, no url)
      let submodules: PrepStep | undefined;
      let filled: string[] = [];
      if (signal.aborted) return aborted();
      if (existsSync(join(wt, '.gitmodules'))) {
        const t = Date.now();
        let fills: SubmoduleFill[];
        try {
          fills = await (this.deps.fillSubmodules ?? fillSubmodules)(
            wt,
            { findRepo: this.deps.findRepo, offline: true },
            { onlyUninitialised: true, skipLfsSmudge: true, timeoutMs: CONFLICT_SUBMODULE_TIMEOUT_MS },
          );
        } catch (err) {
          fills = [{ name: '', path: '', status: 'failed', detail: redactGitError(String(err)) }];
        }
        submodules = fills.length ? submodulesStepOf(fills, Date.now() - t) : undefined;
        filled = fills.filter((f) => f.status === 'filled' || f.status === 'present').map((f) => f.path);
      }
      if (signal.aborted) return aborted();
      this.addProgress(s, 'status', 'installing the dependencies for the checks before the move (offline)');
      this.flushProgress(s);
      let prep: PrepResult;
      try {
        prep = await (this.deps.prepareWorktree ?? prepareWorktree)({
          worktree: wt,
          launch: (argv: string[], key: string) =>
            runs.checkLaunch({ key: `${shiftKey}-cp-${key}`, worktree: wt, argv, network: 'none' }),
          platform: process.platform as Platform,
          trustLockfile: this.deps.config.prepTrustLockfile !== false,
          budgetMs: CONFLICT_PREP_BUDGET_MS,
          ...(submodules ? { submodules } : {}),
          extraDirs: submoduleInstallDirs(wt, filled),
          signal,
        });
      } catch (err) {
        prep = {
          ok: false,
          steps: [{ name: 'prepare', status: 'failed', detail: String(err).slice(0, 400), ms: 0 }],
        };
      }
      if (signal.aborted) return aborted();
      const incomplete = prep.steps.filter((x) => x.status !== 'done');
      const secs = Math.round(prep.steps.reduce((a, x) => a + x.ms, 0) / 1000);
      const prepProblem = incomplete.length
        ? incomplete
            .map((x) => `${x.name}: ${x.detail ?? x.status}`)
            .join('; ')
            .slice(0, 300)
        : '';
      this.addProgress(
        s,
        'status',
        prepProblem
          ? `dependencies for the checks not fully installed: ${prepProblem}`
          : `dependencies for the checks: ${prep.steps.map((x) => x.name).join(', ') || 'nothing to install'} in ${secs}s`,
      );
      const launch = async (argv: string[], key: string) => {
        const l = await runs.checkLaunch({
          key: `${shiftKey}-c-${key}`,
          worktree: wt,
          argv,
          network: 'none',
          minimalHostEnv: true,
        });
        tmps.push(l.tmp);
        return l;
      };
      // GWP-634: Biome's safe fixes on the files only the merge produced, as a separate runner commit (card targets only:
      // a working-branch tip must stay one merge with two parents)
      let changedPaths = g.changedPaths;
      let tip: string | undefined;
      let autoFix: PreMoveAutoFix | undefined;
      if (opts.autoFix && !prepProblem && s.identity) {
        const scope = await resolutionOwnPaths(mainRepo, head, candidate);
        const plans = biomeFixPlans(wt, suites, scope);
        if (plans.length === 0)
          this.addProgress(
            s,
            'status',
            scope.length
              ? 'no safe fixes applied: no Biome check covers the files the resolution changed'
              : 'no safe fixes applied: the resolution changed no file of its own',
          );
        else {
          this.addProgress(
            s,
            'status',
            `applying the safe lint and format fixes to the files the resolution changed (${scope.length} files)`,
          );
          const fx = await applySafeFixes({
            worktree: wt,
            candidate,
            scope,
            plans,
            launch,
            identity: s.identity,
            signOff:
              opts.target.kind === 'card' &&
              !!s.msg.devops?.card?.remoteUrlNormalized &&
              signOffFor(s.msg.postAs, s.msg.devops.card.remoteUrlNormalized),
            signal,
            ...(this.deps.conflictAutofixTimeoutMs ? { timeoutMs: this.deps.conflictAutofixTimeoutMs } : {}),
          });
          if (signal.aborted) return aborted();
          if (fx.kind === 'failed')
            return { refused: `the safe lint/format fix step failed: ${fx.reason}`, by: 'check' };
          if (fx.kind === 'skipped' || fx.kind === 'unchanged')
            this.addProgress(
              s,
              'status',
              fx.kind === 'skipped' ? `no safe fixes applied: ${fx.why}` : 'no safe fixes needed',
            );
          else {
            const ref = `refs/guildwise/quarantine/${s.msg.shiftId}/autofix/${opts.quarantineName}`;
            const keep = await git(mainRepo, ['update-ref', ref, fx.sha], { env: { ...SAFE_GIT_ENV } });
            if (keep.exitCode !== 0)
              return { refused: 'the safe lint/format fix commit could not be kept', by: 'other' };
            const g2 = await resolutionGuards(mainRepo, head, fx.sha);
            if (!g2.ok) return { refused: g2.reason, by: 'guard' };
            changedPaths = g2.changedPaths;
            candidate = fx.sha;
            tip = fx.sha;
            autoFix = { sha: fx.sha, files: fx.files.slice(0, 50), fixes: fx.fixes };
            this.addProgress(
              s,
              'status',
              `safe fixes applied automatically: ${fx.fixes} fixes in ${fx.files.join(', ')} (commit ${fx.sha.slice(0, 10)})`,
            );
            if (fx.outsideRestored.length) {
              this.addProgress(
                s,
                'status',
                `restored files the fixer changed outside the resolution: ${fx.outsideRestored.join(', ')}`,
              );
              this.log.warn(
                `shift ${shiftKey}: the safe fixes changed files outside the resolution (restored): ${fx.outsideRestored.join(', ')}`,
              );
            }
          }
        }
      }
      if (signal.aborted) return aborted();
      const logDir = join(s.sandbox?.scratch ?? join(tmpdir(), 'aom-checks'), 'conflict-checks');
      // GWP-634: format and lint first; no other check starts while they fail
      const fastSuites = suites.filter((x) => isFastCheck(x));
      const slowSuites = suites.filter((x) => !isFastCheck(x));
      const started = Date.now();
      const fast = await runHandoffChecks({
        suites: fastSuites,
        worktree: wt,
        changedPaths,
        headSha: candidate,
        logDir,
        launch,
        signal,
        load: this.checkLoad(),
      });
      if (fast.aborted || signal.aborted) return aborted();
      const fastC = classifyPreMove(fast, prepProblem);
      this.addProgress(s, 'status', `format and lint (before the other checks): ${fast.summary}`);
      this.flushProgress(s);
      if (fastC.failed.length) {
        const names = new Set(fastC.failed.map((f) => f.name));
        return {
          refused: fastC.refusal,
          by: 'check',
          ...(autoFix ? { autoFix } : {}),
          fast: {
            text: fastReturnText({
              branch,
              sha: candidate,
              target: opts.target.kind,
              conflictBranch: opts.quarantineName,
              failed: fast.blocking.filter((b) => names.has(b.name)),
              ...(autoFix ? { autoFix } : {}),
              returnNo: opts.returnNo,
            }),
          },
        };
      }
      let slowSummary = '';
      let slowNotRun: typeof fastC.notRun = [];
      if (slowSuites.length) {
        this.addProgress(
          s,
          'status',
          `format and lint passed; the other checks start: ${slowSuites.map((x) => x.name).join(', ')}`,
        );
        this.flushProgress(s);
        const slow = await runHandoffChecks({
          suites: slowSuites,
          worktree: wt,
          changedPaths,
          headSha: candidate,
          logDir,
          launch,
          signal,
          load: this.checkLoad(),
          assistantPack: false,
          budgetMs: Math.max(0, CHECKS_BUDGET_MS - (Date.now() - started)),
        });
        if (slow.aborted || signal.aborted) return aborted();
        const slowC = classifyPreMove(slow, prepProblem);
        if (slowC.failed.length)
          return { refused: slowC.refusal, by: 'check', ...(autoFix ? { autoFix } : {}) };
        slowSummary = slow.summary;
        slowNotRun = slowC.notRun;
      }
      this.addProgress(
        s,
        'status',
        `checks before the move: ${[fast.summary, slowSummary].filter(Boolean).join('; ')}`,
      );
      return {
        refused: null,
        notRun: [...fastC.notRun, ...slowNotRun].slice(0, 20),
        ...(tip ? { tip } : {}),
        ...(autoFix ? { autoFix } : {}),
      };
    } finally {
      for (const t of tmps) rmSync(t, { recursive: true, force: true });
      const rm = await git(mainRepo, ['worktree', 'remove', '--force', wt]).catch(() => undefined);
      rmSync(wt, { recursive: true, force: true });
      if (!rm || rm.exitCode !== 0) await git(mainRepo, ['worktree', 'prune']).catch(() => undefined);
    }
  }

  /**
   * runner-bare-bin (S4): the trusted record of a boxed session's refusals. The box reported the command; the runner confirms
   * the rule, so a record is no proof the command was tried. For each `refused` entry the runner judges the command itself
   * (`classifyCommand` with the guard configuration it wrote and keeps in memory, the request folder as the cwd, no `git` run)
   * and records only a refusal of its own, as `runner:<rule>`. The box cannot make the runner record a refusal the runner does
   * not reach itself; the inner box (no guard configuration) gets none.
   */
  private runnerRefusals(s: ActiveShift, params: Record<string, unknown>): void {
    const cfg = s.session?.guardConfig;
    const cwd =
      s.prepBox && s.prepTask
        ? s.prepTask.path
        : s.sandbox && s.msg.devops
          ? devopsRequestDir(s.sandbox.root, s.msg.devops.requestId)
          : undefined;
    if (!cfg || !cwd || !Array.isArray(params.entries)) return;
    const out: DevopsAuditEntry[] = [];
    for (const e of (params.entries as unknown[]).slice(0, 50)) {
      if (typeof e !== 'object' || e === null) continue;
      const x = e as { decision?: unknown; command?: unknown };
      if (x.decision !== 'refused' || typeof x.command !== 'string' || !x.command.trim()) continue;
      let v: ReturnType<typeof classifyCommand>;
      try {
        v = classifyCommand(x.command, cfg, cwd, {});
      } catch {
        continue;
      }
      if (v.decision !== 'refused') continue;
      // gate-fixes-5 Rework 2: a write above the ceiling the runner itself refuses raises the "needs a change on your
      // computer" step (the guard's refusal ends the attempt; DevOps never asks the Desk for it)
      if (v.rule === 'path_beyond_limit' && v.target && s.msg.devops?.requestId)
        this.deps.ceilingStep?.(
          s.msg.devops.requestId,
          s.msg.shiftId,
          grantFolder(v.target, !!v.targetIsDir),
        );
      out.push({
        at: new Date().toISOString(),
        sessionRef: s.msg.shiftId,
        kind: 'shift',
        ...(cfg.shiftKind ? { shiftKind: cfg.shiftKind } : {}),
        decision: 'refused',
        rule: `runner:${v.rule}`.slice(0, 80),
        command: x.command.slice(0, 2000),
        ...(v.target ? { target: v.target.slice(0, 4000) } : {}),
      });
    }
    if (out.length) this.boxAudit(s, out);
  }

  /**
   * runner-bare-bin (S7): the model proxy's audit entries of a boxed session (each Bash call the model requested; the box's claim
   * that it saw the result). Recorded and reported by the runner, never through the in-box RPC; never counted as a refusal.
   */
  private boxAudit(s: ActiveShift, entries: DevopsAuditEntry[]): void {
    recordDevopsAudit(
      { entries: entries.map((e) => ({ ...e, sessionRef: s.msg.shiftId })) },
      {
        isDevops: s.msg.agent.isDevops === true,
        logFile: join(this.deps.paths.logs, 'devops-audit.jsonl'),
        send: (list) => void this.deps.transport.send('devops.audit', { entries: list }),
        redact: redactCommand,
      },
    );
  }

  /**
   * T10 (R4-S3, R4-S2): an approval's `blockedBy` (from `aom devops-approval --switch`) is replaced by the rule the guard
   * recorded when it refused that exact command; with no recorded switch refusal it is dropped (the request is then an
   * ordinary approval). For a paths refusal the folder "Always allow" may add is set only when that folder is safe.
   */
  private checkedSwitch(s: ActiveShift, data: Record<string, unknown> | undefined): Record<string, unknown> {
    const d: Record<string, unknown> = { ...(data ?? {}) };
    delete d.alwaysPath;
    delete d.onceOffered;
    delete d.alwaysRefusal;
    delete d.grantFolder;
    const claimed = d.blockedBy;
    delete d.blockedBy;
    const commands = Array.isArray(d.commands) ? d.commands.map(String) : [];
    const RULE_SWITCH: Record<string, 'allowInstall' | 'allowDocker' | 'allowedPaths'> = {
      install_off: 'allowInstall',
      docker_off: 'allowDocker',
      paths: 'allowedPaths',
    };
    let found: {
      sw: 'allowInstall' | 'allowDocker' | 'allowedPaths';
      command: string;
      target?: string;
      targetIsDir?: boolean;
    } | null = null;
    if (s.boxed) {
      // runner-bare-bin (B5): a boxed session's refusals are never taken from the box. The runner judges each named command
      // itself with the guard configuration it wrote (kept in memory), in the request folder, with no `git` run (empty deps).
      // S11: no guard configuration (the inner box) means no switch: an ordinary approval.
      const cfg = s.session?.guardConfig;
      const cwd =
        s.sandbox && s.msg.devops ? devopsRequestDir(s.sandbox.root, s.msg.devops.requestId) : undefined;
      if (cfg && cwd)
        for (const c of commands) {
          let v: ReturnType<typeof classifyCommand>;
          try {
            v = classifyCommand(c, cfg, cwd, {});
          } catch {
            continue;
          }
          const sw = v.decision === 'refused' ? RULE_SWITCH[v.rule] : undefined;
          if (sw) {
            found = {
              sw,
              command: c,
              ...(v.target ? { target: v.target } : {}),
              ...(v.targetIsDir ? { targetIsDir: true } : {}),
            };
            break;
          }
        }
    } else
      for (const c of commands) {
        const r = s.guardRefusals.get(redactCommand(c).trim().replace(/\s+/g, ' '));
        const sw = r ? RULE_SWITCH[r.rule] : undefined;
        if (r && sw) {
          found = {
            sw,
            command: c,
            ...(r.target ? { target: r.target } : {}),
            ...(r.targetIsDir ? { targetIsDir: true } : {}),
          };
          break;
        }
      }
    if (!found) {
      if (claimed)
        this.log.warn(
          `shift ${s.msg.shiftId.slice(0, 8)}: --switch ${String(claimed)} refused: ${s.boxed ? "the runner's own check found no such refusal" : 'the guard recorded no such refusal'}`,
        );
      return d;
    }
    if (claimed && claimed !== found.sw)
      this.log.warn(
        `shift ${s.msg.shiftId.slice(0, 8)}: --switch ${String(claimed)} corrected to ${found.sw} (${s.boxed ? "the runner's own check" : "the guard's own refusal"})`,
      );
    d.blockedBy = found.sw;
    // gate-fixes-1 F3: in a box, only the switch opens Docker (the guard's `dockerSwitchOnly`): no "Allow once" is offered
    if (s.boxed && found.sw === 'allowDocker') d.onceOffered = false;
    // Rework 1 (B1): a switch approval is for exactly the command the guard refused, the one the owner is shown
    if (commands.length !== 1)
      this.log.warn(
        `shift ${s.msg.shiftId.slice(0, 8)}: a switch approval named ${commands.length} commands; only the refused one is asked for`,
      );
    d.commands = [found.command];
    if (found.sw === 'allowedPaths' && found.target) {
      // gate-fixes-5 (F1b): the folder a write needs: the target of a mkdir, else its folder (never one level too high)
      const g = grantFolder(found.target, !!found.targetIsDir);
      const ctx = s.boxed ? s.session?.grantContext : undefined;
      if (ctx) {
        // S1: the same check the box makes at its start; a refusal never reaches the Desk (`pointlessApproval`)
        const why = grantPrecheck(g, ctx);
        if (why) {
          delete d.blockedBy;
          d.alwaysRefusal = why.slice(0, 300);
        } else {
          d.alwaysPath = g;
          d.grantFolder = g;
        }
      } else {
        // N4: an unboxed shift never stores an Always folder the box would refuse
        const why = pathGrantRefusal(g, {
          home: homedir(),
          accountHome: accountHome(),
          policyRoot: localPolicyDir(),
          worktrees: this.deps.paths.worktrees,
          runnerRoot: this.deps.paths.root,
        });
        if (why) d.alwaysRefusal = `${g}: ${why}`.slice(0, 300);
        else d.alwaysPath = g;
      }
    }
    return d;
  }

  /**
   * gate-fixes-5: why a write in a boxed `devops_approval` ask cannot be granted by any Desk click (null: it can, or it is
   * no write). `path_spelling`, `path_denied`, `path_unavailable` come from the guard; a `paths` refusal whose folder fails
   * `grantPrecheck` is refused as `path_denied` with its reason (S1); `path_beyond_limit` also raises the local ceiling step.
   */
  private grantRefusal(s: ActiveShift, c: string, v: ReturnType<typeof classifyCommand>): string | null {
    if (v.decision !== 'refused') return null;
    if (v.rule === 'path_spelling' || v.rule === 'path_denied' || v.rule === 'path_unavailable')
      return v.reason ?? `\`${c}\` cannot be approved here (${v.rule})`;
    if (v.rule === 'path_beyond_limit') {
      const g = v.target ? grantFolder(v.target, !!v.targetIsDir) : undefined;
      if (g && s.msg.devops?.requestId) this.deps.ceilingStep?.(s.msg.devops.requestId, s.msg.shiftId, g);
      return v.reason ?? `\`${c}\` needs a change on this computer`;
    }
    const ctx = s.session?.grantContext;
    if (v.rule === 'paths' && v.target && ctx) {
      const g = grantFolder(v.target, !!v.targetIsDir);
      const why = grantPrecheck(g, ctx);
      if (why)
        return `Writing ${v.target}: ${why}. No approval opens it (do not ask with \`aom devops-approval\`): finish what you can, name the folder in \`aom devops-done\` and say the write was not done.`;
    }
    return null;
  }

  /**
   * gate-fixes-3: why a `devops_approval` report must not reach the Desk, or null.
   * - R2-1: in a box with the runner's guard, a named command the guard refuses with a rule no approval opens
   *   (`toolchain_fixed`, `docker_unavailable`): its own message goes back to the helper.
   * - AC4 (N1): EVERY named command is already approved (the boxed guard's `approvedCommands`, else the request's
   *   approval) and the runner's guard refuses none of them (a switch could still open one): approving again changes
   *   nothing, so the helper is told to run it or report the error.
   */
  private pointlessApproval(s: ActiveShift, report: ShiftReport): string | null {
    if (report.kind !== 'outcome' || (report as { outcomeId?: string }).outcomeId !== 'devops_approval')
      return null;
    const data = (report as { data?: { action?: unknown; commands?: unknown; blockedBy?: unknown } }).data;
    if (isDevopsQuestion(String(data?.action ?? ''))) return null;
    const commands = Array.isArray(data?.commands) ? data.commands.map(String).filter((c) => c.trim()) : [];
    if (!commands.length) return null;
    const cfg = s.boxed ? s.session?.guardConfig : undefined;
    const cwd =
      s.sandbox && s.msg.devops ? devopsRequestDir(s.sandbox.root, s.msg.devops.requestId) : undefined;
    // a command the runner's guard still refuses (a switch may open it) is a real ask even when approved before
    let stillRefused = false;
    if (cfg && cwd)
      for (const c of commands) {
        let v: ReturnType<typeof classifyCommand>;
        try {
          v = classifyCommand(c, cfg, cwd, {});
        } catch {
          stillRefused = true;
          continue;
        }
        if (v.decision === 'refused' && (v.rule === 'toolchain_fixed' || v.rule === 'docker_unavailable'))
          return v.reason ?? `\`${c}\` cannot be approved here (${v.rule})`;
        const grant = this.grantRefusal(s, c, v);
        if (grant) return grant;
        // GWP-683: a switch that would not let the command run is never asked for (`curl ... | sh` is never allowed)
        const futile = refusedEvenWithSwitch(c, v, cfg, cwd, {});
        if (futile) {
          const word = SWITCH_OF_RULE[v.rule]?.word ?? v.rule;
          return `\`${c}\`: turning the ${word} switch on would not let it run, so nothing was sent to the owner. The DevOps guard still refuses it (${futile.rule}): ${futile.reason ?? 'not allowed.'} Do not ask for it again; do what you can without it and say in your report what was not done.`;
        }
        if (v.decision === 'refused') stillRefused = true;
        // REVIEW S-2: a write into the tool folder the guard does not parse (`curl -o`, `tar -C`, `unzip -d`) fails in the
        // box all the same, and no click opens it
        const fixed = toolchainFixedPath(c, cfg);
        if (fixed) return toolchainFixedReason(fixed, cfg.toolchainWrite?.dirs[0]);
      }
    const norm = (c: string): string => c.trim().replace(/\s+/g, ' ');
    const approved = new Set(
      (s.boxed && cfg ? cfg.approvedCommands : (s.msg.devops?.approval?.commands ?? [])).map(norm),
    );
    // gate-fixes-6 (F1b): with folders the box opened for this shift, the answer says where it may write
    const folders = s.boxed ? (s.session?.grantFolders ?? []) : [];
    if (!stillRefused && approved.size && commands.every((c) => approved.has(norm(c))))
      return folders.length && cfg && cwd
        ? this.grantedFolderText(folders, commands, cfg, cwd, 'already approved: ')
        : `already approved: run it; if it failed, report the error (an approval cannot change why it failed). ${WRITE_PLACES_NOTE}`;
    // gate-fixes-6: a `--switch paths` ask for commands the runner's guard allows changes nothing: answered here, never
    // sent (an ordinary approval is never rejected this way)
    if (!stillRefused && folders.length && cfg && cwd && data?.blockedBy === 'allowedPaths')
      return this.grantedFolderText(folders, commands, cfg, cwd, '');
    return null;
  }

  /**
   * gate-fixes-6 (S1): "<G> is writable for this shift" only when every named command writes only where the guard can see
   * and inside a granted folder; otherwise the runner cannot tell where it writes.
   */
  private grantedFolderText(
    folders: string[],
    commands: string[],
    cfg: GuardConfig,
    cwd: string,
    prefix: string,
  ): string {
    const list = folders.join(', ');
    const within = (p: string) => folders.some((f) => p === f || p.startsWith(`${f}/`));
    const clear = commands.every((c) => {
      try {
        const w = writeTargetsOf(c, cfg, cwd);
        return !w.opaque && w.targets.every(within);
      } catch {
        return false;
      }
    });
    return clear
      ? `${prefix}${list} is writable for this shift: write inside it by its full path, with any command (appending \`; echo exit=$?\` is fine). If a write failed, report the error (an approval cannot change why it failed).`
      : `${prefix}the Guildwise app cannot tell where this writes; write inside ${list} with a redirection (\`> /full/path\`) or a plain \`cp\`/\`mkdir\`/\`tee\` target. Nothing outside it can be opened from here.`;
  }

  /** The last card worktree check of a DevOps shift (its end, whichever way it ends). */
  private async endCardFence(s: ActiveShift): Promise<void> {
    if (!s.cardFence || s.cardFence.ended) return;
    s.cardFence.ended = true;
    await this.checkCardFence(s);
  }

  /**
   * GWP-164: a conflict shift's terminal reports run one after the other. The first one moves the branch (guards, offline
   * install, checks: minutes); an `aom devops-done` retried meanwhile (its client timed out) waits for it and then gets
   * its answer (already reported, or a fresh attempt after a rejection), never a report without the runner's conflictMove.
   */
  private submit(
    s: ActiveShift,
    report: ShiftReport,
  ): Promise<IpcReportResponse | { status: number; error: string }> {
    if (!s.conflictFf || !isTerminalReport(report)) return this.submitOnce(s, report);
    const prior = s.conflictSubmit;
    const run = (async () => {
      if (prior) await prior.catch(() => undefined);
      return this.submitOnce(s, report);
    })();
    s.conflictSubmit = run;
    return run;
  }

  /** Validates, guards, attaches runner data, sends `shift.report` and waits for the server's verdict. */
  private async submitOnce(
    s: ActiveShift,
    report: ShiftReport,
  ): Promise<IpcReportResponse | { status: number; error: string }> {
    const { msg } = s;
    const terminal = isTerminalReport(report);
    // clear-stopped-shift: the server releases the claim; a run that returns late sends nothing
    if (s.cleared) return { status: 410, error: 'the shift was cleared by DevOps' };
    if (terminal && s.reportState !== 'none') {
      return {
        accepted: false,
        message: 'A terminal report was already recorded for this shift.',
        error: 'already reported',
      };
    }

    // A consult shift answers only (GWP-614): any other report is refused and recorded; the answer leaves redacted.
    if (msg.kind === 'consult') {
      if (report.kind !== 'consult' && report.kind !== 'comment') {
        await this.refuseInConsult(s, `report ${report.kind}`);
        return rejected(
          'In a consultation you only answer: `aom consult answer|decide|no-answer|clarify --text "..."`.',
        );
      }
      if (report.kind === 'consult') report = { ...report, text: redactSecrets(report.text) };
    }
    // GWP-716: a read-only scan only asks questions. The scan guard refuses `aom devops-approval`; this second layer
    // refuses any other approval that still reaches a report, logs it and never sends it
    if (isReadOnlyScan(msg) && isApprovalAsk(report)) {
      const action = redactSecrets(approvalActionOf(report)).slice(0, 300);
      this.log.warn(
        `shift ${msg.shiftId} (${msg.devops?.card?.ref ?? 'no card'}, devops request ${msg.devops?.requestId ?? '?'}): approval refused in a read-only scan: ${action}`,
      );
      return rejected(SCAN_APPROVAL_REFUSAL);
    }
    // quiet-approvals R1: inside the box there is no approval report; leaving the box is one local yes
    if (s.devopsMode === 'box' && isApprovalAsk(report))
      return rejected(
        `You work inside the safety box: an approval is not asked from here. ${outsideWay(this.outerProblemOf(s.msg))}`,
      );
    // GWP-34: a re-check session only closes the request as not needed; it never finishes, approves or runs it
    if (
      s.recheckOnly &&
      report.kind === 'outcome' &&
      (report as { outcomeId?: string }).outcomeId !== 'devops_not_needed'
    )
      return rejected(
        'This session only re-checks the request; report `aom devops-not-needed` or `aom devops-still-needed`.',
      );
    // a session that asked to leave the box reports nothing more (the owner is asked first)
    if (s.devopsOutside)
      return rejected('This session asked to work outside the box and is ending: stop now.');
    // gate-fixes-3 (AC4, R2-1): an approval no Desk click can answer never leaves the runner
    const pointless = this.pointlessApproval(s, report);
    if (pointless) return rejected(pointless);
    // The DevOps engineer never changes a card worktree: refused and reverted before the report goes anywhere (finding 2)
    if (terminal && s.cardFence) {
      const fenced = await this.checkCardFence(s);
      if (fenced) return rejected(fenced);
    }
    // GWP-634: while format/lint findings are with this shift, only a new `devops-done` closes the request
    if (
      terminal &&
      s.conflictFf?.returned &&
      !s.conflictFf.done &&
      !(report.kind === 'outcome' && report.outcomeId === 'devops_done')
    )
      return rejected(
        'The Guildwise app returned format/lint findings on your resolution. Report `aom devops-done --summary "Resolved: ..."` after fixing them, or `aom devops-done --summary "Not resolved: <why>"`.',
      );
    // T7: DevOps resolved on its scratch branch; the runner moves the real branch forward (never DevOps itself)
    if (terminal) await this.applyConflictFfSafe(s, report);
    // GWP-634: format/lint failed: the findings go back to this shift, which repairs them and reports again
    if (terminal && s.conflictReturn && !s.stopAbort.signal.aborted) {
      const text = s.conflictReturn;
      s.conflictReturn = undefined;
      return rejected(text);
    }
    // The shift was stopped while the runner checked or moved the resolution: its shift end does not wait, so nothing of
    // this report may leave the runner (it would arrive after shift.ended).
    if (terminal && s.conflictFf && s.stopAbort.signal.aborted)
      return rejected(
        'the shift was stopped while the Guildwise app checked the resolution; nothing was moved or reported',
      );

    // An unfinished build shift goes on next shift only when it made progress: something must be committed.
    if (report.kind === 'continue') {
      const refused = await continueRefusal(s.worktree?.path, s.startSha);
      if (refused) return rejected(refused);
    }

    let attach: Record<string, unknown> = {};
    let checkNote = '';
    let toSend: ShiftReport = report;
    if (report.kind === 'outcome') {
      const outcome = msg.brief.shift.outcomes.find((o) => o.id === report.outcomeId);
      if (!outcome) {
        const allowed = msg.brief.shift.outcomes.map((o) => o.id).join(', ');
        return rejected(
          `Unknown outcome "${report.outcomeId}" for the ${msg.brief.shift.stageLabel} stage. Allowed: ${allowed}.`,
        );
      }
      const parsed = outcomeDataSchema(outcome.data).safeParse(report.data);
      if (!parsed.success) {
        return rejected(
          `Invalid data for outcome "${outcome.id}" (${outcome.data}): ${parsed.error.message}`,
        );
      }
      toSend = { ...report, data: parsed.data as Record<string, unknown> };
      // E2E change results are the runner's measurement (the tester check below), never what an agent sent.
      if (outcome.data === 'testEvidence' && toSend.data && 'e2eChanges' in toSend.data) {
        const { e2eChanges: _forged, ...clean } = toSend.data;
        toSend = { ...toSend, data: clean };
      }
      // GWP-385: the hosted CI evidence is the runner's measurement too: an agent-sent value is dropped first.
      if (outcome.data === 'testEvidence' && toSend.data && 'hostedCi' in toSend.data) {
        const { hostedCi: _forged, ...clean } = toSend.data;
        toSend = { ...toSend, data: clean };
      }
      // GWP-164: what happened to a conflict resolution is the runner's measurement, never what an agent sent.
      if (report.outcomeId === 'devops_done' && toSend.data)
        toSend = await this.withRequestContainers(s, toSend);

      // A suite card whose suite ran as a runner job: no pass unless the job passed; no failure report that leaves a failed
      // test unnamed; the job's summary goes on the note. The server checks the verdict again.
      const job = msg.brief.suiteJob;
      if (job && outcome.data === 'testEvidence') {
        if (outcome.kind === 'success') {
          const problem = suitePassProblem(job);
          if (problem) return rejected(problem);
        } else {
          const problem = suiteFailProblem(job, s.suiteResults?.tests ?? null, report.note);
          if (problem) return rejected(problem);
        }
        toSend = { ...toSend, note: `${report.note.trimEnd()}\n\n${suiteJobNoteBlock(job)}`.slice(0, 20000) };
      }

      // A suite card without a job: the report still names what "What the regression runs" leaves out.
      if (!job && msg.brief.suiteScopeExcluded?.length && outcome.data === 'testEvidence')
        toSend = {
          ...toSend,
          note: `${report.note.trimEnd()}\n\n${excludedBlock(msg.brief.suiteScopeExcluded).join('\n')}`.slice(
            0,
            20000,
          ),
        };

      // A suite card's unit suites are the runner's measurement: no pass while one runs or failed; a failure report gets a
      // bug section per failing test file (the server files one bug card each, a rerun's same failure is seen again).
      if (s.regressionUnits && outcome.data === 'testEvidence') {
        if (outcome.kind === 'success') {
          const problem = s.regressionUnits.passProblem();
          if (problem) return rejected(problem);
        } else {
          const sections = s.regressionUnits.failSections();
          if (sections)
            toSend = { ...toSend, note: `${report.note.trimEnd()}\n\n${sections}`.slice(0, 20000) };
          if (s.hostedCi) {
            const waited = await Promise.race([
              s.hostedCi,
              new Promise<null>((res) => setTimeout(() => res(null), 120_000).unref?.()),
            ]);
            const hostedCi: HostedCiEvidence =
              waited ??
              ({
                source: 'hosted',
                state: 'unavailable',
                commit: s.startSha ?? '',
                detail: 'CI evidence was still being collected',
                jobs: [],
              } as HostedCiEvidence);
            toSend = { ...toSend, data: { ...toSend.data, hostedCi } };
          }
        }
      }

      // A release prep task: the runner checks the files against the task and keeps them as a local commit; a refusal
      // reaches the server as the task's failure (the agent cannot work around it by reporting again). A proposal task
      // (changelog entries, guide edits) is checked first and a refusal goes back to the agent, who fixes it in this shift.
      if (msg.kind === 'release_prep' && msg.releasePrep && s.prepTask && outcome.id === PREP_OUTCOME.done) {
        if (PREP_TASK_KINDS[msg.releasePrep.task.kind].result === 'proposal') {
          const checked = await finishPrepProposal(s.prepTask, msg.releasePrep);
          if (!checked.ok)
            return rejected(
              `The proposal was not accepted. Fix these and run aom prep done again:\n${checked.findings.map((f) => `- ${f}`).join('\n')}`,
            );
          toSend = { ...toSend, data: { ...toSend.data, proposal: checked.proposal, files: [] } };
        } else {
          const done = await finishPrepTask(
            s.prepTask,
            msg.releasePrep,
            msg.commitAs,
            boundPostAsFor(msg.postAs, msg.releasePrep.remoteUrlNormalized, this.deps.appProbe),
            signOffFor(msg.postAs, msg.releasePrep.remoteUrlNormalized),
          );
          toSend = done.ok
            ? { ...toSend, data: { ...toSend.data, commit: done.commit, files: done.files } }
            : {
                kind: 'outcome',
                outcomeId: PREP_OUTCOME.failed,
                note: done.reason,
                data: { reason: done.reason, refused: true },
              };
        }
      }

      // Transcripts (videos and podcasts): the scout must have looked each one up; the runner attaches the reference.
      if (outcome.data === 'candidates') {
        const filled = this.attachTranscripts(s, toSend.data);
        if ('error' in filled) return rejected(filled.error);
        toSend = { ...toSend, data: filled.data };
      }

      // No fabrication: scouts and curators may only report pages that were opened during this shift (feeds, M5).
      const unopened = checkFeedItemsFetched({
        dataKind: outcome.data,
        data: toSend.data,
        fetched: s.fetched,
        vouched: msg.brief.feed?.candidates.map((c) => c.url) ?? [],
      });
      if (unopened) return rejected(unopened);

      // Research (M6): the checker's note is written into the vault by the runner; the server only hears the path
      // and the citations.
      if (outcome.data === 'publication' && isPublishRequest(toSend.data)) {
        const published = await this.publishNote(s, toSend.data as unknown as PublishRequest);
        if (!published.ok) return rejected(published.error);
        toSend = { ...report, data: published.data };
      }

      // a shift on a read-only checkout has no branch of its own: the shared repository must be as it was at the start
      if (s.readOnlyCheckout && s.repoAtStart) {
        const violations = await readOnlyRepoViolations({ ...this.repoGuardInput(s), branchName: '' });
        if (violations.length > 0) {
          for (const v of violations)
            if (!s.guardViolations.some((x) => x.rule === v.rule && x.detail === v.detail))
              s.guardViolations.push(v);
          return {
            accepted: false,
            message: 'Report rejected by the post-shift guard.',
            error: violations.map((v) => `${v.rule}: ${v.detail}`).join('; '),
            guardViolations: violations,
          };
        }
      }

      if (!s.worktree && outcome.kind === 'success' && outcome.data === 'investigation') {
        const prepared = await this.prepareInvestigation(s, toSend.data as unknown as InvestigationData);
        if ('error' in prepared) return rejected(prepared.error);
        toSend = { ...toSend, data: prepared.data as unknown as Record<string, unknown> };
      }

      if (s.worktree && s.startSha) {
        await this.recordBaseTips(s, true);
        // A submodule left off its pin (agent sandboxes cannot run `git submodule update`) goes back to the pin before
        // the guard and the leftovers commit: a role that commits is judged on every changed path, so the drift would
        // refuse a tester it cannot fix, and `git add -A` would commit it as a pin change. Not during a merge.
        if (msg.agent.permissions.mayCommit && !(await mergeInProgress(s.worktree.path))) {
          // (never a fetch: this runs on the host, on content the agent can write)
          const drift = await resetSubmoduleDrift(s.worktree.path);
          if (drift.reset.length) {
            const note = submoduleResetNote(drift.reset);
            this.log.info(`${msg.brief.card.ref}: ${note}`);
            await this.submit(s, { kind: 'comment', note });
            checkNote = note;
          }
          if (drift.refused) return rejected(drift.refused);
        }
        let accepted: { from: string; to: string; links: RunnerMove[] } | undefined;
        let violations = await runGuard({
          ...(await this.guardInput(s, s.worktree.path, s.startSha)),
          onRunnerMoveAccepted: (m) => {
            accepted = m;
          },
        });
        // (before the violations: the note is true either way)
        if (accepted) await this.noteRunnerMove(s, accepted);
        // A builder spec edit the card asks for is left out of the branch and recorded for the tester, not refused.
        if (
          violations.length > 0 &&
          msg.agent.roleKey === 'builder' &&
          outcome.kind === 'success' &&
          outcome.data === 'buildHandoff'
        ) {
          const routed = await this.routeRefusedE2e(s, violations);
          if (routed) violations = routed;
        }
        if (violations.length > 0) {
          for (const v of violations) {
            if (!s.guardViolations.some((x) => x.rule === v.rule && x.detail === v.detail))
              s.guardViolations.push(v);
          }
          return {
            accepted: false,
            message: 'Report rejected by the post-shift guard.',
            error: violations.map((v) => `${v.rule}: ${v.detail}`).join('; '),
            guardViolations: violations,
          };
        }
        // The tester accounts for every open "E2E change required" entry; the runner finds each made one's commit.
        if (msg.agent.roleKey === 'tester' && outcome.data === 'testEvidence') {
          const entries = (s.brief ?? msg.brief).e2eChanges as E2eChangeEntry[] | undefined;
          const data = toSend.data as Record<string, unknown>;
          const claims = (data.e2eChangeClaims ?? []) as E2eChangeClaim[];
          const { e2eChangeClaims: _claims, e2eChanges: _sent, ...rest } = data;
          if (openE2eChanges(entries).length > 0 || claims.length > 0) {
            const ac = await this.leftoversCommit(s, 'report');
            if (ac.refused) return rejected(refusedReport(ac.refused));
            const checked = await checkTesterE2eChanges({
              worktree: s.worktree.path,
              startSha: s.startSha,
              entries,
              claims,
            });
            if (!checked.ok) return rejected(checked.error);
            toSend = { ...toSend, data: { ...rest, e2eChanges: checked.results } };
          } else {
            toSend = { ...toSend, data: rest };
          }
        }
        if (outcome.kind === 'success' && outcome.data === 'investigation') {
          // The report must be committed on the card branch (or copied into the vault) before the card moves on.
          if (msg.agent.permissions.mayCommit) {
            const ac = await this.leftoversCommit(s, 'report');
            if (ac.refused) return rejected(refusedReport(ac.refused));
            await this.sealSignOff(s);
          }
          const prepared = await this.prepareInvestigation(s, toSend.data as unknown as InvestigationData);
          if ('error' in prepared) return rejected(prepared.error);
          toSend = { ...toSend, data: prepared.data as unknown as Record<string, unknown> };
        }
        if (outcome.kind === 'success' && (outcome.data === 'diffStats' || outcome.data === 'buildHandoff')) {
          const notMeasured = (err: unknown) =>
            rejected(
              `the review diff could not be measured: ${err instanceof Error ? err.message : String(err)}. Try the handoff again`,
            );
          // gate-fixes-2 S9 / GWP-67: the base and origin's default branch are read from origin once (ls-remote), with the
          // repository's credentials, and shared by the local-only check, the stats and the card diff (fail closed)
          let refs: ReviewRefs;
          let auth: { args: string[]; env: Record<string, string> } | undefined;
          try {
            const url = (await git(s.worktree.path, ['remote', 'get-url', 'origin'])).stdout.trim();
            const creds = this.deps.shiftCredentials?.(msg.postAs);
            auth = url && creds?.appFor?.(url) ? await creds.auth(url) : undefined;
            // Build ahead: a stacked card is measured against its base card's commit (only its own changes show).
            const stack = msg.worktree?.stack;
            refs =
              stack && !stack.landed
                ? await stackReviewRefs(s.worktree.path, stack, s.worktree.baseBranch, auth)
                : await reviewRefs(s.worktree.path, s.worktree.baseBranch, auth);
            if (stack && !stack.landed && !(await isAncestor(s.worktree.path, stack.baseSha, 'HEAD')))
              return rejected(
                `this branch no longer contains ${stack.baseCardRef}'s commit ${stack.baseSha.slice(0, 12)} it is built on: merge that commit into this branch first, then hand off again`,
              );
          } catch (err) {
            return notMeasured(err);
          }
          if (msg.agent.permissions.mayCommit) {
            const ac = await this.leftoversCommit(s, 'report');
            if (ac.refused) return rejected(refusedReport(ac.refused));
            // gate-fixes-4 B1: commits only on the clone's local base branch are left out before anything is measured
            const dropped = await this.dropLocalOnlyAtHandoff(s, {
              originSha: refs.baseFrom === 'origin' ? refs.baseSha : null,
            });
            if (typeof dropped === 'string') return rejected(dropped);
            // "Sign off commits (DCO)": the evidence is bound to the signed tip
            await this.sealSignOff(s);
          }
          let stats: Awaited<ReturnType<typeof computeDiffStats>>;
          try {
            stats = await computeDiffStats({
              worktree: s.worktree.path,
              baseBranch: s.worktree.baseBranch,
              architecturalGlobs: msg.brief.project.architecturalGlobs,
              refs,
            });
          } catch (err) {
            return notMeasured(err);
          }
          attach = { diffStats: stats, riskTier: riskTier(stats, msg.brief.card.cardType) };
          // lean team: the commit the evidence is bound to, the changed paths (the server computes the high-risk flag from
          // them) and the diff for the owner approval. Measured after the autocommit above, by the runner, never by the agent.
          if (outcome.data === 'buildHandoff') {
            let cd: Awaited<ReturnType<typeof computeCardDiff>>;
            try {
              cd = await computeCardDiff(s.worktree.path, s.worktree.baseBranch, auth, refs);
            } catch (err) {
              return notMeasured(err);
            }
            attach = { ...attach, headSha: cd.headSha, changedPaths: cd.changedPaths, diff: cd.diff };
          }
        }
      }
      // the person's new game files (brought in at a build shift only) must be in the card branch before any success
      // hand-off, with or without handoff checks
      if (outcome.kind === 'success' && s.gameFiles && s.worktree) {
        const held = await gameFilesHandoffRefusal(s.worktree.path, s.gameFiles?.commitSha);
        if (held) return rejected(held);
      }
      // The handoff checks (lint, format, typecheck over the whole repository, and a builder's unit test runs) run on this
      // commit, by the runner, for every success handoff of a builder, tester or writer, and for any role's build handoff
      // (a custom role at a build stage): anything but a pass refuses it here, and the refusal is posted on the card.
      // Outside the worktree block on purpose: a shift without a worktree or start commit is refused, never let through.
      const cb = msg.brief.checks;
      if (
        outcome.kind === 'success' &&
        cb &&
        (isHandoffCheckRole(msg.agent.roleKey) || outcome.data === 'buildHandoff') &&
        !msg.agent.isDevops
      ) {
        const checked = await this.handoffChecks(s, outcome.data, toSend, attach, cb);
        if ('refused' in checked) return rejected(checked.refused);
        attach = checked.attach;
        if (checked.summary) checkNote = checkNote ? `${checkNote} ${checked.summary}` : checked.summary;
      }
    }

    // A reviewer's verdict carries the risk call (backlog #70) and, for an approval at the review stage, the requirement
    // checklist (GWP-114): review-report-rules.ts.
    const reviewRefusal = reviewReportRefusal({
      roleKey: msg.agent.roleKey,
      stage: msg.brief.shift.stage,
      outcomes: msg.brief.shift.outcomes,
      report,
      data: (toSend as { data?: Record<string, unknown> }).data,
    });
    if (reviewRefusal) return rejected(reviewRefusal);

    // The BA's finalize lists every requirement and acceptance criterion with a verdict. The server stays tolerant of
    // reports without one.
    if (report.kind === 'outcome') {
      const sent = (toSend as { data?: { checklist?: unknown } }).data;
      if (msg.agent.roleKey === 'ba' && report.outcomeId === 'finalized' && !sent?.checklist) {
        const card = msg.brief.card;
        const f = (card?.fields ?? {}) as { requirements?: unknown; acceptanceCriteria?: unknown };
        const hasItems =
          (typeof f.requirements === 'string' && f.requirements.trim() !== '') ||
          (Array.isArray(f.acceptanceCriteria) && f.acceptanceCriteria.length > 0);
        if (hasItems && !card?.investigationOnly)
          return rejected(
            'Finalize needs the requirement checklist: list every requirement and acceptance criterion of the card with its class (required or optional), its verdict (met, not_met or deferred) and a one-line reason, write it as JSON in your scratch directory and add `--checklist-file <checklist.json>`. Run the command again.',
          );
      }
    }

    // A verdict (a review or test outcome in a card worktree, whatever role works the stage: the server names it on each
    // brief outcome, an older server by the stage id) is bound to the runner's record of the card branch tip, never to
    // the worktree: the branch is not on origin while the card runs, and agents can write the clone's refs. A tip that
    // moved or cannot be confirmed refuses the report here, before anything is sent (the server refuses a verdict without
    // a head, `verdict_head_missing`). Every other report keeps only a head an earlier step measured.
    const verdictKind =
      toSend.kind === 'outcome' && s.worktree ? reportVerdictKind(msg.brief.shift, toSend.outcomeId) : null;
    if (verdictKind) {
      const path = verdictHeadPath(verdictKind, msg.agent.permissions.mayCommit === true);
      const bound = await this.boundVerdictHead(s, path, attach);
      if ('refused' in bound) return rejected(bound.refused);
      attach = { ...attach, headSha: bound.headSha };
    }

    const reportId = uuidv7();
    if (terminal) s.reportState = 'pending';
    let settleTerminal: () => void = () => undefined;
    if (terminal) s.terminalVerdict = new Promise<void>((r) => (settleTerminal = r));
    const verdict = new Promise<ReportVerdict | 'timeout'>((resolve) => {
      // The verdict is applied right here, not after the await below: the server's stop can arrive in the same
      // socket read and must already see the accepted report.
      s.pendingReports.set(reportId, (v) => {
        if (terminal) this.applyTerminalVerdict(s, v);
        settleTerminal();
        resolve(v);
      });
      setTimeout(() => {
        if (s.pendingReports.delete(reportId)) {
          settleTerminal();
          resolve('timeout');
        }
      }, this.deps.reportWaitMs ?? 120_000).unref?.();
    });
    // T10 (R4-S3): the switch an approval names follows the guard's own refusal of that exact command, never the agent
    if (msg.agent.isDevops && toSend.kind === 'outcome' && toSend.outcomeId === 'devops_approval')
      toSend = { ...toSend, data: this.checkedSwitch(s, toSend.data) };
    if (
      msg.agent.isDevops &&
      toSend.kind === 'outcome' &&
      (toSend as { outcomeId?: string }).outcomeId === 'devops_approval'
    )
      try {
        this.deps.onDevopsApproval?.(
          msg,
          ((toSend as { data?: unknown }).data ?? {}) as Record<string, unknown>,
          s.devopsMode,
        );
      } catch {
        // advisory: the server raises the Desk item either way
      }
    this.deps.transport.send('shift.report', { shiftId: msg.shiftId, reportId, report: toSend, ...attach });
    const result = await verdict;

    if (result === 'timeout') {
      // Persisted in the outbox: it will be delivered when the server is reachable.
      return { accepted: true, message: `Queued. ${ACCEPTED_MESSAGE}` };
    }
    if (!result.accepted) return rejected(result.error ?? 'the server rejected the report', result.matches);
    if (report.kind === 'outcome') await this.advanceRestorePoint(s);
    return {
      accepted: true,
      message: `${result.message ?? (terminal ? ACCEPTED_MESSAGE : 'Recorded.')}${checkNote ? ` ${checkNote}` : ''}`,
      ...(result.matches ? { matches: result.matches } : {}),
    };
  }

  /**
   * The head a reviewer's or tester's report is bound to: the runner's record of the card branch tip (`verdictHead`).
   * The record must still be the commit the shift started at (or the tip this shift's own earlier tester report
   * recorded). A tester's own guard-checked commits are recorded first and then confirmed from the record; a commit that
   * is not in the record is never reported.
   */
  private async boundVerdictHead(
    s: ActiveShift,
    role: 'reviewer' | 'tester',
    attach: Record<string, unknown>,
  ): Promise<{ headSha: string } | { refused: string }> {
    const wt = s.worktree;
    if (!wt || !s.startSha)
      return {
        refused: 'the commit this shift started at is not known: no verdict was sent. Ask with aom question',
      };
    const startSha = s.startSha;
    const head = (verdictSha: string) =>
      verdictHead({ repoPath: wt.path, branch: wt.branchName, verdictSha });
    try {
      let tip = await head(s.verdictTip ?? startSha);
      if (role === 'tester') {
        const measured = await this.testerMeasuredTip(wt, startSha, attach);
        if (typeof measured !== 'string') return measured;
        if (measured !== tip) {
          await recordTip(wt.path, `refs/heads/${wt.branchName}`, measured, 'verdict');
          tip = await head(measured);
          s.verdictTip = measured;
        }
      }
      return { headSha: tip };
    } catch (err) {
      if (err instanceof VerdictHeadMovedError) return { refused: verdictMovedText(err, role) };
      if (err instanceof VerdictHeadUnknownError)
        return {
          refused: `the card branch tip could not be confirmed (${err.message}): no verdict was sent. Run the command again; if it keeps failing, ask with aom question`,
        };
      throw err;
    }
  }

  /**
   * The committed tip a tester's report measured: the commit the handoff checks ran on, else the card branch read by the
   * runner after this report's guard. It must descend from the commit the shift started at.
   */
  private async testerMeasuredTip(
    wt: WorktreeResult,
    startSha: string,
    attach: Record<string, unknown>,
  ): Promise<string | { refused: string }> {
    const fromChecks = typeof attach.headSha === 'string' ? attach.headSha : '';
    const measured =
      fromChecks ||
      (
        await git(wt.path, ['rev-parse', '--verify', '-q', `refs/heads/${wt.branchName}^{commit}`])
      ).stdout.trim();
    if (!/^[0-9a-f]{40,64}$/.test(measured))
      return {
        refused:
          'the card branch tip could not be read: no verdict was sent. Run the command again; if it keeps failing, ask with aom question',
      };
    if (
      measured !== startSha &&
      (await git(wt.path, ['merge-base', '--is-ancestor', startSha, measured])).exitCode !== 0
    )
      return {
        refused: `the card branch (${measured.slice(0, 10)}) does not build on the commit this shift started at (${startSha.slice(0, 10)}): no verdict was sent. Do not rewrite the branch; ask with aom question`,
      };
    return measured;
  }

  /** What a terminal report's verdict does to the shift; runs when the verdict arrives. */
  private applyTerminalVerdict(s: ActiveShift, v: ReportVerdict): void {
    if (!v.accepted || v.continueShift) {
      // Rejected, or a builder's test question under "Test without an environment": the shift goes on and may still hand off.
      s.reportState = 'none';
      return;
    }
    s.reportState = 'accepted';
    s.reportAccepted = true;
    s.graceTimer = setTimeout(
      () => void s.session?.stop('report_accepted'),
      this.deps.exitGraceMs ?? 120_000,
    );
    s.graceTimer.unref?.();
  }
}

/**
 * The architect's own fields of a design report, copied into the data the runner forwards. The body, commit and report
 * text are runner-owned and are not taken from the agent.
 */
function architectFields(data: InvestigationData): Partial<InvestigationData> {
  return {
    ...(data.assumptions ? { assumptions: data.assumptions } : {}),
    ...(data.noAssumptions ? { noAssumptions: data.noAssumptions } : {}),
    ...(data.review ? { review: data.review } : {}),
    ...(data.size ? { size: data.size } : {}),
    ...(data.testsOnly ? { testsOnly: true } : {}),
  };
}

/** The note the architect's prompt gets about the merge of the latest main branch. */
/** `shift.started.branchUpdate` of an update outcome (within the wire's limits). */
export function branchUpdateWire(r: BranchUpdateOutcome): BranchUpdateWire {
  switch (r.result) {
    case 'up_to_date':
      return { result: 'up_to_date', tip: r.tip };
    case 'merged':
      return { result: 'merged', from: r.from, to: r.to, tip: r.tip };
    case 'conflict':
      return {
        result: 'conflict',
        from: r.from,
        tip: r.tip,
        files: r.files.slice(0, 200).map((f) => f.slice(0, 500)),
      };
    default:
      return {
        result: 'failed',
        reason: r.reason.slice(0, 500),
        ...(r.from ? { from: r.from } : {}),
        ...(r.tip ? { tip: r.tip } : {}),
      };
  }
}

export function mainSyncNote(sync: NonNullable<ActiveShift['syncMain']>, outOfScope?: string[]): string {
  switch (sync.result) {
    case 'conflict_in_card':
      return [
        '## A merge of the main branch is waiting in your worktree',
        `Merging the latest main branch into this card conflicts in: ${(sync.files ?? []).join(', ')}.`,
        'Resolve it first: fix the conflicted files so both sides keep their intent (no behaviour change), `git add` them, `git commit --no-edit`, then `aom git verify-merge`. Your report is refused while the merge is unfinished.',
      ].join('\n');
    case 'merged_into_working':
      return '## Main branch\nThe latest main branch was merged into the working branch (and pushed) before this card branch was cut from it.';
    case 'merged_into_card':
      return '## Main branch\nThe working branch could not take the latest main branch directly, so it was merged into this card branch.';
    case 'skipped_conflict':
      return outOfScope?.length
        ? `## Main branch\nThe latest main branch conflicts in files you cannot write (${outOfScope.join(', ')}): the merge was undone and the card branch is as before. Work on it as it is.`
        : '## Main branch\nThe latest main branch conflicts with the working branch; it was not merged.';
  }
}

const refusedReport = (f: Parameters<typeof describeRefusal>[0]): string =>
  f.reason === 'mass_deletion' || f.reason === 'tree_revert'
    ? `The Guildwise app did not commit your pending changes as Work in progress: ${describeRefusal(f)}. Nothing in the worktree was changed. If the deletion is intended, commit it yourself with a message that says why, then report again. If it is not, restore the files from HEAD and report again. If you did not make these changes, ask with aom question.`
    : `The Guildwise app did not commit your pending changes as Work in progress: ${describeRefusal(f)}. Nothing in the worktree was changed. ${refusalAdvice(f)} Then report again. If you did not make these changes, ask with aom question.`;

const rejected = (error: string, matches?: LedgerMatch[]): IpcReportResponse => ({
  accepted: false,
  message: `Report rejected: ${error}`,
  error,
  ...(matches ? { matches } : {}),
});
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The action of a `devops_approval` report ('' for any other report). */
const approvalActionOf = (report: ShiftReport): string =>
  String((report as { data?: { action?: unknown } }).data?.action ?? '');

/** A `devops_approval` report that asks for an approval, not a question (`aom devops-question` reports "Question: ..."). */
const isApprovalAsk = (report: ShiftReport): boolean =>
  report.kind === 'outcome' &&
  (report as { outcomeId?: string }).outcomeId === 'devops_approval' &&
  !isDevopsQuestion(approvalActionOf(report));

/** What a read-only scan is told when it reports an approval (GWP-716). */
export const SCAN_APPROVAL_REFUSAL =
  'This is a read-only scan: it asks no approvals. Ask with `aom devops-question --text "<question>" --reason "<what you checked>"`, or finish with `aom devops-done` and name what the scan could not do.';

/**
 * The longest the checks before a conflict move can take (offline submodule fill, offline install, the safe fixes, the
 * checks, one after the other): the end of a conflict shift waits at most this long for the report that carries the move.
 */
export const CONFLICT_SUBMIT_WAIT_MS =
  CONFLICT_SUBMODULE_TIMEOUT_MS + CONFLICT_PREP_BUDGET_MS + CONFLICT_AUTOFIX_TIMEOUT_MS + CHECKS_BUDGET_MS;

/** After a stop, the shift end waits this long for the aborted pre-move checks to be killed and reaped. */
export const CONFLICT_ABORT_GRACE_MS = 10_000;

/** GWP-743: the shift end waits this long for a session that is still running to stop. */
export const TEARDOWN_STOP_MS = 15_000;

export type SettleOutcome =
  | { kind: 'settled' }
  | { kind: 'rejected'; error: unknown }
  | { kind: 'timeout' }
  | { kind: 'aborted' };

/** Waits for `p` to settle, at most `ms`, and no longer than until `signal` aborts. Never throws. */
export async function settleWithin(
  p: Promise<unknown>,
  ms: number,
  signal?: AbortSignal,
): Promise<SettleOutcome> {
  if (signal?.aborted) return { kind: 'aborted' };
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race<SettleOutcome>([
      p.then(
        (): SettleOutcome => ({ kind: 'settled' }),
        (error: unknown): SettleOutcome => ({ kind: 'rejected', error }),
      ),
      new Promise<SettleOutcome>((r) => {
        timer = setTimeout(() => r({ kind: 'timeout' }), ms);
      }),
      new Promise<SettleOutcome>((r) => {
        onAbort = () => r({ kind: 'aborted' });
        signal?.addEventListener('abort', onAbort, { once: true });
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    if (onAbort) signal?.removeEventListener('abort', onAbort);
  }
}

/** Finds a valid terminal ```aom-report {json}``` block in the last assistant text. */
export function extractFallbackReport(text: string): ShiftReport | null {
  const re = /```aom-report\s*([\s\S]*?)```/g;
  let last: string | undefined;
  for (let m = re.exec(text); m; m = re.exec(text)) last = m[1];
  if (!last) return null;
  try {
    const parsed = ShiftReportSchema.safeParse(JSON.parse(last));
    return parsed.success && isTerminalReport(parsed.data) ? parsed.data : null;
  } catch {
    return null;
  }
}

/** The architect also writes the project's investigation folder and the card's report path (repository location). */
function extraWritableGlobsOf(msg: ActiveShift['msg']): string[] {
  const inv = msg.brief.investigation;
  return msg.agent.roleKey === 'architect' && inv && inv.location === 'repo'
    ? [...(inv.folder ? [`${inv.folder}/**`] : []), inv.reportPath]
    : [];
}

/** The builder's in-shift `aom git update-branch` state (see `ActiveShift.inShiftUpdate`). */
export interface InShiftUpdate {
  from: string;
  target: string;
  state: 'merging' | 'done';
  /** `game_files`: the merge of a later game upload (the card's base does not move with it). */
  source?: 'game_files';
}

/**
 * Why `aom git update-branch` is refused in this shift (null: allowed): the server's offer and refusal
 * (`prepare.updateBranchCommand`), a role that may not commit and edit, and a stacked card.
 */
export function updateBranchRefusal(msg: ShiftStartMsg): string | null {
  if (msg.kind !== 'card') return '`aom git update-branch` is for a card shift';
  if (!msg.agent.permissions.mayCommit || !msg.agent.permissions.allowedTools.includes('edit'))
    return '`aom git update-branch` is not available to a read-only role';
  const offer = msg.prepare.updateBranchCommand;
  if (!offer) return '`aom git update-branch` is not available in this shift: the server did not offer it';
  if (offer.refused === 'stacked' || msg.worktree?.stack)
    return `This card is built on another card's branch; it is never merged with ${offer.workingBranch} and moves with its base card. Work on the branch as it is.`;
  if (offer.refused === 'reviewed')
    return 'The review verdict has been given on this card. The reviewed commit is the one that lands, so the branch is not updated.';
  if (offer.refused === 'stage') return '`aom git update-branch` is for the build stage.';
  if (offer.refused) return '`aom git update-branch` is not available for this card in this stage.';
  return null;
}

/** The shift's instructions name `aom git update-branch`: offered, not refused, and allowed for this role. */
export const updateBranchOffered = (msg: ShiftStartMsg): boolean => updateBranchRefusal(msg) === null;
