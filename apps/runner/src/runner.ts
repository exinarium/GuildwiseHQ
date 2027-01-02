import { execFile, spawn as nodeSpawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir, hostname, platform } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import {
  AGENT_TEST_RUN_CAPABILITY,
  APP_DRAFT_CAPABILITY,
  APP_INTEGRATIONS_CAPABILITY,
  ApprovalPasskeyPayloadSchema,
  BOARD_VERBS_CAPABILITY,
  BOOTSTRAP_CAPABILITY,
  type BrokenRepoReport,
  blockedSwitch,
  CAPABILITY_REGISTRY_FEATURE,
  type CardRebuildPayload,
  type CardRebuildResult,
  type CardRestackPayload,
  type CardRestackResult,
  CEO_DIAGNOSTICS_CAPABILITY,
  CEO_FULL_POWER_CAPABILITY,
  CEO_READ_BOX_CAPABILITY,
  CHAT_ACCOUNTS_CAPABILITY,
  CHAT_ACTIVITY_CAPABILITY,
  CHAT_ACTIVITY_FEATURE,
  CHAT_PROFILE_FEATURE,
  CHECKS_CAPABILITY,
  CHECKS_POLICY_CAPABILITY,
  CI_CHECKS_CAPABILITY,
  CI_IMPORT_CAPABILITY,
  CI_LOG_FETCH_CAPABILITY,
  CI_RUN_CAPABILITY,
  CI_RUN_STARTED_CAPABILITY,
  CLAUDE_ACCOUNTS_CAPABILITY,
  CLAUDE_MAIN_SWAP_CAPABILITY,
  COMMIT_STATUS_CAPABILITY,
  CONSULT_CHAIN_CAPABILITY,
  COPY_ADDRESS_CAPABILITY,
  CommandPayloadSchemas,
  DELEGATE_GRANTS_FEATURE,
  DELIVERY_CAPABILITY,
  DEPLOY_COMMIT_PROBE_CAPABILITY,
  DEPLOY_COMMIT_PROBE_SUBMODULES_CAPABILITY,
  DEPLOY_CONNECT_CAPABILITY,
  DEPLOY_DIRECT_CAPABILITY,
  DEPLOY_MOVE_CAPABILITY,
  DEPLOY_OWN_SCRIPT_CAPABILITY,
  DEPLOY_SETUP_CAPABILITY,
  DEPLOY_SETUP_V2_CAPABILITY,
  DESIGN_REVIEW_CAPABILITY,
  DEVOPS_PARK_FEATURE,
  DEVOPS_RECHECK_AFTER_MS,
  DEVOPS_RECHECK_EVERY_MS,
  DEVOPS_STATE_CAPABILITY,
  DEVOPS_SWITCH_LABEL,
  type DeployExecPayload,
  DeployExecPayloadSchema,
  type DeployExecResult,
  DevopsApprovalDataSchema,
  type DevopsAuditEntry,
  DIRECT_MODEL_CAPABILITY,
  DISK_GUARD_CAPABILITY,
  DISK_GUARD_FEATURE,
  type DiskLimitsWire,
  defaultHost,
  devopsPrepInBox,
  devopsRuntimeProblem,
  devopsScanInBox,
  type EnvEnsurePayload,
  EnvEnsurePayloadSchema,
  GIB,
  HELD_DENY_CAPABILITY,
  HOUSEKEEPING_CAPABILITY,
  INTEGRATIONS_VERSION,
  INVOLVEMENT_CHOICE_FEATURE,
  type InstallableRuntime,
  type IntegrationKindId,
  type IpcRpcResponse,
  isKeyScope,
  LOCAL_REPO_CAPABILITY,
  LOCAL_VAULT_CAPABILITY,
  MAIN_ACCOUNT,
  MAX_TOOLS_REPORTED,
  type McpAuthState,
  MENTION_WORK_CAPABILITY,
  MERGE_CHECK_CAPABILITY,
  MERGE_CHECK_LAND_CAPABILITY,
  type MergeCheckLandPayload,
  type MergeCheckLandResult,
  normalizeRemoteUrl,
  OFFICE_ONLY_CAPABILITY,
  OFFICE_ONLY_ERROR,
  officeRefusal,
  PACK_AUTHORING_CAPABILITY,
  PACK_CREDENTIALS_BOUND_CAPABILITY,
  PACK_SCRIPT_GATE_CAPABILITY,
  PACKS_CAPABILITY,
  PasskeyOfferPayloadSchema,
  PasskeyWithdrawPayloadSchema,
  POST_AS_CAPABILITY,
  POST_AS_V2_CAPABILITY,
  POST_MERGE_IMAGES_CAPABILITY,
  POST_MERGE_PROGRESS_FEATURE,
  POST_MERGE_UNITS_CAPABILITY,
  type PostAsPlan,
  PostAsPlanSchema,
  PR_LIST_CAPABILITY,
  PR_LIST_CAPABILITY_2,
  PR_NOTICE_CAPABILITY,
  PR_REVIEW_CAPABILITY,
  PR_REVIEW_FOLLOWUP_CAPABILITY,
  PR_REVIEW_INTENT_CAPABILITY,
  PR_REVIEW_PAIR_CAPABILITY,
  PR_REVIEW_RANGE_CAPABILITY,
  PR_REVIEW_SETTINGS_CAPABILITY,
  PREFLIGHT_CAPABILITY,
  PREFLIGHT_REQUEST_CAPABILITY,
  PRIVATE_ENDPOINTS_CAPABILITY,
  PROJECT_PLAN_CAPABILITY,
  PROVIDER_ACCOUNTS_CAPABILITY,
  PROVIDER_KEYS_BOUND_CAPABILITY,
  PROVIDER_KEYS_CAPABILITY,
  type ProviderAccountPromoteResult,
  QUESTION_CONTINUE_CAPABILITY,
  READONLY_DESIGN_CAPABILITY,
  RECIPE_FILES_CAPABILITY,
  REJECT_LIMIT_CAPABILITY,
  RELAY_FEATURE,
  RELAY_FORGE_HINT_FEATURE,
  RELEASE_DOCS_PREP_ASSISTANT_PACK_CAPABILITY,
  RELEASE_DOCS_PREP_CAPABILITY,
  RELEASE_DOCS_PREP_CHANGELOG_CAPABILITY,
  RELEASE_DOCS_PREP_GUIDE_PATH_CAPABILITY,
  RELEASE_DOCS_PREP_WRITER_TASKS_CAPABILITY,
  RELEASE_FACTS_CAPABILITY,
  RELEASE_PUBLISH_CAPABILITY,
  RELEASE_REF_CLEANUP_CAPABILITY,
  RELEASE_SHIP_CAPABILITY,
  REPAIR_FEATURE,
  REPLAY_CAPABILITY,
  REPO_INSPECT_CAPABILITY,
  type ReleasePreparePayload,
  ReleaseSignPayloadSchema,
  type RepoInitialCommitPayload,
  type RepoInitialCommitResult,
  type RepoOpenPrPayload,
  type RepoOpenPrResult,
  type RepoReport,
  RUN_STATUS_ACK_FEATURE,
  RUN_USAGE_FEATURE,
  RUNNER_PIN_CAPABILITY,
  RUNNER_UPDATE_CHECK_CAPABILITY,
  RUNTIME_GUARANTEES,
  type RunnerCommandName,
  type RunnerDiagnosticsResult,
  type RunnerUpdateCheckResult,
  type RunnerUpdateState,
  type RuntimeEnvironment,
  type RuntimeInfo,
  SAFETY_STATE_FEATURE,
  SEAL_AAD_CAPABILITY,
  SESSION_TURNS_CAPABILITY,
  SESSION_VERBS_CAPABILITY,
  SETUP_SCAN_CAPABILITY,
  type ServerToRunner,
  SHIFT_LIMIT_CAPABILITY,
  SHIFT_LIMIT_REPORT_CAPABILITY,
  SHORT_CLI_FEATURE,
  type ShiftLimitSetting,
  type ShiftLimitSource,
  SIGN_OFF_CAPABILITY,
  type SignedReleaseProof,
  STACK_CAPABILITY,
  STORAGE_CAPABILITY,
  STORAGE_DELETE_CAPABILITY,
  type Starter,
  SUITE_JOB_CAPABILITY,
  SUITE_JOB_SCOPE_CAPABILITY,
  shiftLimitSourceOf,
  signOffFor,
  TOOL_ANSWER_FEATURE,
  TOOL_MANAGER_CAPABILITY,
  TOOL_POLICY_FEATURE,
  TRACKER_POST_AS_CAPABILITY,
  TURN_DROPPED,
  UNLIMITED_SHIFTS,
  uuidv7,
  VAULT_REMOVE_CAPABILITY,
  type VaultWriteCommand,
  type WorktreeSweepResult,
} from '@aom/shared';
import { configSignInFolders, signInBackfill } from './adapters/account-folders.ts';
import { ensureClaudeAccount } from './adapters/claude-account-provision.ts';
import { ClaudeAccountRegistry, recheckMainUsage } from './adapters/claude-accounts.ts';
import { probeClaudeLogin } from './adapters/claude-auth.ts';
import { sweepVertexKeys } from './adapters/claude-backend.ts';
import { ClaudeCodeAdapter, realClaudeBlocked } from './adapters/claude-code.ts';
import { recoverClaudeMainSwap, swapClaudeMain } from './adapters/claude-main-swap.ts';
import { isLiveSessionDir, sweepSessionSettings } from './adapters/claude-session-settings.ts';
import { formatLimitTime } from './adapters/claude-usage-limit.ts';
import { codexMainFolder, detectCodex } from './adapters/codex.ts';
import { detectGemini, geminiMainFolder } from './adapters/gemini.ts';
import { probeDevopsBoxStart } from './adapters/harness-session.ts';
import {
  CODEX_DEF,
  GEMINI_DEF,
  LoginAccountRegistry,
  swapMainLoginAccount,
} from './adapters/login-accounts.ts';
import { type CopyRuntime, dropSignedOutCopies, sweepUnregisteredCopies } from './adapters/login-copies.ts';
import { buildAdapters } from './adapters/registry.ts';
import { withWorktreeHeld } from './adapters/sandbox-placeholders.ts';
import { configureSessionPriority, DEFAULT_SESSION_PRIORITY } from './adapters/session-priority.ts';
import type { RuntimeAdapter } from './adapters/types.ts';
import { AppDraftRuns } from './app-draft/draft.ts';
import { appTokenProbe, checkAppAccess } from './apps/access-check.ts';
import { AppTokenBroker } from './apps/broker.ts';
import { AppKeyStore } from './apps/store.ts';
import { ServerHttp } from './attachments/index.ts';
import { BootstrapExecutor, toolReportsById } from './bootstrap/index.ts';
import { probeBwrap } from './box/bwrap.ts';
import { devopsWriteCheck, type probeDevopsBoxWrites } from './box/devops-write-check.ts';
import { LABEL as INSTANCE_LABEL } from './box/docker-proxy.ts';
import { DeployHosts, GITHUB_ASSET_HOSTS } from './box/egress-allow.ts';
import { FirstToolCheck } from './box/first-tool-check.ts';
import { checkFolder, underRoot } from './box/folder-check.ts';
import {
  configureDevopsWritten,
  devopsWrittenFolderOf,
  grantFolders,
  inGrantFolder,
} from './box/grant-record.ts';
import { recipeSha256 } from './box/recipe-approval.ts';
import { RestorePoints } from './box/restore-points.ts';
import {
  dockerApi,
  downTestServices,
  parseRecipe,
  planTestServices,
  RECIPE_EGRESS_KIND,
  RecipeApprovals,
  recipeDigests,
  runTestServices,
  type TestRecipe,
} from './box/test-services.ts';
import {
  allGuarded,
  clearToolchainWriters,
  depsBoxPlan,
  type GuardRoots,
  guardRoots,
  liveToolchainWriters,
  type RootStatus,
  recipeBoxPlan,
  refusedCode,
  runnerPinnable,
  TreePins,
  toolBoxExecutor,
  toolchainWriteDir,
  withNoToolchainWriter,
} from './box/tool-box.ts';
import { MacBoxStart, probeMacBrowserBox } from './browser/mac-box.ts';
import { BrowserService } from './browser/service.ts';
import { browserBoxTools, browserToolStatus, resolveRunnerBrowser, seatbeltBox } from './browser/status.ts';
import { PackCredentialStore } from './capabilities/pack-credentials.ts';
import { PackManager } from './capabilities/packs.ts';
import { CapabilityRegistry } from './capabilities/registry.ts';
import { runnerDiagnostics } from './ceo/diagnostics.ts';
import { ChatManager } from './chat/chat.ts';
import { AgentTestRuns } from './checks/agent-test-run.ts';
import { PostMergeRuns } from './checks/post-merge.ts';
import { cleanupLeftovers, defaultDockerCli } from './checks/post-merge-images.ts';
import { prepareAdapter } from './checks/prepare-adapter.ts';
import { capture } from './checks/run.ts';
import { SuiteJobs } from './checks/suite-jobs.ts';
import { CiExecutor } from './ci/executor.ts';
import { collectHostedForShift } from './ci/hosted-collect.ts';
import { fetchCiLog } from './ci/log-fetch.ts';
import { ciPostgresUp, sweepCiServices } from './ci/postgres.ts';
import {
  CiSecretApprovals,
  type CiSecretRelease,
  ciJobSecrets,
  ciSecretHeldIn,
  ciSecretReleaseOf,
  ciSecretSameSlot,
} from './ci/secrets.ts';
import {
  browserMcpIgnored,
  browserMcpWanted,
  CodexRuntimeConfigSchema,
  loadConfig,
  type RunnerConfig,
  saveConfig,
} from './config.ts';
import { type BackoffOptions, RunnerClient, toWsUrl, UNPAIRED_MESSAGE } from './connection/client.ts';
import { Outbox } from './connection/outbox.ts';
import { probeCommit } from './delivery/commit-probe.ts';
import { DeployConnector } from './delivery/connect.ts';
import { DeployKeys } from './delivery/deploy-keys.ts';
import { DeployExecutor } from './delivery/exec.ts';
import { DeployMover } from './delivery/move.ts';
import { DeployPreparer } from './delivery/prepare.ts';
import { runDeployProbe } from './delivery/probe.ts';
import { DeliveryService } from './delivery/service.ts';
import { expireKeptContainers, teardownRequest } from './devops/containers.ts';
import {
  installCacheRoot,
  runDependencyChange,
  sweepInstallCaches,
  type ToolGate,
} from './devops/dependency-install.ts';
import { redactCommand } from './devops/guard.ts';
import { setOwnerSignInDirs } from './devops/home-secrets.ts';
import {
  appendHousekeepingAudit,
  Housekeeping,
  localSweepAuditRecord,
  removalBusyPaths,
} from './devops/housekeeping.ts';
import {
  describeCacheRemovals,
  type JobCacheResult,
  newSkips,
  sweepJobCaches,
} from './devops/job-home-caches.ts';
import { pruneBackups } from './devops/repair/backup.ts';
import {
  DEVOPS_SWEEP_INTERVAL_MS,
  type DevopsSweepResult,
  describeRemovals,
  sweepDevopsFolders,
} from './devops/request-folders.ts';
import { boxRefusal, type DevopsMode, outsideWay, type RecheckFacts } from './devops/requests.ts';
import { verifyRights } from './devops/rights.ts';
import {
  type RememberedFolder,
  SignInMemory,
  type SignInTool,
  signInMemoryFile,
} from './devops/sign-in-memory.ts';
import { markOverrideRequestSent, pendingOverrideRequest } from './direct/backend-cli.ts';
import { enterOfficeKey } from './direct/office-key.ts';
import { ProviderStore } from './direct/store.ts';
import { realDoctorProbes } from './doctor/probes.ts';
import { PreflightReporter, type PreflightReporterDeps, reportForServer } from './doctor/reporter.ts';
import { buildReport, evaluateDoctor, evaluateDoctorPart } from './doctor/run.ts';
import { signInKeyOf } from './doctor/sign-in-key.ts';
import { type AppTokenSource, brokerTokenSource } from './external/app-token.ts';
import { ExternalAdapters } from './external/index.ts';
import { JiraCredentialStore, jiraFile, resolveJira } from './external/jira-store.ts';
import { OutboundExecutor } from './external/outbound.ts';
import { AgentGit } from './forge/agent-git.ts';
import {
  type ActorScope,
  actorScope,
  appOriginRefusal,
  commandCarriesPlan,
  devopsRepoUrls,
  missingPlanRefusal,
  payloadRepoUrls,
  releaseUncoveredRepos,
} from './forge/app-actor.ts';
import { appRepos } from './forge/app-repos.ts';
import { LiveOnce, postCommitStatus } from './forge/commit-status.ts';
import { recheckFile, touchRecheck } from './forge/connect.ts';
import { accessFacts, applyAccessChange, fileAccessStore } from './forge/github-access.ts';
import {
  branchRulesFor,
  FileStatusTokenStore,
  FileTokenStore,
  forgeForUrl,
  forgePrCreator,
  gitAuthFor,
  gitConnections,
} from './forge/index.ts';
import { listMergedPrs, listOpenPrs } from './forge/list-prs.ts';
import { ensurePrivateGh, privateGhPaths } from './forge/private-gh.ts';
import { bindRepoLimit, boundCommitAs } from './forge/repo-limit.ts';
import { runSshAction, SshSettingsStore } from './forge/ssh.ts';
import type { ForgeEnv } from './forge/types.ts';
import { BranchLedger } from './git/branch-ledger.ts';
import { BranchMoves, recordBranchMove, setBranchMoves } from './git/branch-moves.ts';
import { readCiSources } from './git/ci-sources.ts';
import { type CompletionInput, executeCompletion, landChain } from './git/completion.ts';
import { ConflictRecords, setConflictRecords } from './git/conflict-record.ts';
import { makeInitialCommit, repoStartState } from './git/empty-repo.ts';
import type { PrCreator } from './git/gh.ts';
import {
  branchMoveLine,
  git,
  originAuth,
  originTip,
  setBranchMoveLog,
  setBranchMoveRecorder,
  setEmptyRefLog,
} from './git/git.ts';
import {
  AppIdentityError,
  type AppTokenProbe,
  appIdentityWire,
  boundPostAsFor,
  NO_IDENTITY_WIRE,
  resolveCommitIdentity,
  setGitHubIdentity,
} from './git/identity.ts';
import { setLocalOriginsRoot } from './git/local-origin.ts';
import { MERGE_REPO_DIR, setMergeRepoRoot, setMergeRepoSsh } from './git/merge-repo.ts';
import { checkBranchMerged } from './git/merged.ts';
import {
  recoverActiveClones,
  rekeyWorktreeRecords,
  seedOnce,
  setTipStore,
  TipStore,
  tipStore,
} from './git/pushable-tips.ts';
import { rebuildWithout } from './git/rebuild.ts';
import { RefJournal, setRefJournal } from './git/ref-journal.ts';
import { runReleaseDocsPrep } from './git/release-docs-prep.ts';
import { sandboxedDocsPrepExec } from './git/release-docs-prep-exec.ts';
import { readReleaseFacts } from './git/release-facts.ts';
import { openReleasePr } from './git/release-pr.ts';
import { publishRelease } from './git/release-publish.ts';
import { deleteKeptReleaseRef, shipReleaseCommit } from './git/release-ship.ts';
import { brokenRepos, type ScannedRepo, scanAllRepos, withRemote } from './git/repo-scan.ts';
import { restackCard } from './git/restack.ts';
import { sweepThenScan } from './git/sandbox-leftovers.ts';
import { httpsRetryFor } from './git/submodule-https-retry.ts';
import { bumpSubmodule } from './git/submodule-pin.ts';
import { sweepWorktrees } from './git/sweep.ts';
import { SyncService, toRepoSyncStatus } from './git/sync-service.ts';
import { removeWorktree } from './git/worktrees.ts';
import { GraphService } from './graph/service.ts';
import {
  DEFAULT_DISK_STOP_BYTES,
  DEFAULT_DISK_WARN_BYTES,
  DISK_READ_INTERVAL_MS,
  measureDiskUsage,
  validateDiskLimits,
} from './health/disk.ts';
import { DiskGuard, type ResolvedDiskLimits } from './health/disk-guard.ts';
import { serverFetch } from './health/instance-ca.ts';
import { ReadinessLog } from './health/readiness.ts';
import { runRoleSmoke } from './health/role-smoke.ts';
import { sanitizeError } from './health/runner-error.ts';
import {
  detectOwnSignIns,
  FOUND_HINT_FILE,
  type FoundSignIns,
  readFoundHint,
} from './integrations/ai-found.ts';
import { ClaudeCredentialStore, claudeFile, resolveClaudeCredential } from './integrations/claude-store.ts';
import { type AdapterEnv, type IntegrationAdapter, IntegrationService } from './integrations/index.ts';
import { IntegrationPoller } from './integrations/poll.ts';
import type { LoginSpawner } from './integrations/pty.ts';
import { type InstallResult, installRuntime } from './integrations/runtime-install.ts';
import { ReplayCache } from './integrations/seen.ts';
import { IpcServer } from './ipc/server.ts';
import { type Logger, nullLogger } from './log.ts';
import { BenchmarkService } from './maintenance/benchmark.ts';
import type { MaintenanceDeps } from './maintenance/deps.ts';
import { MaintenanceService, type OutsideRunWrites } from './maintenance/handler.ts';
import { logMaintenance, type MaintenanceLogEvent } from './maintenance/log.ts';
import { maintenanceNoteSection } from './maintenance/words.ts';
import {
  discoverPluginMcpServers,
  mcpAuthStates,
  mcpSignInNote,
  type PluginMcpServer,
  reportOf,
} from './mcp/plugins.ts';
import { MergeCheckClient } from './merge-check/client.ts';
import { cloneTreeOf, MergeCheckCommands } from './merge-check/command.ts';
import { mergeCheckSocket } from './merge-check/service.ts';
import { changeOrgFolder, orgFolderCandidates, orgFolderStates } from './org-folder.ts';
import { JourneyWebhookCaller } from './outbound-delivery/journey-webhook.ts';
import { OutboundDelivery } from './outbound-delivery/send.ts';
import { type RunnerPaths, resolveDataDir, runnerPaths } from './paths.ts';
import { PlanRuns } from './plan/plan.ts';
import { Approvals, requestKeyOf } from './policy/approvals.ts';
import { ApprovedRequests } from './policy/approved-requests.ts';
import { defaultAuthority, FileAuthority, type LocalAuthority } from './policy/authority.ts';
import { ApprovedBundles, describeBundle } from './policy/deploy-detail.ts';
import { DeployTargetsSeen } from './policy/deploy-targets-seen.ts';
import {
  boxBrokenText,
  devopsOuterProblem,
  devopsRouteProblem,
  devopsShiftInput,
  isRequestShift,
  routeDevopsShift,
} from './policy/devops-route.ts';
import {
  daemonSocket,
  dockerUnavailableFor,
  missingDockerSocket,
  pingDockerDaemon,
} from './policy/docker-env.ts';
import { envPlanHold } from './policy/env-plan.ts';
import {
  beyondCeiling,
  beyondCeilingItems,
  type GateDecision,
  gateCommand,
  gateDevopsShift,
  heldEnvEnsure,
  localEnvEnsure,
  narrowAccess,
  outsidePaths,
  plainText,
  rememberVaultRemotes,
  setupPending,
} from './policy/gate.ts';
import { type HeldRecord, HeldStore } from './policy/held.ts';
import { sealMarkerFor } from './policy/integrity.ts';
import {
  cliHint,
  currentCliContext,
  detectShortCli,
  localCommand,
  runnerCli,
} from './policy/local-command.ts';
import { type MaintenanceKind, maintenanceRefusal } from './policy/maintenance.ts';
import {
  MAINTENANCE_LOG_CURSOR,
  pendingMaintenanceLog,
  recordMaintenanceAction,
  serverTakesMaintenance,
  withMaintenanceState,
} from './policy/maintenance-log.ts';
import { PasskeyStore } from './policy/passkey-store.ts';
import { readSetupOffers, recordSetupOffer, writeOffers } from './policy/setup-offers.ts';
import type { StartupDecision } from './policy/startup.ts';
import { NarrowingStore, PolicyStore, policyDir } from './policy/store.ts';
import { depsAllowedFor, profileOf, toolDownloadsAllowed } from './policy/trust-profile.ts';
import { forbiddenReadPath } from './read-repos.ts';
import { RelayDispatcher } from './relay/dispatch.ts';
import { FileRelaySink, genericHandler } from './relay/generic.ts';
import { githubWebhookHandler, readGithubWebhookSecret } from './relay/github.ts';
import { noopIntake, whatsAppHandler } from './relay/whatsapp/handler.ts';
import { WhatsAppSecretStore } from './relay/whatsapp/store.ts';
import { RepoAccessUpdater } from './repo/access.ts';
import { RepoCloner } from './repo/clone.ts';
import { RepoCreator } from './repo/create.ts';
import { RepoInspector } from './repo/inspect.ts';
import { LocalRepoCreator } from './repo/local.ts';
import { RepoMover } from './repo/move.ts';
import { RemoteAccess } from './repo/remote-access.ts';
import { RestartAfterReply } from './restart-after-reply.ts';
import { sweepCheckoutRoots } from './review/benchmark-checkouts.ts';
import { liveBenchmarkLeases, sweepBenchmarkLeases, sweepDeadLeaseAgents } from './review/benchmark-lease.ts';
import { PrReviewCommands, sweepPrReviewAgents } from './review/pr-review-commands.ts';
import { sweepReviewRuns } from './review/reviewer-sandbox.ts';
import { FileReviewerTokenStore, reviewerTokenFact } from './review/reviewer-tokens.ts';
import { CopyDialer } from './runs/copy-dial.ts';
import { localRunDockerOff } from './runs/docker-local.ts';
import { RunManager } from './runs/manager.ts';
import { ServiceLauncher } from './runs/sandbox.ts';
import { type WriteCheckQueue, writeCheckQueue } from './sandbox/box-write-check.ts';
import {
  agentTmpDir,
  agentTmpHeld,
  removeOrphanAgentTmps,
  removeStaleCheckTmps,
  sandboxFor,
  sharedCacheDir,
  sharedCacheRoot,
  sweepAgentTmps,
  wipeAgent,
} from './sandbox/sandbox.ts';
import { sweepAgentScratch } from './sandbox/scratch.ts';
import { scratchGitStepKey } from './sandbox/scratch-git.ts';
import { allowedServices, decidePostMergeServices } from './sandbox/test-services.ts';
import { WriteLimitReport } from './sandbox/write-limit-report.ts';
import { DeploySecrets } from './secrets/deploy.ts';
import { RunnerKeys } from './secrets/keys.ts';
import { redactSecrets } from './secrets/redact.ts';
import { TargetSecrets } from './secrets/targets.ts';
import { isLiveSessionEnv, sweepSessionEnvFiles } from './session/shift-credential.ts';
import { currentUser, instanceOfUser } from './setup/admin-command.ts';
import { firstChoiceOpen } from './setup/first-choice.ts';
import { readInvolvementChoice, recordInvolvementResult } from './setup/involvement-choice.ts';
import { readAllOffers } from './setup/offers.ts';
import {
  applySafetyChange,
  SafetyChangeRefused,
  SafetyChangeStale,
  type SafetyInputs,
  safetyHash,
} from './setup/safety-apply.ts';
import { safetyState } from './setup/safety-rows.ts';
import { pairingDirsOf } from './setup/setup.ts';
import { killOrphanSessions } from './shifts/orphans.ts';
import { clearServerLimit, loadServerLimit, saveServerLimit } from './shifts/server-limit.ts';
import {
  devopsRequestDir,
  type ShiftCap,
  ShiftSupervisor,
  type SupervisorDeps,
} from './shifts/supervisor.ts';
import { selfCommand, writeShims } from './shims.ts';
import { insideRoot, type PrepareExec, prepareRelease, RELEASE_PREP_DIR } from './signing/release-prepare.ts';
import {
  ArtefactIndex,
  type MinisignRunner,
  signArtefact,
  verifyArtefactSignature,
} from './signing/release-sign.ts';
import { chromiumPdfRenderer, type PdfRenderer, pdfRepairable } from './storage/pdf.ts';
import { StorageService } from './storage/service.ts';
import { InstalledStore } from './toolbox/installed.ts';
import { type ComputerLevel, ToolManager } from './toolbox/manager.ts';
import { identifyStarters, viewOf } from './toolchain/detect.ts';
import { selectDotnet } from './toolchain/dotnet.ts';
import {
  CHANGED_SINCE_APPROVAL,
  type EnsureDeps,
  type EnvPlan,
  ensureEnvironment,
  planEnvironment,
} from './toolchain/ensure.ts';
import {
  ensureBusy,
  outsideState,
  runningBefore,
  setRunning,
  withEnsureLock,
} from './toolchain/ensure-lock.ts';
import { type Executor, realExecutor } from './toolchain/exec.ts';
import type { WrapperHome } from './toolchain/gradle-wrapper.ts';
import { inspectRepository } from './toolchain/inspect.ts';
import { toolchainPathDirs, toolchainPathValue } from './toolchain/path-env.ts';
import { type FetchBody, fetchPinned, sweepQuarantine } from './toolchain/pinned-fetch.ts';
import { loadPinnedKeys, type PinnedLoad, refuseTrustWrites } from './toolchain/pinned-keys.ts';
import {
  chromiumMarkersIncomplete,
  PLAYWRIGHT_TOOL_ID,
  playwrightBrowsersPath,
  runnerChromiumStatus,
} from './toolchain/playwright.ts';
import { repairVulnerablePnpm } from './toolchain/pnpm.ts';
import { prepareWorktree, prepNote } from './toolchain/prepare-worktree.ts';
import { ToolchainRegistry, toolchainHash } from './toolchain/registry.ts';
import { catalogueToolId, TOOLS } from './toolchain/stacks.ts';
import { createStarter } from './toolchain/starter-run.ts';
import type { Platform } from './toolchain/types.ts';
import {
  accountHome,
  createUserInstaller,
  installerExecutor,
  toolchainsRoot,
  type UserInstaller,
} from './toolchain/user-install.ts';
import { VaultManager } from './vaults/manager.ts';
import { RUNNER_VERSION } from './version.ts';
import { audit } from './window/audit.ts';
import { LocalPasskeyStore } from './window/local-passkeys.ts';
import { DeviceStore, DevicesFileSchema } from './window/pairing.ts';

export interface RunnerOptions {
  /** Test hook: the queue of the box write checks (default: the runner's one queue). */
  writeCheckQueue?: WriteCheckQueue;
  /** Test hook: the bubblewrap version when the DevOps box starts here, else null (default: probes bubblewrap and the box). */
  devopsBoxReady?: () => string | null;
  /** Test hook: the DevOps box write check (default: a real shell in the box). */
  devopsWriteProbe?: typeof probeDevopsBoxWrites;
  /** Test hook: the Guildwise tool folder (default: `<account home>/.local/share/guildwise/toolchains`). */
  toolchainsRoot?: string;
  /** Test hook: how often an open trust step's folder is checked again (default 60 s). */
  treeRecheckMs?: number;
  /**
   * Test hook: the Homebrew bin folders DevOps installs look for the package manager in last (default `BREW_BIN_DIRS`);
   * a test passes `[]` so a package manager the host has in /usr/local/bin is not found.
   */
  packageManagerBrewDirs?: readonly string[];
  /** easy-runner-setup: the approvals page of this process (its port, or why it did not start). */
  windowState?: () => { port?: number; error?: string } | undefined;
  config: RunnerConfig;
  dataDir: string;
  log?: Logger;
  backoff?: BackoffOptions;
  random?: () => number;
  /** Connection timeouts for tests (the client's defaults otherwise). */
  connection?: { handshakeTimeoutMs?: number; stallMs?: number };
  maxShiftMsOverride?: number;
  reportWaitMs?: number;
  exitGraceMs?: number;
  /** Re-scan repos and re-probe runtimes this often (ms). Defaults: 10 min. */
  rescanMs?: number;
  /** The interval of the working-branch check (default 10 min). */
  syncIntervalMs?: number;
  /** Test seam: idle watchdog limits and clock. */
  idle?: SupervisorDeps['idle'];
  /** How often an expired Claude login is probed (default 3 minutes). */
  authProbeMs?: number;
  /** Minimum time between two usage-limit probes (default 3 minutes). */
  usageProbeMs?: number;
  /** Test seam: the sign-in state per MCP server key (default: read from the Claude credentials file). */
  mcpAuth?: () => (server: PluginMcpServer) => McpAuthState;
  /** The once-a-minute tick (MCP sign-in state, login probe); tests shorten it. */
  minuteMs?: number;
  adapters?: Map<string, RuntimeAdapter>;
  /** Test hook: milliseconds per vault sync interval second (default 1000). */
  vaultSecondMs?: number;
  /** Opens pull requests for the `pr` completion action; default shells out to `gh` (tests inject a fake). */
  prCreator?: PrCreator;
  /** Branch rules of the working branch (default: the repository's forge adapter; tests inject a fake). */
  branchRules?: CompletionInput['rules'];
  /** Ticket systems for `aom source read` (default: `gh` for GitHub, the agent's skill for Jira). Tests inject fakes. */
  external?: ExternalAdapters;
  /** Test hook: replaces the tester environment check (docker, deployed app). */
  envChecker?: import('./testing/environment.ts').EnvChecker;
  /** Test hook: how a deployed target is probed before a tester shift (default: an HTTP request to its URL). */
  probeTarget?: (url: string) => Promise<string | null>;
  /** Test hook: how a new card worktree is prepared (default: `prepareWorktree`, submodules and dependencies). */
  prepareWorktree?: SupervisorDeps['prepareWorktree'];
  /** Test hook: how the worktree is built for E2E before a Test shift. */
  ensureWorktreeBuild?: SupervisorDeps['ensureWorktreeBuild'];
  /** Test hook: the time budget of a handoff's checks (default `CHECKS_BUDGET_MS`). */
  checksBudgetMs?: number;
  /** Test hook: how long the shift end waits for a conflict report still in its checks (default 13 min). */
  conflictSubmitWaitMs?: number;
  /** Test hook: how long one `aom handoff` call waits for the checks (default `HANDOFF_CALL_WAIT_MS`). */
  handoffCallWaitMs?: number;
  /** Test hook: how a card worktree's submodules are filled (default: `initWorktreeSubmodules`). */
  initWorktreeSubmodules?: SupervisorDeps['initWorktreeSubmodules'];
  /** Sweep stale worktrees this long after the first connection of the process (default 15 s); a negative value turns it off. */
  startupSweepMs?: number;
  /** Test hook: milliseconds between the periodic scratch and worktree sweeps (default: `scratch.sweepIntervalHours`). */
  scratchSweepMs?: number;
  /** Test hook: milliseconds between the sweeps of the DevOps request folders (default 1 hour). */
  devopsSweepMs?: number;
  /** Test hook: the clock of the DevOps request folder sweep. */
  devopsSweepNow?: () => number;
  /** How long a sweep waits for the server's answer about live worktrees (default 15 s). */
  sweepAnswerMs?: number;
  /**
   * Several pairings in one process share one concurrency budget: this returns how many shifts THIS runner may still
   * hold given what the others run (machine total minus the others' running shifts). Unset: no shared budget.
   */
  sharedCap?: () => number;
  /** Test seam: the fetch the runner uses for its own HTTP calls to the server (attachment bytes). */
  serverFetch?: typeof fetch;
  /**
   * The instance CA (PEM) a hand-run `start`/`up` found itself (never set in the service, which has NODE_EXTRA_CA_CERTS):
   * trusted next to the system roots on this runner's own connections to the Guildwise server only.
   */
  serverCa?: string;
  /** Test hook: runs the commands of toolchain installs and rights checks (default: real processes). */
  executor?: Executor;
  /**
   * Report the git-host connections (`git.report`). Default on, off with the mock runtime and under tests so nothing
   * reaches a real forge from them.
   */
  gitReport?: boolean;
  /** Test seam: replaces the preflight checks (`evaluate`, `evaluatePart`) of the report to the server. */
  preflight?: Partial<Pick<PreflightReporterDeps, 'evaluate' | 'evaluatePart'>>;
  /**
   * Report the MCP servers of the installed, enabled Claude Code plugins (`mcp.servers`). Default on, off with the mock
   * runtime and under tests so the report never reads the machine's real Claude Code home.
   */
  mcpReport?: boolean;
  /** Test hook: the plugin MCP servers of this machine (default: read from the Claude Code home). */
  mcpDiscover?: () => PluginMcpServer[];
  /**
   * Report the integrations (`integrations.report`). Default on, off with the mock runtime and under tests so nothing
   * reaches a real provider from them. Commands (`integration.*`) work either way.
   */
  integrationsReport?: boolean;
  /** Test hooks: the integration adapters and the sign-in process spawner. */
  integrationAdapters?: Map<IntegrationKindId, IntegrationAdapter>;
  integrationSpawn?: LoginSpawner;
  /** This pairing may change machine-wide logins from the web (default: yes; the host decides with several pairings). */
  isPrimaryPairing?: () => boolean;
  /** Test hook: platform for the toolchain table (default: this machine). */
  platform?: Platform;
  /** The process-wide self-update status, sent to the server after each welcome (see `update/updater.ts`). */
  updateStatus?: () => {
    state: RunnerUpdateState;
    latestVersion: string | null;
    lastCheckedAt: string | null;
    detail: string | null;
  } | null;
  /** Called once per welcome: a freshly updated version uses it to prove it can connect. */
  onConnected?: () => void;
  /** Safe mode: the server pinned this workstation to a runner version (null: follow the latest release again). */
  onRunnerPin?: (version: string | null) => void;
  /** "Check for updates" from the web: the self-updater checks now (one updater per process, whichever pairing asked). */
  onUpdateCheck?: () => Promise<RunnerUpdateCheckResult>;
  /**
   * The local authority (R18-S): policy.json and the local actions. Default: the files under `policyDir` (or
   * `~/.config/aom-runner`). Tests inject their own.
   */
  authority?: LocalAuthority;
  /** Where held items, passkey offers and the server narrowing live (default: `policyDir()`). */
  policyDir?: string;
  /** The signed-release proof this process sends at every hello (R18-U, R27); null or absent: none (unsigned build). */
  releaseProof?: () => SignedReleaseProof | null;
  /** The build (sha256 of its tgz and manifest stamp) this process runs, sent in `hello`; null or absent: unknown. */
  installedBuild?: () => { sha256: string; stamp: number | null } | null;
  /**
   * The start-up check refused (R21): connect only to report it in `hello`, run nothing, and end with exit 78. The host
   * sets it before starting the runner.
   */
  startupRefused?: string;
  /** The start-up check again, after a welcome that says signed runners are required (R21). */
  startupCheck?: (serverRequiresSigned: boolean) => Promise<StartupDecision>;
  /** Test seam: how `release.prepare` runs the package step (default: bash). */
  prepareExec?: PrepareExec;
  /** Test seam: how `release.sign` runs minisign (default: the binary). */
  minisign?: MinisignRunner;
  /** Test hook: how often decisions of held items are looked for (default 2 s). */
  approvalsPollMs?: number;
  /** Test hook: how often held DevOps requests are looked at for a re-check (default 60 s). */
  recheckScanMs?: number;
  /** Test seam: timings of the run supervision (see `runs/manager.ts`). */
  runTiming?: Partial<import('./runs/manager.ts').RunTiming>;
  /** Tests shorten the health polling of a deploy. */
  deployTiming?: NonNullable<import('./delivery/exec.ts').DeployExecDeps['timing']>;
  /**
   * Run the role smoke test after the first welcome of this process (a runner start, and so after every update) and send
   * `role.smoke`. Default on, off with the mock runtime and under tests.
   */
  roleSmoke?: boolean;
  /** Install the verified shared browser in the background at start when it is missing. Default on, off under tests. */
  pdfRepair?: boolean;
  /** Replace a vulnerable pnpm in the tool folder at start and hourly while it stays. Default on, off under tests. */
  pnpmRepair?: boolean;
  /** Test seam: the PDF renderer (default: chromiumPdfRenderer on the shared verified browser). */
  pdfRenderer?: PdfRenderer;
  /** Test seam: replaces the start-up repair's ensure call (default: env.ensure of the Playwright Chromium tool). */
  pdfBrowserEnsure?: () => Promise<{ status: string; detail?: string } | undefined>;
  /** Test seam: parts of the user-space installer (download, home, accountHome) for tests. */
  userInstallDeps?: Partial<import('./toolchain/user-install.ts').UserInstallDeps>;
  /** Test hook: the roles the smoke test goes through and the `aom` command it runs. */
  roleSmokeRoles?: NonNullable<import('./health/role-smoke.ts').RoleSmokeDeps['roles']>;
  roleSmokeAom?: string[];
  /**
   * Ends this process so a service manager (or the detached helper) starts it again: `aom runner restart` calls it after the
   * reply of the turn that asked was acknowledged (see `restart-after-reply.ts`). Absent: the request is accepted and ignored.
   */
  requestRestart?: () => void;
  /** Test seam: timings of the restart after a reply. */
  restartTiming?: Pick<
    import('./restart-after-reply.ts').RestartDeps,
    'pollMs' | 'maxWaitMs' | 'later' | 'now'
  >;
  /** Test seam: replaces or adds supervisor dependencies (disk check, grace, context reporting, ...). */
  supervisorOverrides?: Partial<SupervisorDeps>;
}

interface EnsureEnvOpts {
  toolsOnly?: boolean;
  onlyTools?: readonly string[];
  extraTools?: readonly string[];
  /** The version each extra tool must have (a starter's pins). */
  extraToolVersions?: Readonly<Record<string, string>>;
  /** Grouped approvals: only these exact actions run (an approved `env.ensure`). */
  approvedActions?: ReadonlySet<string>;
  /** With `approvedActions`: the checksum-verified downloads the profile or the tick allows run too. */
  toolDownloadsOk?: boolean;
  /** A12.4: in a `toolsOnly` run, the repositories whose dependency steps may still run. */
  depsAllowed?: (remoteUrlNormalized: string) => boolean;
}

/** A shift or chat start as the safety-box checks read it. */
type BoxMsg = { agent: { runtime: string; model?: string }; orgId?: string; account?: unknown };

/** GWP-443: the agent a box is judged for (its model picks the credential the box's model proxy carries). */
export function boxAgentOf(msg: BoxMsg): { model: string; orgId?: string; account?: string } | undefined {
  if (typeof msg.agent.model !== 'string') return undefined;
  return {
    model: msg.agent.model,
    ...(msg.orgId ? { orgId: msg.orgId } : {}),
    ...(typeof msg.account === 'string' ? { account: msg.account } : {}),
  };
}

/** The long-running runner process: connection, IPC server, supervisor and command handlers. */
export class Runner {
  readonly paths: RunnerPaths;
  /** A12.4: clones and environment checks since the connection, for `guildwise-runner ready`. */
  readonly readiness: ReadinessLog;
  readonly outbox: Outbox;
  readonly ipc = new IpcServer();
  readonly supervisor: ShiftSupervisor;
  readonly chat: ChatManager;
  readonly restartAfterReply: RestartAfterReply;
  readonly client: RunnerClient;
  readonly vaults: VaultManager;
  /** M8: posts approved drafts to Jira and the code host with this workstation's credentials. */
  readonly outbound: OutboundExecutor;
  private readonly poller: IntegrationPoller;
  private readonly outboundDelivery: OutboundDelivery;
  private readonly journeyWebhook: JourneyWebhookCaller;
  readonly repoCreator: RepoCreator;
  readonly localRepoCreator: LocalRepoCreator;
  readonly bootstrap: BootstrapExecutor;
  readonly repoMover: RepoMover;
  readonly repoCloner: RepoCloner;
  readonly repoInspector: RepoInspector;
  /** The project graph: indexes repositories into the project vault and answers `aom graph` (docs/design/project-graphs.md). */
  readonly graph: GraphService;
  private readonly repoAccess: RepoAccessUpdater;
  /** The key pair for secrets the manager sends (provider keys, target secrets): the workstation sealing key. */
  readonly keys: RunnerKeys;
  /** Comment-only tokens reviewers post with: sealed here, only present/missing is ever reported. */
  readonly reviewerTokens: FileReviewerTokenStore;
  /** `pr_review.run` / `pr_review.post`: the first reviewer of a PR-only repository. */
  private readonly prReviews: PrReviewCommands;
  /** `project.plan`: Ada drafts a project plan on this computer. */
  private readonly plans: PlanRuns;
  private readonly appDrafts: AppDraftRuns;
  private readonly packCredentials: PackCredentialStore;
  /** Test accounts for deploy targets (docs/design/run-and-integration-tests.md D11): ciphertext only on disk. */
  readonly targetSecrets: TargetSecrets;
  readonly deploySecrets: DeploySecrets;
  /** Provider keys of the direct-model runtime (sealed in the browser, ciphertext on disk, redacted everywhere). */
  readonly providers: ProviderStore;
  readonly delivery: DeliveryService;
  readonly deployExec: DeployExecutor;
  readonly ciExec: CiExecutor;
  /** The full unit suites after a merge (`postmerge.run`): one at a time, waits while busy, never holds a restart. */
  readonly postMerge: PostMergeRuns;
  /** An agent's named test files through the merge-check service (`testrun.request`). */
  readonly agentTestRuns: AgentTestRuns;
  /** The merge-check queue's jobs (`mergecheck.run`, `mergecheck.cancel`) in this workstation's merge-check service. */
  readonly mergeChecks: MergeCheckCommands;
  /** A regression's whole end-to-end suite in batches (`suite.run`): one at a time, outside the agent sandbox. */
  readonly suiteJobs: SuiteJobs;
  /** Dedicated deploy keys, guided connect and server preparation (design v2): keys live in `<data dir>/keys/deploy`. */
  readonly deployKeys: DeployKeys;
  readonly deployConnector: DeployConnector;
  readonly deployPreparer: DeployPreparer;
  readonly deployMover: DeployMover;
  /** The integrations of this workstation: status, connect from the web, interactive sign-ins (docs/design/integrations-page.md). */
  readonly integrations: IntegrationService;
  readonly storage: StorageService;
  private readonly pdf: PdfRenderer;
  /** The runner's browser tool (`aom browser`) for browser roles' card shifts. */
  private readonly browser: BrowserService;
  private pdfRepairRun?: { abort: AbortController; done: Promise<void> };
  readonly claudeStore: ClaudeCredentialStore;
  /** Tools agents may use: detected, configured and registered by the DevOps engineer (`aom toolchain`). */
  readonly toolchains: ToolchainRegistry;
  /** Run a branch (#58): detached run worktrees, setup steps and supervised services. */
  readonly runs: RunManager;
  /** Owner-only addresses: pipes from the server to the local port of a running copy. */
  private readonly copyDialer: CopyDialer;
  private readonly exec: Executor;
  /** Release prep's sandbox probe (bubblewrap is tried once per process). */
  private readonly docsPrepLauncher = new ServiceLauncher();
  /** Keeps each repository's local working branch in step with origin (fetch, fast-forward when safe, report). */
  readonly sync: SyncService;
  private housekeepingRun: Housekeeping | null = null;
  private readonly log: Logger;
  /** Inbound webhook relay: hands each relayed provider request to the handler of its kind. */
  private readonly relay: RelayDispatcher;
  /** WhatsApp secrets of the relay integrations this workstation serves (encrypted at rest). */
  private whatsapp!: WhatsAppSecretStore;
  private readonly adapters: Map<string, RuntimeAdapter>;
  private readonly external: ExternalAdapters;
  private repos: RepoReport[] = [];
  /** Clones where git fails, as last scanned: reported to the server beside (never inside) `repos`. */
  private brokenRepos: BrokenRepoReport[] = [];
  /** Every clone under the repoRoots (with or without a remote) minus the folders that are never offered. */
  private catalog: ScannedRepo[] = [];
  /** The runtimes last reported (hello or runtimes.report), to send a new report only on change. */
  private lastRuntimes: string | undefined;
  /** The sign-in facts of the last runtimes report (`signInKeyOf`): a change runs the AI sign-in check again. */
  private lastSignIn: string | undefined;
  /** Whether each runtime's write limit for path-limited edit was proven here: probed in the background, reported with the runtimes. */
  private readonly writeLimits = new WriteLimitReport();
  /** The plugin MCP servers last reported, to send a new report only on change. */
  private lastMcp: string | undefined;
  private lastToolchains: string | undefined;
  /**
   * The Claude accounts of this workstation: main (today's credential) and the additional ones. Each has its own login and
   * usage-limit state (persisted in `claude-accounts-state.json`) and its own recovery probes.
   */
  readonly claudeAccounts: ClaudeAccountRegistry;
  /** Every folder that was ever an account sign-in folder of this pairing (stays hidden after the account goes). */
  readonly signInMemory: SignInMemory;
  /** The named login accounts of Codex and of the Gemini CLI (S-A), with the same login and usage state per account. */
  readonly codexAccounts: LoginAccountRegistry;
  readonly geminiAccounts: LoginAccountRegistry;
  /** The main account's login: expired pauses it until a probe succeeds. */
  get claudeAuth() {
    return this.claudeAccounts.main.auth;
  }
  /** The main account's usage limit (backlog #73). */
  get claudeUsage() {
    return this.claudeAccounts.main.usage;
  }
  private readonly lastAuthProbe = new Map<string, number>();
  private readonly lastUsageProbe = new Map<string, number>();
  /** A usage check after a new main sign-in is running (a probe can take two minutes; the timer fires every minute). */
  private mainRecheck = false;

  /** Drops a queued, unacknowledged final run.status of this environment (superseded or revived). */
  private dropRunStatus(envId: string): void {
    this.outbox.discard((e) => e.type === 'run.status' && e.frame.envId === envId);
  }
  private limit: ShiftCap;
  /** The shift limit the owner chose on the Workstations page, saved so it holds after a restart (backlog #76). */
  private readonly serverLimitFile: string;
  private readonly rpcs = new Map<string, (r: IpcRpcResponse) => void>();
  private readonly sweepQueries = new Map<string, (live: string[]) => void>();
  private startupSweepDone = false;
  private sweeping: Promise<WorktreeSweepResult> | null = null;
  private devopsSweeping: Promise<DevopsSweepResult & { caches?: JobCacheResult }> | null = null;
  private timers: NodeJS.Timeout[] = [];
  /** Settings "Is everything working?": the doctor's records, a minute after welcome and every six hours. */
  private readonly preflight: PreflightReporter;
  /** The machine seam of the git-host adapters (GitHub via gh, GitLab/Azure/Bitbucket over REST). */
  readonly forgeEnv: ForgeEnv;
  private readonly agentGit: AgentGit;
  private lastGit: string | undefined;
  /** Commit status posts that are in flight, by status id. */
  private readonly statusPosts = new LiveOnce();
  private lastJira: string | undefined;
  /** The runner's own HTTP calls to the server (attachment bytes); the token is read fresh (it can rotate). */
  private readonly serverHttp: ServerHttp;
  private lastRecheck = 0;
  private fatalResolve?: (code: number) => void;
  /** The server said the workstation was unpaired: the runner stops cleanly. */
  unpaired = false;
  /** Resolves with an exit code when the server makes further retries pointless (4401/4403/4409). */
  readonly fatal = new Promise<number>((resolve) => {
    this.fatalResolve = resolve;
  });

  /** The connection state last written to the status file. */
  private connected = false;
  /** UAT 1.10.0 finding 3: DevOps requests that wait for a switch of this workstation, one per request (memory). */
  private blocked = new Map<string, import('./window/server.ts').BlockedDevops>();
  /**
   * Rework 2: DevOps requests refused on this workstation (request id -> when). A refusal that reached a shift the server
   * had already ended as `lost` (a reconnect race) changed nothing there, and the request came back as a new held item.
   * A new shift of such a request is now refused at once, as refused locally, for 24 hours.
   */
  private refusedRequests = new Map<string, number>();
  /** The attempt of a request that was refused (denied) here, so a retry (a higher attempt) is held again. */
  private refusedAttempts = new Map<string, number>();
  /**
   * GWP-32: DevOps requests cancelled in the web app (request id -> attempt, who). A start of that attempt that arrives
   * later (the server sends `shift.start` after it commits) is refused; a retry (a higher attempt) goes through.
   */
  private cancelledRequests = new Map<string, { attempt: number; by: string }>();
  /** GWP-32: the highest attempt of each DevOps request that reached this runner (a late cancel of an older one is ignored). */
  private startedAttempts = new Map<string, number>();
  /**
   * e2e-found-fixes B1 (b): every DevOps request id this runner saw in a shift start, on any route (memory, capped at
   * 5000). A request seen before never runs an exact job approved under another request outside the box.
   */
  private readonly seenDevopsRequests = new Set<string>();
  /** quiet-approvals phase B: the content pins of the box-writable tool folders. */
  private treePins!: TreePins;
  /** quiet-approvals R2: the exact DevOps jobs approved on this computer (sealed, `<dataDir>/approved-requests.json`). */
  private approvedRequests?: ApprovedRequests;
  /** quiet-approvals R2/C2: outside-box runs by shift id -> the R2 key of the approved job they run (memory). */
  private readonly outsideRuns = new Map<string, string>();
  /** quiet-approvals R1: shifts whose box session already told the server they started (memory). */
  private readonly leftBox = new Set<string>();
  /** The local install choice last sent to the server on this connection (undefined: not yet). */
  private sentInstall: boolean | undefined;
  /** A20: the last `devops.state` sent on this connection (serialised), the organisations this server named, the box probe. */
  private sentDevopsState: string | undefined;
  /** A6: the last `safety.state` sent on this connection (serialised). */
  private sentSafetyState: string | undefined;
  private readonly devopsOrgsSeen = new Set<string>();
  private devopsBoxProbe: { at: number; boxes: { runtime: string; missing: string | null }[] } | undefined;
  private devopsWasBlocked = new Set<string>();
  /** R18-S: policy.json and the local actions; held items and their approvals. */
  readonly authority: LocalAuthority;
  readonly approvals: Approvals;
  /** easy-runner-setup: the approvals page on this computer (its port, or why it did not start). */
  get windowState(): { port?: number; error?: string } | undefined {
    return this.opts.windowState?.();
  }
  /** Shifts running now, for the approvals page (ids and start times only). */
  runningShifts(): Array<{ shiftId: string; startedAt: string }> {
    return this.supervisor.activeShifts().map((s) => ({ shiftId: s.shiftId, startedAt: s.startedAt }));
  }
  private cliText?: string | null;
  private shortCliText?: string | null;

  /** The full CLI part of every copy-paste command (`sudo -u <user> -H <home>/.local/bin/guildwise-runner`, ...). */
  localCliText(): string | null {
    if (this.cliText === undefined) this.cliText = runnerCli(this.authority?.policy());
    return this.cliText;
  }

  /** The installer's short command for this runner (`guildwise-runner-uat`) when it is in place, else null. */
  localShortCli(): string | null {
    if (this.shortCliText === undefined) this.shortCliText = detectShortCli(currentCliContext());
    return this.shortCliText;
  }

  /** Read again at every hello: an installer update that adds the short command is seen on the next connect. */
  private refreshCli(): void {
    this.cliText = undefined;
    this.shortCliText = undefined;
  }

  /** The prefix of the commands sent with held items and steps: the short command only when the server accepts it. */
  private sentCli(): string | null {
    return (this.serverFeatures.has(SHORT_CLI_FEATURE) ? this.localShortCli() : null) ?? this.localCliText();
  }
  private readonly narrowing: NarrowingStore;
  /** The deploy targets seen at the gate (display only: names for the per-target commit binding). */
  private readonly deployTargetsSeen: DeployTargetsSeen;
  private readonly artefacts: ArtefactIndex;
  private readonly approvedBundles: ApprovedBundles;
  /** Deploy commands whose approval text is being read before they are held (a re-delivery is not held twice). */
  private readonly describing = new Set<string>();
  /** Grouped approvals: the approved action hashes of an `env.ensure` about to run, by commandId. */
  private readonly approvedEnv = new Map<string, ReadonlySet<string>>();
  /** R21: the reason this runner refuses to start (it then only reports it), or null. */
  private refusedReason: string | null = null;
  /** T2 (S4): when this process created the policy key (shown in status.json). */
  private policyKeyCreatedAt: string | null = null;
  /** The post-welcome start-up check is running: server messages wait in `checkQueue`. */
  private startupChecking = false;
  private readonly checkQueue: ServerToRunner[] = [];

  constructor(private readonly opts: RunnerOptions) {
    this.log = opts.log ?? nullLogger;
    this.paths = runnerPaths(opts.dataDir);
    const doctorProbes = () => realDoctorProbes({ root: this.paths.root, paths: this.paths, others: [] });
    this.preflight = new PreflightReporter({
      evaluate: async () => buildReport(await evaluateDoctor(doctorProbes())),
      evaluatePart: async (part) => {
        const record = buildReport([await evaluateDoctorPart(doctorProbes(), part)]).checks[0];
        if (!record) throw new Error(`no ${part} record`);
        return record;
      },
      ...opts.preflight,
      send: (report) => this.client.send('preflight.report', reportForServer(report, this.serverFeatures)),
      log: this.log,
    });
    this.readiness = new ReadinessLog(this.paths.readiness);
    // review 22-3: the runner's git and the grant check know the folders DevOps boxes were given for writing
    configureDevopsWritten({ dataRoot: this.paths.root, repoRoots: () => this.freshConfig().repoRoots });
    // T7: conflicts this runner sees itself (a later runner-run fast-forward needs one)
    setConflictRecords(ConflictRecords.forRoot(this.paths.root));
    // gate-fixes-2 P1: the tips this runner made or recorded (the only ones it pushes or merges)
    setTipStore(TipStore.forRoot(this.paths.root, (m) => this.log.warn(m)));
    // D1: the runner's private merge repositories (the only place it merges and pushes from)
    setMergeRepoRoot(join(this.paths.root, MERGE_REPO_DIR));
    // GWP-247: where the team may work on GitHub (kept on this computer) and the runner's own gh
    bindRepoLimit(
      fileAccessStore(this.paths.root),
      hostname(),
      privateGhPaths(this.paths.root),
      process.env.VITEST ? undefined : selfCommand('aom-runner'),
    );
    setGitHubIdentity(() => boundCommitAs());
    // the merge repository's ssh command (lazy: forgeEnv is assigned further down)
    setMergeRepoSsh(() => this.forgeEnv.ssh);
    // gate-fixes-4 R6: every runner move of a branch is an INFO line (the local path, never a remote URL)
    setBranchMoveLog((m) => this.log.info(branchMoveLine(m)));
    // GWP-480: every empty ref file removed before a fetch is a WARN line (repository, ref path, reason)
    setEmptyRefLog((line) => this.log.warn(line));
    // a read-only shift's guard accepts the runner's own recorded moves of its card branch (sign-off, conflict merge)
    setBranchMoves(BranchMoves.forRoot(this.paths.root));
    setBranchMoveRecorder(recordBranchMove);
    // GWP-358: the runner's own ref changes are journaled (git's reference-transaction hook, runner git only)
    setRefJournal(RefJournal.forRoot(this.paths.root));
    const pdir = opts.policyDir ?? policyDir();
    this.authority =
      opts.authority ??
      defaultAuthority(pdir, {
        sealMarker: sealMarkerFor(this.paths.root),
        onKeyCreated: (f) => {
          this.policyKeyCreatedAt = new Date().toISOString();
          this.log.warn(
            `created a new policy key ${f}: the local approval settings are sealed with it from now on`,
          );
        },
      });
    this.narrowing = new NarrowingStore(pdir);
    this.deployTargetsSeen = new DeployTargetsSeen(pdir);
    this.artefacts = new ArtefactIndex(pdir);
    this.approvedBundles = new ApprovedBundles(pdir);
    this.refusedReason = opts.startupRefused ?? null;
    const serverOrigin = (() => {
      try {
        return new URL(opts.config.serverUrl.replace(/^ws/, 'http')).origin;
      } catch {
        return opts.config.serverUrl;
      }
    })();
    this.approvals = new Approvals({
      policy: { get: () => this.authority.policy() },
      held: new HeldStore(pdir),
      passkeys: new PasskeyStore(pdir),
      pairing: this.paths.root,
      serverOrigin,
      send: (type, payload) => {
        if (this.client.isReady) this.client.send(type, payload);
      },
      execute: (r) => this.runApproved(r),
      refuse: (r, reason, opts) => this.refuseHeld(r, reason, opts),
      ceilingCovers: (path, p) => this.ceilingFolderOk(path, p.ceiling.mountRoots),
      log: this.log,
      ...(opts.approvalsPollMs ? { pollMs: opts.approvalsPollMs } : {}),
      onTick: () => {
        this.reportInstallChoice();
        this.reportDevopsState();
        this.reportSafetyState();
        this.reportMaintenanceLog();
        // D5: a switch-off stops a running benchmark at once, with or without a server
        this.maintenanceSvc?.enforceGrant();
        this.maybeRecheckHeld();
      },
      defer: (r) => this.deferForRecheck(r),
      // easy-runner-setup: every held item and local step carries the exact copy-paste command
      cli: () => this.sentCli(),
      windowPort: () => (this.windowState?.error ? undefined : this.windowState?.port),
      // passkey approvals are bound to this pairing's workstation, and written to the local audit log
      workstationId: opts.config.workstationId,
      audit: (e) => audit(pdir, this.log, { ...e, device: e.device ?? 'passkey' }),
    });
    // the app repositories of this root survive a restart: a registry entry only ever refuses a push
    appRepos.persist(this.paths.root);
    this.relay = new RelayDispatcher({
      integrations: () => [
        ...opts.config.relay.integrations.filter((i) => i.kind !== 'whatsapp_cloud'),
        ...(this.whatsapp?.ids() ?? []).map((id) => ({ id, kind: 'whatsapp_cloud' as const })),
      ],
      log: this.log,
    });
    const sinkDir = opts.config.relay.sinkDir ?? join(this.paths.relay, 'inbox');
    const relaySink = new FileRelaySink(sinkDir);
    this.relay.register('generic', genericHandler(relaySink));
    const githubSecrets = join(this.paths.secrets, 'relay-github.json');
    this.relay.register(
      'github_webhook',
      githubWebhookHandler({
        secretFor: (id) => readGithubWebhookSecret(githubSecrets, id),
        send: (hint) => {
          // an older server does not take the hint: its 5-minute poll still picks the pull request up
          if (this.serverFeatures.has(RELAY_FORGE_HINT_FEATURE)) this.client.send('relay.forge_hint', hint);
        },
      }),
    );
    this.outbox = new Outbox(this.paths.outbox);
    this.serverHttp = new ServerHttp({
      base: () => opts.config.serverUrl,
      token: () => this.freshConfig().runnerToken,
      ...(opts.serverFetch
        ? { fetch: opts.serverFetch }
        : opts.serverCa
          ? { fetch: this.caServerFetch(opts.serverCa) }
          : {}),
    });
    this.exec = opts.executor ?? realExecutor;
    this.keys = new RunnerKeys(join(this.paths.secrets, 'runner-key.pem'));
    this.reviewerTokens = new FileReviewerTokenStore(
      join(this.paths.secrets, 'reviewer-tokens.json'),
      (n) => this.keys.deriveFileKey(n),
      { warn: (m) => this.log.warn(m) },
    );
    this.forgeEnv = {
      exec: this.exec,
      fetch: globalThis.fetch,
      statusTokens: new FileStatusTokenStore(
        join(this.paths.secrets, 'status-tokens.json'),
        (n) => this.keys.deriveFileKey(n),
        { warn: (m) => this.log.warn(m) },
      ),
      tokens: new FileTokenStore(
        join(this.paths.secrets, 'git-tokens.json'),
        (n) => this.keys.deriveFileKey(n),
        {
          warn: (m) => this.log.warn(m),
        },
      ),
      ssh: {
        settings: new SshSettingsStore(join(this.paths.secrets, 'git-ssh.json')),
        knownHosts: join(this.paths.secrets, 'known_hosts'),
      },
      ...(process.env.AOM_GH_BIN ? { ghBin: process.env.AOM_GH_BIN } : {}),
    };
    this.agentGit = new AgentGit({ env: this.forgeEnv, secretsDir: this.paths.secrets });
    this.whatsapp = new WhatsAppSecretStore({
      file: join(this.paths.secrets, 'relay-whatsapp.json'),
      keys: this.keys,
    });
    this.relay.register(
      'whatsapp_cloud',
      whatsAppHandler({ store: this.whatsapp, sink: relaySink, sinkDir, intake: noopIntake }),
    );
    if (opts.config.relay.integrations.some((i) => i.kind === 'whatsapp_cloud'))
      this.log.warn(
        `relay: a whatsapp_cloud entry in the config is ignored; use \`${cliHint('whatsapp-connect <integration-id>')}\``,
      );
    this.targetSecrets = new TargetSecrets({
      file: join(this.paths.secrets, 'targets.json'),
      keys: this.keys,
    });
    this.deploySecrets = new DeploySecrets({ secretsDir: this.paths.secrets, keys: this.keys });
    this.providers = new ProviderStore({ file: join(this.paths.secrets, 'providers.json'), keys: this.keys });
    // A Vertex service-account key file left by a session that ended abnormally (no claude process outlives the runner).
    sweepVertexKeys(this.paths.secrets);
    this.serverLimitFile = join(this.paths.root, 'server-limits.json');
    // Until the server says otherwise (the local fallback): the owner's saved choice, else this runner's configured value.
    this.limit = {
      max: loadServerLimit(this.serverLimitFile)?.maxConcurrentShifts ?? opts.config.maxConcurrentShifts,
      source: 'local_fallback',
    };
    this.sync = new SyncService({
      file: join(this.paths.root, 'sync-targets.json'),
      findRepo: (n) => this.findRepo(n),
      busyWorktrees: () => this.supervisor.worktreePaths(),
      auth: (url, forge) => gitAuthFor(this.forgeEnv, url, forge),
      send: (r) => void this.client.send('repo.sync_status', { status: toRepoSyncStatus(r) }),
      log: this.log,
    });
    this.claudeStore = new ClaudeCredentialStore(claudeFile(this.paths.secrets));
    const mainCredential = () => {
      // secrets/claude.json over config.json, read at every session start: a new token needs no restart
      const c = resolveClaudeCredential(this.claudeStore, this.freshConfig().runtimes['claude-code']);
      return {
        authMode: c.authMode,
        ...(c.oauthToken ? { oauthToken: c.oauthToken } : {}),
        ...(c.apiKey ? { apiKey: c.apiKey } : {}),
      };
    };
    // a "Make main" swap that stopped half-way is finished before the accounts are read
    recoverClaudeMainSwap(this.paths.root);
    // every folder that was ever an account folder stays hidden after the account goes (built before the registries: they record)
    this.signInMemory = new SignInMemory({
      file: signInMemoryFile(this.paths.secrets),
      home: homedir(),
      openRoots: () => {
        const c = this.freshConfig();
        return [this.paths.root, ...c.repoRoots, ...Object.values(c.orgSourceFolders)];
      },
      log: (l) => this.log.warn(l),
    });
    // read the saved list (fail safe) with the back-fill from the runner's own records, before anything records
    this.signInMemory.load(signInBackfill(this.paths, homedir()));
    const seen =
      (tool: SignInTool) =>
      (folders: string[]): void =>
        this.signInMemory.record(folders.map((path) => ({ path, tool })));
    this.claudeAccounts = new ClaudeAccountRegistry({
      seen: seen('claude'),
      home: homedir(),
      root: this.paths.root,
      secretsDir: this.paths.secrets,
      stateFile: join(this.paths.root, 'claude-accounts-state.json'),
      accounts: () => this.freshConfig().runtimes['claude-code'].accounts,
      mainCredential,
    });
    // The named login accounts of Codex and the Gemini CLI (S-A): the owner's own login is main, the others are folders of their own.
    this.codexAccounts = new LoginAccountRegistry({
      def: CODEX_DEF,
      home: homedir(),
      stateFile: join(this.paths.root, 'codex-accounts-state.json'),
      seen: seen('codex'),
      accounts: () => this.freshConfig().runtimes.codex?.accounts ?? [],
      mainFolder: () => codexMainFolder(this.freshConfig().runtimes.codex, homedir()),
    });
    this.geminiAccounts = new LoginAccountRegistry({
      def: GEMINI_DEF,
      home: homedir(),
      stateFile: join(this.paths.root, 'gemini-accounts-state.json'),
      seen: seen('gemini'),
      accounts: () => this.freshConfig().runtimes.gemini?.accounts ?? [],
      mainFolder: () => geminiMainFolder(this.freshConfig().runtimes.gemini, homedir()),
    });
    // the main sign-in gone at a check (a terminal sign-out, a deleted file): the agents' copies of it go at once
    this.codexAccounts.onChange((a) => {
      if (a.main && a.auth.state === 'none') void this.dropCopies('codex');
    });
    this.geminiAccounts.onChange((a) => {
      if (a.main && a.auth.state === 'none') void this.dropCopies('gemini');
    });
    // every owner-chosen account folder joins the one secret list (deny lists, Mac profiles, DevOps guard), and so does every
    // folder that was one before (this pairing's sign-in memory, with the back-fill from the runner's own records)
    const liveFolders = (): RememberedFolder[] => [
      ...this.claudeAccounts
        .list()
        .flatMap((a) => (a.configDir ? [{ path: a.configDir, tool: 'claude' as const }] : [])),
      ...this.codexAccounts.list().map((a) => ({ path: a.folder, tool: 'codex' as const })),
      ...this.geminiAccounts.list().map((a) => ({ path: a.folder, tool: 'gemini' as const })),
    ];
    try {
      this.signInMemory.record([...liveFolders(), ...configSignInFolders(this.freshConfig(), homedir())]);
    } catch {
      // the live accounts still come from the provider below
    }
    setOwnerSignInDirs(
      () => {
        const live = liveFolders();
        this.signInMemory.record(live);
        return live.map((f) => f.path);
      },
      this.signInMemory,
      this.paths.root,
    );
    this.adapters =
      opts.adapters ??
      buildAdapters(
        opts.config,
        this.paths,
        this.claudeAuth,
        mainCredential,
        this.claudeUsage,
        this.claudeAccounts,
        {
          store: this.providers,
          onModelsChanged: () => void this.reportRuntimes(),
          options: { chatRetentionDays: opts.config.directChatRetentionDays },
        },
        { codex: this.codexAccounts, gemini: this.geminiAccounts },
      );
    for (const line of browserMcpIgnored(opts.config.browserMcp, this.adapters)) this.log.warn(line);
    this.plans = new PlanRuns({ adapters: this.adapters, paths: this.paths, log: (l) => this.log.info(l) });
    this.appDrafts = new AppDraftRuns({
      adapters: this.adapters,
      paths: this.paths,
      log: (l) => this.log.info(l),
    });
    this.prReviews = new PrReviewCommands({
      paths: this.paths,
      adapters: this.adapters,
      tokens: this.reviewerTokens,
      forgeEnv: this.forgeEnv,
      findRepo: async (n) => {
        const r = await this.findRepo(n);
        return r ? { localPath: r.localPath, remoteUrl: r.remoteUrl } : undefined;
      },
      gitAuth: (url, forge) => gitAuthFor(this.forgeEnv, url, forge),
      scope: (plan) => this.scopeFor(plan),
      sandboxState: (a) =>
        a instanceof ClaudeCodeAdapter
          ? a.sandboxStatus()
          : { state: 'unavailable', reason: 'this runtime has no enforced private space' },
      fetch: globalThis.fetch,
      log: (l) => this.log.info(l),
    });
    this.integrations = new IntegrationService({
      workstationId: opts.config.workstationId,
      keys: this.keys,
      env: this.adapterEnv(),
      ...(opts.integrationAdapters ? { adapters: opts.integrationAdapters } : {}),
      ...(opts.integrationSpawn ? { spawn: opts.integrationSpawn } : {}),
      ...(opts.isPrimaryPairing ? { isPrimary: opts.isPrimaryPairing } : {}),
      log: this.log,
      send: (type, payload) => void this.client.send(type as 'integrations.report', payload as never),
    });
    const quarantineDir = opts.config.uploadScan.quarantineDir;
    const tcRoot = opts.toolchainsRoot ?? toolchainsRoot();
    this.pdf =
      opts.pdfRenderer ??
      chromiumPdfRenderer({
        toolchainsRoot: tcRoot,
        untrusted: () =>
          this.sharedBrowsersUsable(tcRoot)
            ? null
            : 'the Guildwise tool folder changed outside Guildwise: run the trust step on the Desk',
      });
    const browserBox = browserBoxTools();
    // macOS: the box denies the account home and the runner data folder (agent folders are added per shift)
    const macBox = { home: accountHome(), deny: [this.paths.root] };
    // the start probe, once per Chromium build and again after a backoff when it failed; pending counts as ready
    const macStart = new MacBoxStart(
      (exe) => probeMacBrowserBox(exe, macBox),
      (reason) => this.log.warn(`browser: the macOS browser box did not start: ${reason}`),
    );
    this.browser = new BrowserService({
      status: () => {
        const build = resolveRunnerBrowser({
          toolchainsRoot: tcRoot,
          untrusted: () =>
            this.sharedBrowsersUsable(tcRoot)
              ? null
              : 'the Guildwise tool folder changed outside Guildwise: run the trust step on the Desk',
        });
        if (!browserBox.ok || !seatbeltBox(browserBox.tools)) return browserToolStatus(build, browserBox);
        const boxStart = build.ready ? macStart.check(build.executablePath) : macStart.current();
        return browserToolStatus(build, browserBox, boxStart);
      },
      log: this.log,
      macBox,
      // a failed launch is shown until a launch or a new probe (at the next status) starts the box again
      onBoxStart: (s) => macStart.launched(s),
    });
    this.storage = new StorageService({
      secretsDir: this.paths.secrets,
      spoolDir: join(this.paths.root, 'tmp', 'storage'),
      keyOf: (name) => this.keys.deriveFileKey(name),
      keys: this.keys,
      seen: new ReplayCache(join(this.paths.secrets, 'storage-seen.json')),
      workstationId: opts.config.workstationId,
      send: (type, payload) => void this.client.send(type as never, payload as never),
      vaults: {
        exclusive: (id, fn) => this.vaults.exclusive(id, fn),
        isLocal: (id) => this.vaults.isLocal(id),
        push: async (id) => void (await this.vaults.syncNow(id)),
      },
      oauthEnv: process.env,
      forbiddenRoots: [this.paths.root, ...(quarantineDir ? [quarantineDir] : [])],
      uploadScan: {
        ...opts.config.uploadScan,
        quarantineDir: quarantineDir ?? join(this.paths.root, 'quarantine'),
      },
      journalFile: join(this.paths.root, 'state', 'storage-submissions.json'),
      pdf: this.pdf,
      pageOrigin: (() => {
        try {
          return new URL(opts.config.serverUrl).origin;
        } catch {
          return undefined;
        }
      })(),
      // Connection, kind, size, outcome and duration only: never a path, a name or content. The scan verdict lines
      // (`storage.scan ...`) are the exception and hold the cleaned-up file name, never content.
      log: (line) => this.log.info(line),
      logWarn: (line) => this.log.warn(line),
      logError: (line) => this.log.error(line),
    });
    // Any account's login or usage state changing is logged (tagged with the account) and reported to the server.
    this.claudeAccounts.onChange((a) => {
      const tag = a.main ? 'the Claude' : `account=${a.key}: the Claude`;
      const where = a.main ? 'work on this computer' : `work on account ${a.key}`;
      const login = a.auth.state;
      if (login !== 'ok')
        this.log.warn(
          login === 'none'
            ? `${tag} login was never completed: ${where} is paused until you sign in (${a.terminalLogin()})`
            : a.main
              ? `${tag} login does not work: ${where} is paused until you run \`claude\` and \`/login\` here`
              : `${tag} login does not work: ${where} is paused until you sign in (${a.terminalLogin()})`,
        );
      if (a.usage.state === 'limited' && a.usage.limitedUntil)
        this.log.warn(
          `${tag} usage limit was reached: ${where} is paused until ${formatLimitTime(new Date(a.usage.limitedUntil))}`,
        );
      if (login === 'ok' && a.usage.state === 'ok')
        this.log.info(`${tag} account works again: ${where} resumes`);
      void this.reportRuntimes();
    });
    for (const reg of [this.codexAccounts, this.geminiAccounts]) {
      reg.onChange((a) => {
        const what = `${reg.def.label} account ${a.main ? 'main' : a.key}`;
        if (a.auth.state !== 'ok')
          this.log.warn(
            a.auth.state === 'none'
              ? `${what}: no login: its work is paused until you sign in (${a.terminalLogin()})`
              : `${what}: the login does not work: its work is paused until you sign in (${a.terminalLogin()})`,
          );
        if (a.usage.state === 'limited' && a.usage.limitedUntil)
          this.log.warn(
            `${what}: usage limit reached: paused until ${formatLimitTime(new Date(a.usage.limitedUntil))}`,
          );
        if (a.auth.state === 'ok' && a.usage.state === 'ok') this.log.info(`${what}: works again`);
        void this.reportRuntimes();
      });
    }
    this.client = new RunnerClient({
      url: toWsUrl(opts.config.serverUrl),
      token: opts.config.runnerToken,
      outbox: this.outbox,
      log: this.log,
      backoff: opts.backoff,
      random: opts.random,
      ...(opts.serverCa ? { ca: opts.serverCa } : {}),
      ...(opts.connection ?? {}),
      buildHello: () => this.buildHello(),
      buildHeartbeat: () => ({
        // GWP-928: a shift waiting for the first tool-folder check keeps its lease too
        activeShifts: this.supervisor.heartbeatShiftIds(),
        load: this.shiftLoad(),
      }),
    });
    this.packCredentials = new PackCredentialStore(
      this.paths.packs,
      // a pack credential must be bound to its pack and host (h2); the older forms are refused
      (c, aad) => this.keys.decryptAny(c, aad, { requireBound: true }),
      () => this.keys.publicKey.keyId,
    );
    this.packs = new PackManager({
      dir: this.paths.packs,
      log: this.log,
      report: (r) => void this.client.send('packs.report', r),
      allowLocal: process.env.AOM_PACKS_ALLOW_LOCAL === '1',
      credentials: this.packCredentials,
      open: (c) => this.keys.decryptAny(c),
      keyId: () => this.keys.publicKey.keyId,
    });
    this.capabilities = new CapabilityRegistry({ log: this.log, packs: this.packs });
    this.vaults = new VaultManager({
      paths: this.paths,
      log: this.log,
      transport: { send: (type, payload) => void this.client.send(type, payload) },
      secondMs: opts.vaultSecondMs,
      // generated graph files that two workstations both wrote: the sync took one side, the indexer rebuilds them
      onGraphResolved: (vaultId, folders) =>
        void this.graph.regenerate(vaultId, folders).catch(() => undefined),
      // the organization vault's skills, personas and playbooks: index them and tell the server what is there
      onSynced: (vaultId) => this.indexCapabilities(vaultId),
    });
    this.toolchains = new ToolchainRegistry(this.paths.toolchains, this.paths.root, () => ({
      toolchainPaths: opts.config.runtimes['claude-code'].toolchainPaths,
      ...(opts.config.dotnetRoot ? { dotnetRoot: opts.config.dotnetRoot } : {}),
    }));
    // T2 (D2): a toolchain the DevOps engineer registered reaches other agents only once the owner pinned it
    this.toolchains.pinned = (h) => this.authority.policy().toolchainPins.includes(h);
    // quiet-approvals phase B: a box-writable tool folder goes on a PATH only while it matches the runner's tree pin, and the
    // DevOps tool prefix never does
    this.treePins = new TreePins(opts.policyDir ?? policyDir(), (m) => this.log.warn(m), {
      toolchainsRoot: opts.toolchainsRoot ?? toolchainsRoot(),
    });
    // tool-pin-lib: the Guildwise tool folder is checked as a whole, the user's own folders by their bin pins (S1: every
    // guard use takes both); a changed folder raises one trust step (never for a root an env.ensure in flight verified)
    this.treePins.onStatus = (root, st) => this.noteTreeStatus(root, st);
    this.toolchains.treeOk = (d) => {
      if (underRoot(resolve(d), join(this.paths.root, 'devops-tools'))) return false;
      const ok = this.treePins.ok(d, this.guard());
      if (!ok) this.noteChangedBin(d);
      return ok;
    };
    this.toolchains.pathOk = (p) => this.treePins.pathOk(p, this.guard());
    this.toolchains.onDropped = (names) => this.toolsOffNote(names);
    this.toolchains.onChange = () => {
      this.reportToolchains(false);
      this.askToolchainPins();
    };
    this.copyDialer = new CopyDialer({
      ports: (envId) => this.runs.testPorts(envId),
      serverUrl: () => this.freshConfig().serverUrl,
      token: () => this.freshConfig().runnerToken,
      failed: (dialId, reason) => void this.client.send('copy.dial.failed', { dialId, reason }),
      log: this.log,
      ...(opts.serverCa ? { ca: opts.serverCa } : {}),
    });
    this.runs = new RunManager({
      paths: this.paths,
      localDockerOff: () => localRunDockerOff(this.authority.policy()),
      // GWP-277: the same daemon and instance label as the DevOps gate; the stop removes the environment's containers
      docker: () => this.containerTarget(),
      activeRequest: (id) => this.supervisor?.activeRequestIds().has(id) ?? true,
      appProbe: this.appProbe,
      findRepo: (n) => this.findRepo(n),
      send: (type, payload) => void this.client.send(type as never, payload as never),
      sendFinal: (payload) => {
        if (!this.client.isReady) return false;
        if (this.serverFeatures.has(RUN_STATUS_ACK_FEATURE)) {
          this.dropRunStatus(String(payload.envId));
          this.client.send('run.status', payload as never, { acked: true });
        } else {
          this.client.send('run.status', payload as never);
        }
        return true;
      },
      dropFinal: (envId) => this.dropRunStatus(envId),
      log: this.log,
      maxEnvironments: () => this.freshConfig().maxRunEnvironments,
      portRange: () => this.freshConfig().runPortRange,
      pathDirs: () => this.toolchains.resolve().pathDirs,
      toolchainEnv: () => this.toolchains.resolve().env,
      browsersPath: () => {
        const root = opts.toolchainsRoot ?? toolchainsRoot();
        const p = playwrightBrowsersPath(root);
        return existsSync(p) && this.sharedBrowsersUsable(root) ? p : undefined;
      },
      repoRoots: () => this.freshConfig().repoRoots,
      gitAuth: (url, forge) => gitAuthFor(this.forgeEnv, url, forge),
      submoduleHttpsRetry: (url, auth) => httpsRetryFor(url, { ssh: this.forgeEnv.ssh, auth }),
      sandboxMode: () => {
        const c = this.freshConfig().runtimes['claude-code'];
        return { mode: c.sandbox, allowUnsandboxed: c.allowUnsandboxed };
      },
      ...(opts.runTiming ? { timing: opts.runTiming } : {}),
    });
    this.supervisor = new ShiftSupervisor({
      diskHold: () => this.diskGuard.startHold(),
      diskHoldReason: () => (this.serverFeatures.has(DISK_GUARD_FEATURE) ? 'busy' : 'worktree_failed'),
      hostedCi: async (i) =>
        collectHostedForShift(this.forgeEnv, {
          remoteUrl: (await this.findRepo(i.remoteUrlNormalized))?.remoteUrl,
          commit: i.commit,
          worktree: i.worktree,
          onlyFiles: i.onlyFiles,
        }),
      onDevopsApproval: (msg, data, mode) => {
        this.noteDevopsApproval(msg, data);
        this.noteAskedCommands(msg, data, mode);
      },
      onDevopsOutside: (msg, ask) => this.holdOutside(msg, ask),
      browser: this.browser,
      browserMcpWanted: (runtime, model) => browserMcpWanted(this.freshConfig().browserMcp, runtime, model),
      onRecheckDone: (msg, res) => this.recheckDone(msg, res),
      devopsOutsideUnasked: (msg) => this.outsideRunsUnasked(msg),
      onDevopsSession: (msg, sessionId, mode) => this.noteOutsideSession(msg, sessionId, mode),
      toolchainEnsure: (msg, tool) => this.toolchainEnsure(msg, tool),
      gradleWrapper: this.gradleWrapperHome(),
      fetchPinned: (msg, params, shift) => this.fetchPinned(msg, params, shift),
      testServicesUp: (msg, text) => this.testServicesUp(msg, text),
      deployHosts: () => new DeployHosts(this.paths.root).list(),
      ceilingRoots: () => this.authority.policy().ceiling.mountRoots,
      rememberedWrites: (orgId, agentId) => this.rememberedWrites(orgId, agentId),
      // gate-fixes-5: a DevOps write above the ceiling raises the same local step as a Desk switch above it
      ceilingStep: (requestId, shiftId, folder) =>
        this.approvals.needStep({
          key: `devops.ceiling:${requestId}`,
          kind: 'devops.ceiling',
          summary: `DevOps needs to write in ${folder}, above the limit set on this computer`,
          match: ['folder', folder],
          shiftId,
        }),
      onScratchGitContent: (agentId, path, summary) =>
        this.approvals.needStep({ key: scratchGitStepKey(agentId, path), kind: 'scratch.git', summary }),
      onScratchGitGone: (agentId, path) => this.approvals.clearStep(scratchGitStepKey(agentId, path)),
      toolchainWrite: () => this.toolchainWrite(),
      dockerGate: () => {
        const p = this.authority.policy();
        const upstream = daemonSocket(p, process.getuid?.() ?? null);
        // gate-fixes-1 F3: the local Docker gate of a DevOps request is `ceiling.docker` (default yes). The access the
        // shift carries decides as well. Run environments use the same ceiling (runs/docker-local.ts).
        if (!upstream || !p.ceiling.docker) return null;
        return {
          upstream,
          instance: createHash('sha256').update(this.paths.root).digest('hex').slice(0, 16),
          containerEgress: p.ceiling.containerEgress,
        };
      },
      dockerUnavailable: () => this.dockerUnavailableReason(),
      dockerSetUpWithout: () => this.authority.policy().docker === 'none',
      heldRequestIds: () =>
        this.approvals
          .list()
          .filter((r) => r.kind === 'devops.task')
          .map((r) => (r.replay.body as { devops?: { requestId?: string } } | undefined)?.devops?.requestId)
          .filter((x): x is string => typeof x === 'string'),
      // the maintenance permission: read from the policy on every call (switching off is seen by the next check)
      maintenanceAllowed: (orgId, kind) => this.authority.maintenanceAllowed?.(orgId, kind) === true,
      maintenanceRefusal: (orgId, kind) =>
        this.authority.maintenanceRefusal
          ? this.authority.maintenanceRefusal(orgId, kind)
          : 'the maintenance permission is off for this organization on this computer',
      serverTakesMaintenance: () => serverTakesMaintenance(this.serverFeatures),
      serverTakesRepair: () => this.serverFeatures.has(REPAIR_FEATURE),
      windowPort: () => this.windowState?.port,
      capabilities: this.capabilities,
      onProjectCapabilities: (projectId, r) => {
        if (this.serverFeatures.has(PACKS_CAPABILITY))
          this.client.send('capabilities.project.report', {
            projectId,
            items: r.items.slice(0, 300),
            issues: r.issues.slice(0, 50),
          });
      },
      paths: this.paths,
      installScriptsAllowed: (remote) => this.authority.policy().installScripts[remote] === true,
      config: opts.config,
      adapters: this.adapters,
      appProbe: this.appProbe,
      beforeAuthReject: () => this.reportRuntimes(),
      ipc: this.ipc,
      outbox: this.outbox,
      log: this.log,
      transport: { send: (type, payload) => this.client.send(type as never, payload) },
      liveUsage: () => this.serverFeatures.has(RUN_USAGE_FEATURE),
      delegateUsage: () => this.serverFeatures.has(DELEGATE_GRANTS_FEATURE),
      onRunnerRestart: (shiftId, reason) => this.restartAfterReply.request(shiftId, reason),
      onShiftEnded: (shiftId, frameId) => this.restartAfterReply.turnFinished(shiftId, frameId),
      onDevopsShiftGone: (requestId) => this.runPendingClose(requestId),
      findRepo: (norm) => this.findRepo(norm),
      findLocal: (k) => this.findLocal(k),
      graph: () => this.graph,
      recipeSave: (shiftId, params, maintenance) => this.delivery.save(shiftId, params, maintenance),
      maintenance: {
        ...this.maintenanceDeps(),
        allowed: (orgId, method) => this.maintenance().allowed(orgId, method),
        handle: (s, method, params) => this.maintenance().handle(s, method, params),
        recordOutsideRun: (run) => this.recordMaintenancePoints(run),
        endOutsideRun: (shiftId) => this.maintenance().endOutsideRun(shiftId),
        noteSection: (orgId) =>
          this.authority.maintenanceAllowed?.(orgId, 'review.benchmark.main_signin') ||
          this.authority.maintenanceAllowed?.(orgId, 'tool.folder.restore')
            ? maintenanceNoteSection('this organization')
            : null,
      },
      deployProbe: (shiftId, params, targets) => this.delivery.probeFor(params, shiftId, targets),
      // the pinned-key list (trust/) is never written by a shift: only the owner changes it
      writeVault: refuseTrustWrites((cmd: VaultWriteCommand) => this.vaults.write(cmd)),
      http: this.serverHttp,
      rpc: (shiftId, method, params) =>
        // Answered here, not by the server: which worktrees have a running shift (repository hygiene defers those repos).
        method === 'hygiene.busy_worktrees'
          ? Promise.resolve({ ok: true, result: { worktrees: this.supervisor.worktreePaths() } })
          : method === 'hygiene.change_state'
            ? this.changeState(params)
            : // R18-D: an agent's `aom devops` is refused here when the owner chose devopsAgentRequests "deny"; with
              // "ask" the request goes on and the DevOps shift it causes waits for a local yes (the shift gate)
              method === 'devops.request' && this.authority.policy().devopsAgentRequests === 'deny'
              ? Promise.resolve({
                  ok: false,
                  error:
                    'DevOps requests from agents are refused on this workstation (policy.json devopsAgentRequests: "deny")',
                })
              : this.rpc(shiftId, method, params),
      shiftCap: () => this.effectiveShiftLimit(),
      maxShiftMsOverride: opts.maxShiftMsOverride,
      ...(opts.idle ? { idle: opts.idle } : {}),
      reportWaitMs: opts.reportWaitMs,
      exitGraceMs: opts.exitGraceMs,
      envChecker: opts.envChecker,
      ...(opts.probeTarget ? { probeTarget: opts.probeTarget } : {}),
      ...(opts.prepareWorktree ? { prepareWorktree: opts.prepareWorktree } : {}),
      ...(opts.ensureWorktreeBuild ? { ensureWorktreeBuild: opts.ensureWorktreeBuild } : {}),
      ...(opts.checksBudgetMs ? { checksBudgetMs: opts.checksBudgetMs } : {}),
      ...(opts.conflictSubmitWaitMs ? { conflictSubmitWaitMs: opts.conflictSubmitWaitMs } : {}),
      checksConcurrency: () => opts.config.handoffChecksConcurrency,
      overloadFactor: () => opts.config.handoffOverloadFactor,
      overloadWaitMaxMin: () => opts.config.handoffOverloadWaitMin,
      ...(opts.handoffCallWaitMs ? { handoffCallWaitMs: opts.handoffCallWaitMs } : {}),
      ...(opts.initWorktreeSubmodules ? { initWorktreeSubmodules: opts.initWorktreeSubmodules } : {}),
      // R18-S: script-free unless the owner allowed install scripts for the repository on this workstation
      devopsInstall: (r) =>
        runDependencyChange({
          dir: r.dir,
          repo: r.repo,
          change: r.change,
          exec: this.exec,
          scriptsAllowed: this.authority.policy().installScripts[r.repo] === true,
          allowedRegistries: this.authority.policy().installRegistries,
          allowNetworkConfig: this.authority.policy().installNetworkConfig,
          runnerRoot: this.paths.root,
          realHome: homedir(),
          // outside every agent sandbox (the data dir is denied to agents): never the shared agent cache
          cacheRoot: installCacheRoot(this.paths),
          tmpRoot: join(this.paths.root, 'install-stage'),
          // a package manager DevOps installed and registered as an agent toolchain (uat-runner-fixes-3 finding 1)
          toolchainDirs: this.toolchains.resolve().pathDirs,
          // e2e-found-fixes B2: the agents' PATH pin check, read when the tool is looked up
          toolGate: () => this.toolGate(),
          ...(opts.packageManagerBrewDirs ? { brewDirs: opts.packageManagerBrewDirs } : {}),
          log: (l) => process.stderr.write(`[devops] ${r.shiftId.slice(0, 8)} ${l}\n`),
        }),
      git: this.agentGit,
      toolchains: this.toolchains,
      // GWP-928: the gate itself (read on every use), so work shifts can wait while it reads
      firstToolCheck: () => this.firstToolCheck ?? undefined,
      runs: this.runs,
      onTestServices: () => this.writeStatus(this.connected),
      targetSecrets: this.targetSecrets,
      orgSourceFolder: (orgId) => this.orgSourceFolder(orgId),
      gitAuth: (url, forge) => gitAuthFor(this.forgeEnv, url, forge),
      submoduleHttpsRetry: (url, auth) => httpsRetryFor(url, { ssh: this.forgeEnv.ssh, auth }),
      shiftCredentials: (plan) => {
        const scope = this.scopeFor(plan);
        return {
          auth: scope.auth,
          renew: scope.renew,
          originRefusal: (url) => appOriginRefusal(scope, url),
          appFor: (url) => {
            const a = scope.actorFor(url)?.app;
            return a ? { label: a.label, botName: a.botName, botEmail: a.botEmail } : null;
          },
        };
      },
      syncAfterFetch: (t) => this.sync.sync(t, { fetch: false, locked: true }).then(() => undefined),
      mcpSignInNote: (granted) => this.mcpSignInNote(granted),
      external: () => this.external,
      reportError: (err, context) =>
        this.reportRunnerError(sanitizeError(err, { version: RUNNER_VERSION, context })),
      ...(opts.supervisorOverrides ?? {}),
    });
    this.external =
      opts.external ??
      ExternalAdapters.defaults({
        ...(process.env.AOM_GH_BIN ? { ghBin: process.env.AOM_GH_BIN } : {}),
        jira: () => this.jiraConfig(),
        appTokens: this.appTokenSource,
      });
    this.restartAfterReply = new RestartAfterReply({
      replyAcked: (frame) => {
        if (!frame) return true;
        const s = this.outbox.lookup(frame);
        return s === 'unreadable' ? 'unknown' : s === 'gone';
      },
      isIdle: () => this.isIdle(),
      restart: () => opts.requestRestart?.(),
      log: this.log,
      ...(opts.restartTiming ?? {}),
    });
    this.chat = new ChatManager({
      capabilities: this.capabilities,
      restart: this.restartAfterReply,
      // R18-S: the opt-in must be in the local policy too, and each full-power turn needs a local action
      narrowAccess: (a) => narrowAccess(this.authority.policy(), a, this.ceilingFolderOk),
      ceoFullPower: () => this.freshConfig().ceo.fullPower && this.authority.policy().ceo.fullPower,
      takeOwnerTurn: () => this.authority.takeOwnerTurn(),
      ceoOwnerPermissions: () => this.freshConfig().ceo.ownerPermissions,
      diagnostics: (request) => this.diagnostics(request),
      guardClones: () =>
        this.repos.map((r) => ({ path: r.localPath, name: basename(r.remoteUrl || r.localPath) })),
      paths: this.paths,
      adapters: this.adapters,
      ipc: this.ipc,
      log: this.log,
      send: (type, payload) => this.client.send(type, this.withAttempt(type, payload)),
      chatActivity: () => this.serverFeatures.has(CHAT_ACTIVITY_FEATURE),
      turnProfile: () => this.serverFeatures.has(CHAT_PROFILE_FEATURE),
      liveUsage: () => this.serverFeatures.has(RUN_USAGE_FEATURE),
      delegateUsage: () => this.serverFeatures.has(DELEGATE_GRANTS_FEATURE),
      rpc: (chatId, method, params) => this.rpc(chatId, method, params, this.chat.attemptOf(chatId)),
      graph: () => this.graph,
      external: this.external,
      mcpSignInNote: (granted) => this.mcpSignInNote(granted),
      http: this.serverHttp,
      findRepo: (n) => this.findRepo(n),
      findLocal: (k) => this.findLocal(k),
      git: this.agentGit,
      toolchains: this.toolchains,
      firstToolCheck: () => this.firstToolCheck?.wait(),
      orgSourceFolder: (orgId) => this.orgSourceFolder(orgId),
      repoRoots: () => this.opts.config.repoRoots,
    });
    this.outbound = new OutboundExecutor({ dir: this.paths.outbound, adapters: this.external });
    setLocalOriginsRoot(this.paths.root);
    this.localRepoCreator = new LocalRepoCreator({
      dir: this.paths.outbound,
      repoRoots: () => this.opts.config.repoRoots,
      afterClone: () => this.rescan(),
    });
    this.repoMover = new RepoMover({
      dir: this.paths.outbound,
      dataDir: this.paths.root,
      findRepo: (n) => this.findRepo(n),
      afterMove: () => this.rescan(),
      ...(process.env.AOM_GH_BIN ? { ghBin: process.env.AOM_GH_BIN } : {}),
    });
    this.repoCreator = new RepoCreator({
      dir: this.paths.outbound,
      repoRoots: () => this.opts.config.repoRoots,
      forge: () => this.forgeEnv,
      appProbe: this.appProbe,
      scopeFor: (plan) => this.scopeFor(plan),
      ...(process.env.AOM_GH_BIN ? { ghBin: process.env.AOM_GH_BIN } : {}),
    });
    this.graph = new GraphService({
      paths: this.paths,
      vaults: this.vaults,
      findRepo: (n) => this.findRepo(n),
      version: RUNNER_VERSION,
      log: this.log,
    });
    this.deployKeys = new DeployKeys({ dir: join(this.paths.root, 'keys', 'deploy') });
    this.deployConnector = new DeployConnector({
      keys: this.deployKeys,
      decrypt: (c, aad) => this.keys.decryptAny(c, aad),
      keyId: () => this.keys.publicKey.keyId,
      log: this.log,
    });
    this.deployPreparer = new DeployPreparer({
      keys: this.deployKeys,
      repoPath: async (remote) => (await this.findRepo(remote))?.localPath ?? null,
    });
    this.deployMover = new DeployMover({ keys: this.deployKeys, log: this.log });
    this.delivery = new DeliveryService({
      vaults: this.vaults,
      rpc: (shiftId, method, params) => this.rpc(shiftId, method, params),
      keys: this.deployKeys,
      log: this.log,
    });
    this.deployExec = new DeployExecutor({
      // R30: the folder of the signed runner release a signed deploy builds with (prepared and verified here)
      signedReleaseDir: (p) => {
        const a = p.signing && p.target.id ? this.artefacts.find(p.signing.releaseId, p.target.id) : null;
        return a ? dirname(a.path) : null;
      },
      keys: this.deployKeys,
      paths: this.paths,
      vaults: this.vaults,
      secrets: this.deploySecrets,
      findRepo: (n) => this.findRepo(n),
      send: (type, payload) => void this.client.send(type as never, payload as never),
      log: this.log,
      ...(opts.deployTiming ? { timing: opts.deployTiming } : {}),
    });
    this.ciExec = this.createCiExecutor();
    this.postMerge = this.createPostMergeRuns();
    this.agentTestRuns = new AgentTestRuns({
      client: () => new MergeCheckClient(mergeCheckSocket(this.paths.root)),
      findRepo: (n) => this.findRepo(n),
      git: (cwd, args) => git(cwd, args),
      redact: redactSecrets,
      send: (type, payload) => void this.client.send(type as never, payload as never),
    });
    this.mergeChecks = this.createMergeCheckCommands();
    this.suiteJobs = this.createSuiteJobs();
    this.repoCloner = new RepoCloner({
      repoRoots: () => this.opts.config.repoRoots,
      exec: this.exec,
      findExisting: (n) => this.findRepo(n),
      creator: this.repoCreator,
      forge: () => this.forgeEnv,
      ...(process.env.AOM_GH_BIN ? { ghBin: process.env.AOM_GH_BIN } : {}),
      afterClone: () => this.rescan(),
    });
    this.bootstrap = new BootstrapExecutor({
      repoRoot: () => this.opts.config.repoRoots[0],
      createRepo: (p) => this.repoCreator.run(p),
      createLocalRepo: (p) => this.localRepoCreator.run(p),
      cloneRepo: async (p) => {
        if (p.repository.kind !== 'existing') return { ok: false };
        const r = await this.repoCloner.run({
          requestId: p.jobId,
          repoId: p.repoId ?? p.projectId,
          projectId: p.projectId,
          projectKey: p.projectKey,
          projectName: p.projectName,
          name: p.repoName ?? p.projectKey.toLowerCase(),
          remoteUrl: p.repository.remote,
          workingBranch: p.workingBranch,
        });
        return { ok: r.ok };
      },
      ensureTools: async (p) => {
        const repo = p.repoRemoteUrlNormalized
          ? await this.findRepo(p.repoRemoteUrlNormalized).catch(() => undefined)
          : undefined;
        const ids = (p.tools ?? []).map((t) => t.id);
        // The starter's pins: "Install the tools" installs exactly these versions (the system Node.js does not count).
        const extraToolVersions = Object.fromEntries(
          (p.tools ?? []).filter((t) => t.version).map((t) => [t.id, t.version as string]),
        );
        const report = await this.ensureEnv(
          {
            requestId: p.jobId,
            projectId: p.projectId,
            repos: [
              {
                repoId: p.repoId ?? p.projectId,
                name: p.repoName ?? p.projectKey,
                remoteUrlNormalized: p.repoRemoteUrlNormalized ?? '',
                ...(p.workingBranch ? { workingBranch: p.workingBranch } : {}),
              },
            ],
            access: p.access ?? ({} as never),
            ...(p.toolPolicy ? { toolPolicy: p.toolPolicy } : {}),
            ...(p.orgId ? { orgId: p.orgId } : {}),
          } as EnvEnsurePayload,
          { toolsOnly: true, onlyTools: ids, extraTools: ids, extraToolVersions },
        );
        void repo;
        return toolReportsById(ids, report.tools, (name) => catalogueToolId(name));
      },
      createStarter: (starter, parent, name) => this.createStarterBoxed(starter, parent, name),
      cloneOf: async (p) => {
        const norm = p.repoRemoteUrlNormalized;
        if (norm) return (await this.findRepo(norm).catch(() => undefined))?.localPath;
        const name = p.repoName ?? p.projectKey.toLowerCase();
        const root = this.opts.config.repoRoots[0];
        const guess = root ? join(root, name) : undefined;
        if (guess && existsSync(guess)) return guess;
        await this.scan();
        return this.repos.find((r) => r.localPath.endsWith(`/${name}`))?.localPath;
      },
      identify: (folder) => identifyStarters(viewOf(folder)),
      log: (m) => this.log.info(m),
    });
    this.repoInspector = new RepoInspector({
      root: this.paths.root,
      access: new RemoteAccess({
        exec: this.exec,
        forge: () => this.forgeEnv,
        ...(process.env.AOM_GH_BIN ? { ghBin: process.env.AOM_GH_BIN } : {}),
      }),
      findLocal: (k) => this.findLocal(k),
      inspect: (dir) => this.inspectFolder(dir),
    });
    this.repoAccess = new RepoAccessUpdater({
      exec: this.exec,
      forge: () => this.forgeEnv,
      findExisting: (n) => this.findRepo(n),
      ...(process.env.AOM_GH_BIN ? { ghBin: process.env.AOM_GH_BIN } : {}),
    });
    this.poller = new IntegrationPoller({
      ...(process.env.AOM_GH_BIN ? { ghBin: process.env.AOM_GH_BIN } : {}),
      appTokens: this.appTokenSource,
      jira: () => this.jiraConfig(),
      ...(opts.config.runtimes.mock?.enabled ? { mockFile: join(this.paths.root, 'mock-issues.json') } : {}),
    });
    this.outboundDelivery = new OutboundDelivery({
      secretsDir: this.paths.secrets,
      keyOf: (name) => this.keys.deriveFileKey(name),
      // Channel, run, status and duration only: never the text.
      log: (line) => this.log.info(line),
    });
    this.journeyWebhook = new JourneyWebhookCaller({
      secretsDir: this.paths.secrets,
      keyOf: (name) => this.keys.deriveFileKey(name),
      // Call id, status and duration only: never the URL, a header or the body.
      log: (line) => this.log.info(line),
      // R18-L: private targets only where the owner listed them (the private-endpoint allow-list)
      allowPrivate: () => this.providers.endpoints(),
    });
    this.client.on('message', (m) => this.onMessage(m));
    this.client.on('welcome', (w) => {
      this.sentInstall = undefined;
      this.sentDevopsState = undefined;
      this.devopsOrgsSeen.clear();
      this.reportInstallChoice();
      if (this.refusedReason) {
        // R21: the refusal is reported (hello.startupRefused); nothing runs, and the process ends with exit 78
        this.log.error(`start-up refused, reported to the server: ${this.refusedReason}`);
        this.fatalResolve?.(78);
        return;
      }
      if (this.onWelcomeSecurity(w.requireSignedRunners === true)) return;
      this.preflight.schedule();
      // easy-runner-setup: a runner that never ran setup says so with the exact command
      // office work only asks none of the first-time questions (no sandbox, Docker, toolchains or repositories to choose)
      if (this.opts.config.mode !== 'office' && setupPending(this.authority.policy()))
        this.approvals.needStep({
          key: 'setup',
          kind: 'setup',
          summary: 'finish the first-time questions on this computer',
          verb: 'setup',
        });
      // easy-runner-setup: refresh the names `guildwise-runner setup` and the approvals page show
      if (w.setupOffers)
        try {
          writeOffers(this.paths.root, w.setupOffers);
        } catch (err) {
          this.log.warn(`could not keep the setup offers: ${String(err)}`);
        }
      this.serverFeatures = new Set(w.features ?? []);
      // office work only: no DevOps engineer, git, toolchains, run environments, worktree sweep or role smoke test here
      if (!this.office) this.reportDevopsState();
      this.sentSafetyState = undefined;
      this.reportSafetyState();
      this.sendInvolvementChoice();
      this.reportMaintenanceLog();
      // Also with nothing to serve: the server then drops whatever an earlier connection of this runner announced.
      this.announceRelay();
      this.storage.reportAll();
      void this.storage.reportDirect().catch(() => undefined);
      void this.storage.sweepStaging().catch(() => undefined);
      this.reportCapabilities();
      if (!this.office) void this.reportGit(true);
      void this.reportIntegrations(true);
      if (!this.office) void this.reportOrgFolders();
      this.reportMcpServers(true);
      if (!this.office) {
        this.reportToolchains(true);
        this.reportTools();
        this.flushToolAnswers();
      }
      this.reportUpdate();
      if (!this.office) this.runs.reportAll();
      opts.onConnected?.();
      opts.onRunnerPin?.(w.runnerPin?.version ?? null);
      this.approvals.publish(true);
      this.applyShiftLimit(w.limits.shiftLimit, w.limits.maxConcurrentShifts, w.limits.source);
      // an older server sends no disk limits: the runner's config or the defaults apply
      this.diskLimitsSetting = w.diskLimits ?? null;
      this.diskGuard.limitsChanged();
      this.writeStatus(true);
      // the first connection of this process starts the readiness log; a reconnect keeps what was recorded
      if (!this.readiness.snapshot().connectedAt) this.readiness.connected();
      if (!this.office) {
        this.scheduleStartupSweep();
        void this.roleSmokeOnce();
      }
    });
    this.client.on('disconnected', () => {
      this.writeStatus(false);
      // A CEO owner or order turn keeps running: its reply goes through the durable outbox and arrives on reconnect.
      void this.chat.cancelAll(`${TURN_DROPPED.offline}: the connection to the server dropped`, {
        keepFullPower: true,
      });
    });
    // UAT 1.10.0 finding 4: every failed attempt updates status.json (doctor reads it); a hard stall exits non-zero so the
    // service manager (Restart=always) starts a fresh process.
    this.client.on('retry', () => this.writeStatus(false));
    this.client.on('stalled', (why) => {
      this.log.error(`exiting: the connection to the server stalled (${why})`);
      this.fatalResolve?.(75);
    });
    this.client.on('fatal', (code, why) => {
      this.unpaired = why === UNPAIRED_MESSAGE;
      if (this.unpaired) this.log.warn(`stopping: ${why}`);
      else this.log.error(`connection closed for good (${code}): ${why}`);
      // Unpaired is a normal end (exit 0, so a service manager does not restart a runner that cannot work).
      this.fatalResolve?.(this.unpaired ? 0 : code === 4409 ? 3 : 2);
    });
  }

  /** What the integration adapters need from this machine. */
  private adapterEnv(): AdapterEnv {
    const claude = () => {
      const a = this.adapters.get('claude-code');
      return a instanceof ClaudeCodeAdapter ? a : undefined;
    };
    return {
      paths: this.paths,
      forge: this.forgeEnv,
      exec: this.exec,
      fetch: globalThis.fetch,
      log: this.log,
      config: () => this.freshConfig(),
      now: () => new Date(),
      home: homedir(),
      claudeStore: this.claudeStore,
      claude: {
        bin: () => this.freshConfig().runtimes['claude-code'].bin,
        blocked: () => realClaudeBlocked(),
        probe: async (env) =>
          realClaudeBlocked()
            ? 'unknown'
            : probeClaudeLogin({ bin: this.freshConfig().runtimes['claude-code'].bin, env }),
        probeLogin: async (key) => (await claude()?.probeLogin(key)) ?? 'unknown',
        authState: (key) => this.claudeAccounts.get(key ?? 'main')?.auth.state ?? 'ok',
        afterChange: async (key) => {
          await claude()?.probeLogin(key);
          await this.reportRuntimes();
        },
      },
      claudeAccounts: this.claudeAccounts,
      loginRuntimes: {
        codex: {
          registry: this.codexAccounts,
          bin: () =>
            this.adapters.has('codex')
              ? detectCodex(this.freshConfig().runtimes.codex, { blocked: realClaudeBlocked() })
              : undefined,
          afterChange: () => this.reportRuntimes(),
        },
        gemini: {
          registry: this.geminiAccounts,
          bin: () =>
            this.adapters.has('gemini')
              ? detectGemini(this.freshConfig().runtimes.gemini, { blocked: realClaudeBlocked() })
              : undefined,
          afterChange: () => this.reportRuntimes(),
        },
      },
      mcp: {
        discover: () => (this.opts.mcpDiscover ?? (() => discoverPluginMcpServers()))(),
        authOf: () => (this.opts.mcpAuth ?? mcpAuthStates)(),
      },
      repoHosts: () => this.repoHosts(),
      sessionCwd: join(this.paths.root, 'tmp', 'integrations'),
      touchRecheck: () => {
        touchRecheck(this.paths.secrets);
        // In-process sign-in (the web page): report the code host change at once; the marker watch still does the
        // rest (and repeats this report harmlessly: the same key sends nothing).
        void this.reportGit(false);
      },
      sealKey: (name) => this.keys.deriveFileKey(name),
      apps: this.appBroker(),
      runnerUserMode: () => this.authority.policy().runnerUser?.mode ?? 'current',
      foundSignIns: () => this.foundSignIns(),
      installRuntime: (kind) => this.installRuntimeFromApp(kind),
    };
  }

  /**
   * Sign-ins of the logged-in user found on this computer ("Use this"). Dedicated runner user: the hint file the installer
   * or the Guildwise app wrote. Current user: the CLIs' own status commands (never a credential file).
   */
  private async foundSignIns(): Promise<FoundSignIns> {
    const now = new Date();
    if ((this.authority.policy().runnerUser?.mode ?? 'current') === 'dedicated')
      return readFoundHint(join(this.paths.root, FOUND_HINT_FILE), now);
    if (realClaudeBlocked()) return {};
    const cfg = this.freshConfig();
    return detectOwnSignIns(
      this.exec,
      {
        claude: cfg.runtimes['claude-code'].bin,
        codex: detectCodex(cfg.runtimes.codex, { blocked: false }),
      },
      now,
    );
  }

  /**
   * \`integration.install\`: installs Claude Code or Codex for the runner user (\`runtime-install.ts\`), points the runtime at
   * the new program and registers Codex at once (it was not registered at start because it was missing).
   */
  private async installRuntimeFromApp(kind: InstallableRuntime): Promise<InstallResult> {
    const r = await installRuntime(kind, {
      exec: this.exec,
      home: homedir(),
      nodePath: process.execPath,
      forbiddenRoots: [this.opts.toolchainsRoot ?? toolchainsRoot()],
    });
    if (!r.ok) {
      this.log.warn(`runtime install of ${kind} failed: ${r.reason}`);
      return r;
    }
    this.log.info(`runtime install of ${kind} finished`, { bin: r.bin });
    try {
      const cfg = this.freshConfig();
      if (kind === 'claude-code')
        saveConfig(this.paths.config, {
          ...cfg,
          runtimes: { ...cfg.runtimes, 'claude-code': { ...cfg.runtimes['claude-code'], bin: r.bin } },
        });
      else {
        const next = {
          ...cfg,
          runtimes: {
            ...cfg.runtimes,
            codex: { ...(cfg.runtimes.codex ?? CodexRuntimeConfigSchema.parse({})), bin: r.bin },
          },
        };
        saveConfig(this.paths.config, next);
        if (!this.adapters.has('codex')) {
          const late = buildAdapters(
            next,
            this.paths,
            undefined,
            undefined,
            undefined,
            undefined,
            {
              store: this.providers,
              onModelsChanged: () => void this.reportRuntimes(),
            },
            { codex: this.codexAccounts },
          ).get('codex');
          if (late) this.adapters.set('codex', late);
        }
      }
    } catch (err) {
      this.log.warn(
        `runtime install of ${kind}: could not register the program (${err instanceof Error ? err.message : String(err)})`,
      );
    }
    await this.refreshWriteLimits(false);
    await this.reportRuntimes();
    return r;
  }

  /** Probes the write limit of every runtime afresh and reports the runtimes when it changed. `send: false` leaves the report to the caller. */
  private async refreshWriteLimits(send = true): Promise<void> {
    try {
      await this.writeLimits.refresh(this.adapters.values(), { fresh: true });
      for (const [id] of this.adapters) {
        const f = this.writeLimits.get(id);
        if (f?.writeLimit === 'not_working')
          this.log.warn(`write limit not working for ${id}: ${f.writeLimitReason}`);
      }
      if (send) await this.reportRuntimes();
    } catch (err) {
      this.log.warn(`write-limit check failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private appTokens: AppTokenBroker | undefined;

  /** One token broker per runner process: the app keys stay sealed on disk, the tokens in memory only. */
  private appBroker(): AppTokenBroker {
    if (!this.appTokens) {
      const broker = new AppTokenBroker({
        store: new AppKeyStore(this.paths.secrets, (n) => this.keys.deriveFileKey(n)),
        fetch: globalThis.fetch,
        now: Date.now,
        onChange: () => void this.integrations?.report(true),
      });
      this.appTokens = broker;
    }
    return this.appTokens;
  }

  /**
   * This runner's own app token probe, handed to every commit path (shifts, finalize, release, submodule, run rebase).
   * A project that posts as an app commits as its bot only after a scoped token could be minted from THIS runner's key
   * store: several pairings run in one process, each with its own keys, so the probe is never shared through a global.
   */
  private readonly appProbe: AppTokenProbe = {
    ensure: (app, repoName) => appTokenProbe(this.appBroker()).ensure(app, repoName),
  };

  /** This runner's token source for GitHub issue traffic as a project's GitHub App (per runner, like `appProbe`). */
  private readonly appTokenSource: AppTokenSource = brokerTokenSource(() => this.appBroker());

  /**
   * The credentials one payload acts with: without a plan (or with no repository on an app) exactly today's forge env
   * and git auth; repositories that post as an app push, fetch and call gh with this runner's installation tokens.
   */
  private scopeFor(plan?: PostAsPlan | null): ActorScope {
    return actorScope(this.forgeEnv, this.appBroker(), plan, appRepos.forRoot(this.paths.root));
  }

  /**
   * `card.restack` (build ahead): updates a card built on another card's branch onto that card's new head, or onto the
   * working branch after it landed. A shift working in the card's worktree is never disturbed: the answer is `busy` and
   * the server asks again.
   */
  private async restack(p: CardRestackPayload): Promise<CardRestackResult> {
    const repo = await this.findRepo(p.remoteUrlNormalized);
    if (!repo) return { ok: false, error: `no local clone for ${p.remoteUrlNormalized}` };
    const worktree = this.paths.worktreePath(p.projectKey, p.ref, p.projectId);
    if (this.busyWorktreePaths().includes(worktree)) return { ok: false, busy: true };
    if (!existsSync(worktree))
      return { ok: false, error: `the worktree of ${p.ref} is not on this computer` };
    const scope = this.scopeFor(p.postAs);
    const refusal = appOriginRefusal(scope, repo.remoteUrl);
    if (refusal) return { ok: false, error: refusal };
    try {
      return await restackCard({
        worktree,
        repoPath: repo.localPath,
        payload: { ...p, signOff: p.signOff || signOffFor(p.postAs, p.remoteUrlNormalized) },
        commitAs: p.commitAs ?? null,
        postAs: boundPostAsFor(p.postAs, p.remoteUrlNormalized, this.appProbe),
        ...(p.postAs ? { auth: scope.auth } : {}),
      });
    } catch (err) {
      if (err instanceof AppIdentityError) return { ok: false, error: appIdentityWire(err) };
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /**
   * `card.rebuild` (a cancelled dependency): rebuilds a card's branch on the working branch without the cancelled card's
   * commit. Like `card.restack`, a shift working in the worktree is never disturbed: the answer is `busy`.
   */
  private async rebuild(p: CardRebuildPayload): Promise<CardRebuildResult> {
    const repo = await this.findRepo(p.remoteUrlNormalized);
    if (!repo) return { ok: false, error: `no local clone for ${p.remoteUrlNormalized}` };
    const worktree = this.paths.worktreePath(p.projectKey, p.ref, p.projectId);
    if (this.busyWorktreePaths().includes(worktree)) return { ok: false, busy: true };
    if (!existsSync(worktree))
      return { ok: false, error: `the worktree of ${p.ref} is not on this computer` };
    const scope = this.scopeFor(p.postAs);
    const refusal = appOriginRefusal(scope, repo.remoteUrl);
    if (refusal) return { ok: false, error: refusal };
    try {
      return await rebuildWithout({
        worktree,
        repoPath: repo.localPath,
        payload: { ...p, signOff: p.signOff || signOffFor(p.postAs, p.remoteUrlNormalized) },
        commitAs: p.commitAs ?? null,
        postAs: boundPostAsFor(p.postAs, p.remoteUrlNormalized, this.appProbe),
        ...(p.postAs ? { auth: scope.auth } : {}),
      });
    } catch (err) {
      if (err instanceof AppIdentityError) return { ok: false, error: appIdentityWire(err) };
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /** `repo.open_pr` as the project's app when it has one (an ssh origin or a mint failure is the answer, not a crash). */
  private async openPrAs(
    p: RepoOpenPrPayload,
    repo: { localPath: string; remoteUrl: string },
  ): Promise<RepoOpenPrResult> {
    const scope = this.scopeFor(p.postAs);
    const refusal = appOriginRefusal(scope, repo.remoteUrl);
    if (refusal) return { ok: false, error: refusal };
    try {
      return await openReleasePr({
        payload: p,
        repoPath: repo.localPath,
        pr: this.opts.prCreator ?? forgePrCreator(scope.forgeEnv),
        auth: scope.auth,
      });
    } catch (err) {
      if (err instanceof AppIdentityError) return { ok: false, error: appIdentityWire(err) };
      throw err;
    }
  }

  /** Hosts of the GitHub and GitLab repositories on this workstation (instances of those integrations). */
  private repoHosts(): Partial<Record<'github' | 'gitlab', string[]>> {
    const hosts: Partial<Record<'github' | 'gitlab', string[]>> = {};
    for (const r of this.repos) {
      const p = forgeForUrl(this.forgeEnv, r.remoteUrl);
      if (p && (p.repo.kind === 'github' || p.repo.kind === 'gitlab')) {
        const list = hosts[p.repo.kind] ?? [];
        if (!list.includes(p.repo.host)) list.push(p.repo.host);
        hosts[p.repo.kind] = list;
      }
    }
    return hosts;
  }

  private integrationsOn(): boolean {
    return this.opts.integrationsReport ?? !(this.opts.config.runtimes.mock?.enabled || process.env.VITEST);
  }

  /** `integrations.report` when something changed (or forced). Quiet under tests and the mock runtime. */
  private async reportIntegrations(force: boolean): Promise<void> {
    if (!this.integrationsOn()) return;
    try {
      await this.integrations.report(force);
    } catch (err) {
      this.log.warn(`integrations report failed: ${String(err)}`);
    }
  }

  /** Jira credentials in force: `secrets/jira.json` (written by `aom-runner jira-connect`), else config.json's `jira` block. */
  private jiraConfig() {
    const keyOf = (n: string) => this.keys.deriveFileKey(n);
    const problem = new JiraCredentialStore(jiraFile(this.paths.secrets), keyOf).problem();
    // the poller asks on every poll: say it once per change, not on every call
    if (problem && !this.jiraUnreadableWarned) this.log.warn(problem);
    this.jiraUnreadableWarned = !!problem;
    if (problem) return undefined;
    return resolveJira(this.paths.secrets, this.freshConfig().jira, keyOf);
  }
  private jiraUnreadableWarned = false;

  /** The organization source folder of an organization (read fresh from config.json, so `org-folder set` needs no restart). */
  private orgSourceFolder(orgId: string): string | undefined {
    let folders = this.opts.config.orgSourceFolders;
    try {
      folders = loadConfig(this.paths.config).orgSourceFolders;
    } catch {
      // no config file on disk (tests): the in-memory one stands
    }
    return folders[orgId.toLowerCase()];
  }

  /** The config as it is on disk now (`aom-runner org-folder` edits it without a restart); the in-memory one without a file. */
  /**
   * The shift limit in force (backlog #76, GWP-95). The server's workstation setting is the one source of truth:
   * a choice of the owner (`shiftLimit` a number or `unlimited`) replaces the configured value, takes effect for the
   * next shift start (running shifts are never stopped) and is saved for restarts. No choice (null: "Runner's own
   * value"), or an older server that sends none (undefined), leaves `config.json`'s `maxConcurrentShifts` as the
   * ceiling, under what the server allows. Until the server has answered once since this process started, the last
   * saved server value (else `config.json`) applies as the local fallback.
   */
  private applyShiftLimit(
    shiftLimit: ShiftLimitSetting | undefined,
    serverMax: number,
    wireSource?: string,
  ): void {
    if (shiftLimit === undefined || shiftLimit === null) {
      if (shiftLimit === null) clearServerLimit(this.serverLimitFile);
      this.limit = {
        max: Math.min(serverMax, this.freshConfig().maxConcurrentShifts),
        source: 'runner_config',
      };
    } else {
      try {
        saveServerLimit(this.serverLimitFile, { shiftLimit, maxConcurrentShifts: serverMax });
      } catch (err) {
        this.log.warn(`could not save the shift limit: ${String(err)}`);
      }
      const ceiling = shiftLimit === 'unlimited' ? UNLIMITED_SHIFTS : shiftLimit;
      const source: ShiftLimitSource =
        shiftLimitSourceOf(wireSource) ?? (serverMax < ceiling ? 'platform_cap' : 'workstation_setting');
      this.limit = { max: serverMax, source };
    }
  }

  /**
   * The limit this pairing's server granted (the machine-wide budget of several pairings is read from it, so it is not
   * reduced by that budget).
   */
  shiftLimit(): number {
    return this.limit.max;
  }

  /** The heartbeat's `load`: the shifts taking a slot, and the limit enforced now with its source (`shift-limit:2`). */
  shiftLoad(): { runningShifts: number; maxShifts: number; limitSource: ShiftLimitSource } {
    const eff = this.effectiveShiftLimit();
    return { runningShifts: this.supervisor.slotCount, maxShifts: eff.max, limitSource: eff.source };
  }

  /** What the supervisor enforces for the next start: the grant, or the machine budget when that is smaller. */
  effectiveShiftLimit(): ShiftCap {
    const shared = this.opts.sharedCap?.();
    return shared !== undefined && shared < this.limit.max
      ? { max: shared, source: 'pairing_budget' }
      : this.limit;
  }

  /** Closes the agent of the instance-CA fetch (a hand run's `serverCa`), if one was made. */
  private closeServerCaFetch?: () => Promise<void>;

  /** The attachment fetch for a hand run's instance CA: its own agent, with ServerHttp's own 120 s limit added. */
  private caServerFetch(pem: string): (url: string, init?: RequestInit) => Promise<Response> {
    const sf = serverFetch(pem);
    this.closeServerCaFetch = sf.close;
    return (u, i) => sf.fetch(u, { ...i, signal: AbortSignal.timeout(120_000) });
  }

  private freshConfig(): RunnerConfig {
    try {
      return loadConfig(this.paths.config);
    } catch {
      return this.opts.config;
    }
  }

  /**
   * Tells the server which organisation source folders are set here (valid or not, how many repositories) and which
   * folders it may offer in the picker. Local facts only; sent after `welcome`, after each re-scan and after `org.folder`.
   */
  async reportOrgFolders(): Promise<void> {
    try {
      const config = this.freshConfig();
      this.client.send('org.folders', {
        folders: await orgFolderStates(config, this.paths.root),
        candidates: orgFolderCandidates(config, this.paths.root),
      });
    } catch (err) {
      this.log.warn(`org folder report failed: ${String(err)}`);
    }
  }

  /**
   * `org.folder`: the app asks to set or clear the folder. The exact validation of `aom-runner org-folder set` decides;
   * a refusal is an answer (`ok:false` with the reason), the config.json is rewritten atomically (mode 0600) only on
   * success, then the new state is reported.
   */
  private async applyOrgFolder(p: {
    orgId: string;
    path: string | null;
  }): Promise<{ ok: boolean; error?: string }> {
    const changed = changeOrgFolder(this.freshConfig(), p.orgId, p.path, this.paths.root);
    if (!changed.ok) return { ok: false, error: changed.error };
    try {
      saveConfig(this.paths.config, changed.config);
    } catch (err) {
      return { ok: false, error: `could not write the Guildwise app config: ${String(err)}` };
    }
    this.opts.config.orgSourceFolders = changed.config.orgSourceFolders;
    await this.reportOrgFolders();
    return { ok: true };
  }

  /** True when no agent job and no chat is running: the moment it is safe to restart into a new version. */
  isIdle(): boolean {
    return (
      this.supervisor.size === 0 &&
      this.chat.size === 0 &&
      this.deployExec.inFlight() === 0 &&
      this.ciExec.inFlight() === 0
    );
  }

  /** Tells the server how this runner's self-update stands (best effort: dropped while offline, resent on welcome). */
  reportUpdate(): void {
    const u = this.opts.updateStatus?.();
    if (u) this.client.send('runner.update', u);
  }

  /** An error of the runner itself, sanitised, to the server (`runner.error`). Acked: kept in the outbox until delivered. */
  reportRunnerError(payload: import('./health/runner-error.ts').RunnerErrorPayload): void {
    this.client.send('runner.error', { ...payload });
  }

  private smokeStarted = false;
  /** What the server announced in its last `welcome` (`features`). */
  private serverFeatures = new Set<string>();
  /** The owner's disk limits from `welcome` / `disk.limits` (null: none; config or defaults apply). */
  private diskLimitsSetting: DiskLimitsWire | null = null;
  private diskGuardInstance: DiskGuard | undefined;
  /** Created on first use (the paths and the client exist by then). */
  private get diskGuard(): DiskGuard {
    this.diskGuardInstance ??= this.makeDiskGuard();
    return this.diskGuardInstance;
  }
  private makeDiskGuard(): DiskGuard {
    return new DiskGuard({
      root: this.paths.root,
      limits: () => this.diskLimits(),
      log: this.log,
      measure: () =>
        measureDiskUsage(this.paths.root, {
          docker: localRunDockerOff(this.authority.policy()).length === 0 ? defaultDockerCli() : null,
          toolRoot: this.opts.toolchainsRoot ?? toolchainsRoot(),
        }),
      onStatus: (s) => {
        if (this.client.isReady && this.serverFeatures.has(DISK_GUARD_FEATURE))
          this.client.send('disk.status', s);
      },
    });
  }
  private diskLimitsInvalidLogged = false;

  /**
   * The disk limits in force: the owner's workstation setting, else `config.json` (`diskWarnGb` / `diskStopGb`, read
   * fresh so an edit applies without a restart), else the defaults; each limit on its own. An invalid pair (stop at or
   * above warn) falls back to the defaults for both, logged once.
   */
  diskLimits(): ResolvedDiskLimits {
    const c = this.freshConfig();
    const set = this.diskLimitsSetting;
    const cfgWarn = c.diskWarnGb !== undefined ? c.diskWarnGb * GIB : null;
    const cfgStop = c.diskStopGb !== undefined ? c.diskStopGb * GIB : null;
    const warnBytes = set?.warnBytes ?? cfgWarn ?? DEFAULT_DISK_WARN_BYTES;
    const stopBytes = set?.stopBytes ?? cfgStop ?? DEFAULT_DISK_STOP_BYTES;
    const source =
      set && (set.warnBytes !== null || set.stopBytes !== null)
        ? 'workstation_setting'
        : cfgWarn !== null || cfgStop !== null
          ? 'runner_config'
          : 'default';
    const problem = validateDiskLimits(warnBytes, stopBytes);
    if (problem) {
      if (!this.diskLimitsInvalidLogged)
        this.log.warn(`disk limits not usable (${problem}); using the defaults`);
      this.diskLimitsInvalidLogged = true;
      return { warnBytes: DEFAULT_DISK_WARN_BYTES, stopBytes: DEFAULT_DISK_STOP_BYTES, source: 'default' };
    }
    this.diskLimitsInvalidLogged = false;
    return { warnBytes, stopBytes, source };
  }
  private readonly capabilities: CapabilityRegistry;
  private readonly packs: PackManager;

  /** Re-reads the organization vault's capabilities after a sync of that vault and reports them when they changed. */
  private indexCapabilities(vaultId: string): void {
    const v = this.vaults.vault(vaultId);
    if (!v || v.kind !== 'org' || v.projectId || v.storage === 'local') return;
    // no clone yet: nothing to index (an empty report would wipe what the server knows)
    if (!existsSync(join(this.vaults.dir(vaultId), '.git'))) return;
    const r = this.capabilities.index(vaultId, this.vaults.dir(vaultId));
    if (r.changed) this.reportCapabilities();
  }

  /** `capabilities.report`: metadata of the organization vault's capabilities, only to a server that announced the feature. */
  private reportCapabilities(): void {
    if (!this.serverFeatures.has(CAPABILITY_REGISTRY_FEATURE)) return;
    const last = this.capabilities.last();
    if (!last) return;
    this.client.send('capabilities.report', {
      vaultId: last.vaultId,
      items: last.items,
      issues: last.issues.slice(0, 100),
    });
  }

  /**
   * The role smoke test, once per process (so on every runner start, which includes the start after an update): each
   * role goes down its own handoff path with no call to Claude and the result goes to the server, which keeps a failed
   * role from being offered work here.
   */
  private async roleSmokeOnce(): Promise<void> {
    if (this.smokeStarted) return;
    if (!(this.opts.roleSmoke ?? !(this.opts.config.runtimes.mock?.enabled || process.env.VITEST))) return;
    this.smokeStarted = true;
    try {
      const results = await runRoleSmoke({
        paths: this.paths,
        ipc: this.ipc,
        ...(this.opts.roleSmokeRoles ? { roles: this.opts.roleSmokeRoles } : {}),
        ...(this.opts.roleSmokeAom ? { aom: this.opts.roleSmokeAom } : {}),
      });
      const failed = results.filter((r) => !r.ok);
      if (failed.length > 0)
        this.log.warn(
          `role smoke test failed for ${failed.map((f) => `${f.roleKey} (${f.detail ?? 'failed'})`).join('; ')}`,
        );
      else this.log.info(`role smoke test passed for ${results.length} role(s)`);
      this.client.send('role.smoke', { runnerVersion: RUNNER_VERSION, results });
    } catch (err) {
      this.smokeStarted = false; // try again at the next welcome
      this.log.warn(`role smoke test could not run: ${String(err)}`);
    }
  }

  /** Repair backups past their retention (30 days / 2 GB), with their anchor refs. Never throws; returns the ids removed. */
  async pruneRepairBackups(now = Date.now()): Promise<string[]> {
    try {
      const ids = await pruneBackups(this.paths.root, now);
      if (ids.length) this.log.info(`repair backups past their retention removed: ${ids.join(', ')}`);
      return ids;
    } catch (err) {
      this.log.warn(`could not prune the repair backups: ${String(err)}`);
      return [];
    }
  }

  async start(): Promise<void> {
    if (this.refusedReason) {
      // R21: connect only to report the refusal; if the server cannot be reached, end anyway (exit 78, no restart loop)
      this.log.error(`start-up refused: ${this.refusedReason}`);
      this.client.start();
      const t = setTimeout(() => this.fatalResolve?.(78), 60_000);
      t.unref();
      this.timers.push(t);
      return;
    }
    // GWP-743: agent sessions run at a lower CPU priority than the runner and its checks (decided once, before any session)
    configureSessionPriority(this.opts.config.sessionPriority ?? DEFAULT_SESSION_PRIORITY, {
      log: this.log,
    });
    this.adoptPolicySeal();
    this.adoptTreePins();
    // the first check of the tool folder after this start: sessions wait for it (never awaited here, the heartbeat runs)
    const firstGuard = this.guard();
    this.firstToolCheck = new FirstToolCheck(
      async () => {
        if (this.adopting) await this.adopting;
        for (const r of firstGuard.whole) await this.treePins.checked(r);
      },
      // GWP-928: the reading of the tool folder is the check's sign of progress (work shifts wait while it reads)
      { log: (m) => this.log.warn(m), progress: () => this.treePins.progress() },
    );
    try {
      this.maintenance().markStale();
    } catch (err) {
      this.log.warn(`could not check earlier benchmark runs: ${String(err).slice(0, 200)}`);
    }
    // a temporary clone of an earlier run (the runner stopped while reading a repository)
    try {
      this.repoInspector.sweep();
    } catch (err) {
      this.log.warn(`could not clear the repository inspection folder: ${String(err)}`);
    }
    // repair backups past their retention go at start too, not only before the next repair writes one
    if (!this.office) void this.pruneRepairBackups();
    // gate-fixes-3 (B1): writer entries of an earlier runner process are gone with its boxes
    try {
      clearToolchainWriters(this.opts.policyDir ?? policyDir());
    } catch (err) {
      this.log.warn(`could not clear the DevOps toolchain writer lock: ${String(err)}`);
    }
    {
      // tool-pin-lib: a trust step disappears once its folder verifies again (the owner ran it)
      const t = setInterval(() => this.recheckTreeSteps(), this.opts.treeRecheckMs ?? 60_000);
      t.unref();
      this.timers.push(t);
    }
    await writeShims(this.paths.bin);
    await this.ipc.start();
    await this.ipc.startSocket().catch((err) => this.log.warn(`IPC socket unavailable: ${String(err)}`));
    // Not gated on the mock runtime: e2e and demo runners fetch the browser as before.
    if (this.opts.pdfRepair ?? !process.env.VITEST) this.repairPdfRenderer();
    // GHSA-jg5c-8mvg-5wph: a vulnerable pnpm in the tool folder is replaced through the checked install
    if (this.opts.pnpmRepair ?? !process.env.VITEST) this.startPnpmRepair();
    // GWP-247: an installed runner without the pinned gh gets it in the background (sign-in retries it too)
    if (!process.env.VITEST)
      void ensurePrivateGh(this.paths.root, {}, (l) => this.log.info(l))
        .then((r) => {
          if (!r.ok) this.log.info(`GitHub sign-in tool not installed yet: ${r.detail}`);
        })
        .catch((err) => this.log.warn(`could not install GitHub's sign-in tool: ${String(err)}`));
    // GWP-41: sessions of an earlier process are gone first, then the sandbox leftovers of every clone, then the scan
    // (an empty .git/commondir would make the scan drop the clone)
    // GWP-748: the start-up sweep runs twice below; a process list it cannot read is warned about once per start
    let sweepWarned = false;
    const sweepDeps = {
      warn: (m: string) => {
        if (sweepWarned) return;
        sweepWarned = true;
        this.log.warn(m);
      },
    };
    if (!this.office)
      await sweepThenScan({
        repoRoots: this.opts.config.repoRoots,
        killOrphans: () =>
          killOrphanSessions(this.paths.root, liveBenchmarkLeases(this.paths).pids, sweepDeps),
        scan: () => this.scan(),
        log: this.log,
      });
    // gate-fixes-2 P1, before any writer starts: clones a session was running in when the runner stopped get untrusted
    // idle tips (R3-B1), then the one-time seeding of this version (D3)
    if (!this.office) {
      const store = tipStore();
      if (store) {
        // R3-B1: sessions an earlier runner process left running are killed first, so none writes after the recovery
        // a running review benchmark's own session is not an orphan (its lease names its process)
        const killed = killOrphanSessions(this.paths.root, liveBenchmarkLeases(this.paths).pids, sweepDeps);
        if (killed === null)
          this.log.warn('push records: orphaned agent sessions cannot be looked for on this platform');
        else if (killed > 0)
          this.log.warn(`killed ${killed} process(es) of agent sessions an earlier runner left`);
        await recoverActiveClones(store, (m) => this.log.warn(m)).catch((err) =>
          this.log.warn(`push records: recovery failed: ${String(err)}`),
        );
        // GWP-498: records an earlier version keyed by a worktree path of a clone without an origin move to the clone
        await rekeyWorktreeRecords(store, (m) => this.log.info(m));
        await seedOnce(
          store,
          this.catalog.map((r) => r.localPath),
          (m) => this.log.info(m),
        ).catch((err) => this.log.warn(`push records: seeding failed: ${String(err)}`));
      }
    }
    // copies of a main sign-in an earlier process saw signed out (or a crash left) go before any session starts
    await this.dropCopies('codex');
    await this.dropCopies('gemini');
    if (!realClaudeBlocked()) await this.dropCopies('claude');
    // copies of named accounts that were removed (by an earlier process or the terminal) go too; registered ones stay
    const info = (m: string) => this.log.info(m);
    sweepUnregisteredCopies('codex', this.paths.agents, (k) => this.codexAccounts.registered(k), info);
    sweepUnregisteredCopies('gemini', this.paths.agents, (k) => this.geminiAccounts.registered(k), info);
    sweepUnregisteredCopies('claude', this.paths.agents, (k) => this.claudeAccounts.registered(k), info);
    // reviewer runs left by a crash: their checkouts and tmp dirs are removed (a new run always starts fresh); the
    // folders a running review benchmark's lease names stay (the sweeps read the leases after listing their folder)
    await sweepReviewRuns(this.paths, this.prReviews.liveRunIds())
      .then(async (n) => {
        n += await sweepPrReviewAgents(this.paths, this.prReviews.liveRunIds());
        n += sweepCheckoutRoots(this.paths.root, () => liveBenchmarkLeases(this.paths).checkoutRoots);
        // agent folders of a card-review benchmark that was killed (its dead lease names them), before the lease goes
        n += await sweepDeadLeaseAgents(this.paths, () => new Set(this.sweepSkipAgentIds()));
        if (n) this.log.info(`review sweep: removed ${n} leftover reviewer run folder(s)`);
        sweepBenchmarkLeases(this.paths);
      })
      .catch((err) => this.log.warn(`review sweep failed: ${String(err)}`));
    // Backlog #81: temp content left by earlier shifts (and a crashed runner) goes before anything runs.
    await sweepAgentTmps(this.paths, () => this.sweepSkipAgentIds())
      .then((r) => {
        if (r.removed)
          this.log.info(`temp sweep: removed ${r.removed} entries of ${r.agents} agent temp dir(s)`);
      })
      .catch((err) => this.log.warn(`temp sweep failed: ${String(err)}`));
    // ... and the temp dirs of this runner's agents whose folder is gone (removed outside the runner)
    await removeOrphanAgentTmps(this.paths, () => this.sweepSkipAgentIds())
      .then((n) => {
        if (n) this.log.info(`temp sweep: removed ${n} temp dir(s) of agents that no longer exist`);
      })
      .catch((err) => this.log.warn(`temp sweep failed: ${String(err)}`));
    // check tmp dirs (and unit runs' test roots) a crashed runner left behind
    await removeStaleCheckTmps()
      .then((n) => {
        if (n) this.log.info(`temp sweep: removed ${n} check temp dir(s) left by an earlier runner`);
      })
      .catch((err) => this.log.warn(`check temp sweep failed: ${String(err)}`));
    // install caches of worktrees that are gone (`aom devops install`)
    await sweepInstallCaches(installCacheRoot(this.paths))
      .then((n) => {
        if (n) this.log.info(`install cache sweep: removed ${n} cache(s) of worktrees that no longer exist`);
      })
      .catch((err) => this.log.warn(`install cache sweep failed: ${String(err)}`));
    // session env files of a crashed runner: no token of an earlier process is live (the IPC registry is in memory)
    this.sweepSessionEnv('start');
    this.sweepSessionSettingsDirs('start');
    // kept CEO owner conversations nobody resumes any more, and per-turn dirs of a stopped runner (never at stop: a kept
    // conversation survives a restart)
    this.sweepCeoConversations('start');
    this.startScratchSweeps();
    this.supervisor.resumePersisted();
    // Office work only: no run environments, Docker, post-merge checkouts, vault clones, CI services, repository rescans
    // or git sign-in markers (the computer has no git, no files and no shell for agents).
    if (!this.office) await this.startCodeWork();
    // a workstation with no Claude sign-in at all reports main as not signed in, never as a trusted `ok`
    if (!this.office && !realClaudeBlocked()) this.claudeAccounts.refreshMainPresence();
    if (!this.office) this.prepareWriteChecks();
    this.client.start();
    // The write-limit probes run after the connection is started and never hold the hello: it carries what is known, the result
    // follows as a runtimes report.
    void this.refreshWriteLimits();
    this.approvals.start();
    this.sync.start(this.opts.syncIntervalMs);
    // Every minute: the sign-in state of the plugin MCP servers, and (while the Claude login is expired) the login probe.
    const m = setInterval(() => {
      this.reportMcpServers(false);
      this.sendInvolvementChoice();
      // office work only: no Claude Code, Codex or Gemini CLI here, so no login or usage to probe
      if (this.office) return;
      void this.probeAccountLogins();
      void this.probeAuth();
      void this.probeUsage();
      // a login made in a terminal or a limit that has reset: the registries notice and report it
      this.codexAccounts.poll();
      this.geminiAccounts.poll();
    }, this.opts.minuteMs ?? 60_000);
    m.unref();
    this.timers.push(m);
    if (!this.office) this.startGitWatch();
    this.writeStatus(false);
  }

  /**
   * The write checks of the runtime boxes (Codex, Gemini CLI, opencode) and the DevOps box: one at a time, after the first
   * status report (or a minute after the start when no server answers). A result that changes a status is reported.
   */
  private prepareWriteChecks(): void {
    const queue = this.opts.writeCheckQueue ?? writeCheckQueue;
    this.stopWriteCheckChanges = queue.onChange(() => void this.reportRuntimes());
    if (this.platform() === 'linux')
      this.devopsCheck = devopsWriteCheck({
        root: this.paths.root,
        accountHome: () => accountHome(),
        approvedFolders: () =>
          Object.values(this.authority.policy().devops.writeFolders ?? {}).flatMap((e) => e?.folders ?? []),
        ready: () => this.devopsCheckReady(),
        queue,
        ...(this.opts.devopsWriteProbe ? { probe: this.opts.devopsWriteProbe } : {}),
        log: (l) => this.log.warn(l.replace(/^WARN /, '')),
      });
    const t = setTimeout(() => this.openWriteChecks(), 60_000);
    t.unref();
    this.timers.push(t);
  }

  /** The bubblewrap version when the DevOps box starts here (and some runtime runs DevOps jobs), else null. */
  private devopsCheckReady(): string | null {
    if (this.opts.devopsBoxReady) return this.opts.devopsBoxReady();
    if (![...this.adapters.values()].some((a) => !!a.boxMissing)) return null;
    const bw = probeBwrap();
    if (!bw.ok || !bw.version) return null;
    return probeDevopsBoxStart(this.platform()).ok ? bw.version : null;
  }

  private openWriteChecks(): void {
    if (this.writeChecksOpened || this.office) return;
    this.writeChecksOpened = true;
    (this.opts.writeCheckQueue ?? writeCheckQueue).open();
    this.devopsCheck?.note();
  }

  private writeChecksOpened = false;
  private devopsCheck: ReturnType<typeof devopsWriteCheck>;
  private stopWriteCheckChanges: (() => void) | undefined;

  /** Office work only: the computer runs no code work (no git, no files, no shell, no sandbox, no DevOps). */
  private get office(): boolean {
    return this.opts.config.mode === 'office';
  }

  /** Test hook: which code-work services this process started (none in office mode). */
  readonly codeWorkStarted = { runs: false, vaults: false, ci: false, rescan: false, gitWatch: false };

  /** The start-up of everything a full (code) workstation runs: run environments, vaults, CI, the repository rescan. */
  private async startCodeWork(): Promise<void> {
    await this.runs
      .adopt()
      .catch((err) => this.log.warn(`could not re-adopt run environments: ${String(err)}`));
    this.runs.start();
    this.codeWorkStarted.runs = true;
    // images and containers a crashed post-merge image build left behind (only when Docker is allowed here)
    if (localRunDockerOff(this.authority.policy()).length === 0)
      void cleanupLeftovers(defaultDockerCli()).catch((err) =>
        this.log.warn(`post-merge image cleanup failed: ${String(err)}`),
      );
    // checkouts of post-merge runs a restart cut (a run expired on the server is never redelivered)
    void this.postMerge
      .sweepLeftCheckouts()
      .then((n) => {
        if (n > 0) this.log.info(`post-merge sweep: removed ${n} checkout(s) a restart left behind`);
      })
      .catch((err) => this.log.warn(`post-merge checkout sweep failed: ${String(err)}`));
    // checkouts of suite jobs a restart cut (their finished batches stay for the resume)
    try {
      const n = this.suiteJobs.sweepLeftCheckouts();
      if (n > 0) this.log.info(`suite job sweep: removed ${n} checkout(s) a restart left behind`);
    } catch (err) {
      this.log.warn(`suite job checkout sweep failed: ${String(err)}`);
    }
    this.vaults.start();
    this.codeWorkStarted.vaults = true;
    // what the organization vault clone already holds is known before the first sync of this process finishes
    for (const id of this.vaults.configured()) this.indexCapabilities(id);
    // CI services a crash left behind go before the first ci.run can arrive; every run waits for this sweep
    void this.ciExec.prepare();
    this.codeWorkStarted.ci = true;
    // low disk: read the free space every minute (warning once, hold new shifts below the stop limit)
    void this.diskGuard.tick();
    const dg = setInterval(() => void this.diskGuard.tick(), DISK_READ_INTERVAL_MS);
    dg.unref();
    this.timers.push(dg);
    const t = setInterval(() => void this.rescan(), this.opts.rescanMs ?? 600_000);
    t.unref();
    this.timers.push(t);
    this.codeWorkStarted.rescan = true;
  }

  /** `aom-runner git-connect` touches a marker file: report the new git status without waiting for the rescan. */
  private startGitWatch(): void {
    this.codeWorkStarted.gitWatch = true;
    const g = setInterval(() => {
      try {
        const m = statSync(recheckFile(this.paths.secrets)).mtimeMs;
        if (m > this.lastRecheck) {
          this.lastRecheck = m;
          void this.reportGit(false);
          void this.reportIntegrations(false);
          // a reviewer token was set or removed: tell the server whether each repository has one
          this.client.send('repos.report', {
            ...this.reposPayload(),
          });
          if (this.whatsapp.reload()) this.announceRelay();
        }
      } catch {
        // no marker yet
      }
    }, 10_000);
    g.unref();
    this.timers.push(g);
  }

  /** Tells the server which relay integrations this workstation serves (ids and kind only); replaces the previous set. */
  private announceRelay(): void {
    // Also with nothing to serve: the server then drops whatever an earlier announcement named.
    if (this.serverFeatures.has(RELAY_FEATURE))
      this.client.send('relay.serve', { integrations: this.relay.served() });
  }

  async stop(): Promise<void> {
    // First: a restart asked for before the stop must never be carried out after it.
    this.restartAfterReply.stop();
    for (const t of this.timers) clearInterval(t);
    this.stopWriteCheckChanges?.();
    this.preflight.stop();
    this.approvals.stop();
    if (this.refusedReason) {
      await this.client.stop();
      await this.closeServerCaFetch?.();
      return;
    }
    this.integrations.stop();
    this.sync.stop();
    this.vaults.stop();
    // Run environments keep running (they are re-adopted by the next process); only the bookkeeping ends.
    this.runs.shutdown();
    await this.supervisor.stopAll('manager');
    // a shift's own cleanup (temp dirs, scratch) may still be running; a stuck one must not hang the stop
    await Promise.race([
      this.supervisor.settledAll(),
      new Promise((r) => setTimeout(r, this.opts.exitGraceMs ?? 10_000).unref()),
    ]);
    await this.chat.cancelAll(TURN_DROPPED.stopped);
    await this.client.stop();
    // A verified install cannot be cancelled midway (it stages, then renames), so wait only the grace for it.
    this.pdfRepairRun?.abort.abort();
    if (this.pdfRepairRun)
      await Promise.race([
        this.pdfRepairRun.done,
        new Promise((r) => setTimeout(r, this.opts.exitGraceMs ?? 10_000).unref()),
      ]);
    await this.browser.closeAll().catch(() => undefined);
    await this.pdf.close();
    // the project graphs' query indexes (one worker thread each)
    await this.graph.stop().catch(() => undefined);
    await this.ipc.stop();
    await this.closeServerCaFetch?.();
    // every token is dead once the IPC server stopped; a shift whose cleanup outlived the grace leaves its file behind.
    // The sweep skips sessions still in the live-credential registry, so their dirs stay until the next start's sweep
    // (the registry is empty in a new process); their tokens are refused meanwhile, so the leftover files are harmless.
    this.sweepSessionEnv('stop');
    this.sweepSessionSettingsDirs('stop');
    this.writeStatus(false);
  }

  /** Agents the start-up temp sweeps skip: shifts about to be resumed and a running review benchmark's agents. */
  private sweepSkipAgentIds(): string[] {
    return [...this.supervisor.persistedAgentIds(), ...liveBenchmarkLeases(this.paths).agentIds];
  }

  /**
   * Per-session Claude settings of a crashed runner (GWP-49); sessions of this process, and those under an agent a
   * running review benchmark's lease names, are skipped.
   */
  private sweepSessionSettingsDirs(when: 'start' | 'stop'): void {
    try {
      // the leases are read once, at the first look, i.e. after the sweep listed the agents folder
      let leased: string[] | undefined;
      const leasedAgentDirs = (): string[] => {
        if (!leased)
          leased = [...liveBenchmarkLeases(this.paths).agentIds].map((id) => this.paths.agentDir(id) + sep);
        return leased;
      };
      const n = sweepSessionSettings(
        this.paths.agents,
        (dir) => isLiveSessionDir(dir) || leasedAgentDirs().some((a) => dir.startsWith(a)),
      );
      if (n) this.log.info(`session settings sweep (${when}): removed ${n} leftover session settings dir(s)`);
    } catch (err) {
      this.log.warn(`session settings sweep failed: ${(err as NodeJS.ErrnoException).code ?? 'error'}`);
    }
  }

  private sweepCeoConversations(when: 'start' | 'hourly'): void {
    try {
      const n = this.chat.sweepConversations(when);
      if (n) this.log.info(`ceo conversation sweep (${when}): removed ${n} dir(s)`);
    } catch (err) {
      this.log.warn(`ceo conversation sweep failed: ${(err as NodeJS.ErrnoException).code ?? String(err)}`);
    }
  }

  private sweepSessionEnv(when: 'start' | 'stop'): void {
    try {
      // a dir is `<session id>.<8 hex>`; one of a running review benchmark's runs stays. The leases are read at the first
      // look, after the sweep listed the folder (a benchmark names the run before the dir exists).
      let leased: ReadonlySet<string> | undefined;
      const leasedRuns = (): ReadonlySet<string> => {
        if (!leased) leased = liveBenchmarkLeases(this.paths).runIds;
        return leased;
      };
      const n = sweepSessionEnvFiles(
        this.paths.root,
        (name) => isLiveSessionEnv(name) || leasedRuns().has(name.slice(0, name.lastIndexOf('.'))),
      );
      if (n) this.log.info(`session env sweep (${when}): removed ${n} leftover session env dir(s)`);
    } catch (err) {
      this.log.warn(`session env sweep failed: ${(err as NodeJS.ErrnoException).code ?? 'error'}`);
    }
  }

  /** May the shared browser cache be used: the tool folder is one the runner trusts (the same rule runs use). */
  private sharedBrowsersUsable(root: string): boolean {
    return this.toolchains.resolve().readDirs.includes(root);
  }

  /** The tool folder's pinned Playwright Chromium, through env.ensure: the ensure lock, the recipe box and the tool folder pin. */
  private async ensurePinnedTool(toolId: string) {
    const none = '00000000-0000-4000-8000-000000000000';
    const report = await this.ensureEnv(
      EnvEnsurePayloadSchema.parse({
        requestId: uuidv7(),
        projectId: none,
        repos: [
          {
            repoId: none,
            name: 'no-repository',
            remoteUrlNormalized: 'none.invalid/no-repository',
            projectPath: '',
          },
        ],
        access: { allowInstall: true, allowDocker: false, sudo: false, allowedPaths: [] },
      }),
      { toolsOnly: true, onlyTools: [toolId], extraTools: [toolId] },
    );
    return report.tools.find((t) => t.stack !== 'repository');
  }

  /**
   * A vulnerable pnpm (12.0.0 to 12.9.x) in the tool folder is replaced at start, then retried hourly on its own timer
   * while it stays: through env.ensure (checksum-verified download, the ensure lock, the tool folder pin). The old pnpm
   * stays linked until the verified one is in place; a failure is warned once per reason.
   */
  private startPnpmRepair(): void {
    const warned = new Set<string>();
    let running = false;
    let timer: NodeJS.Timeout | undefined;
    const tick = async (): Promise<void> => {
      if (running) return;
      running = true;
      try {
        const still = await repairVulnerablePnpm({
          root: this.opts.toolchainsRoot ?? toolchainsRoot(),
          ensure: () => this.ensurePinnedTool('node-pnpm'),
          log: { info: (l) => this.log.info(l), warn: (l) => this.log.warn(l) },
          warned,
        });
        if (still && !timer) {
          timer = setInterval(() => void tick(), 60 * 60_000);
          timer.unref();
          this.timers.push(timer);
        } else if (!still && timer) {
          clearInterval(timer);
          timer = undefined;
        }
      } catch (err) {
        this.log.warn(`pnpm upgrade check failed: ${String(err)}`);
      } finally {
        running = false;
      }
    };
    void tick();
  }

  /** The verified PDF browser is installed in the background when missing; until then copies report 'unavailable'. */
  private repairPdfRenderer(): void {
    const abort = new AbortController();
    const done = (async () => {
      const st = await this.pdf.status();
      if (abort.signal.aborted) return;
      if (st.ready) {
        // installed by an older runner without DEPENDENCIES_VALIDATED: fill it in through env.ensure (no download,
        // the ensure lock, the tool folder pin at the end) before any Playwright launch can create it
        const c = runnerChromiumStatus({ root: this.opts.toolchainsRoot ?? toolchainsRoot() });
        if (!c.supported || !chromiumMarkersIncomplete(c.browsersPath, c.revision)) return;
        this.log.info('pdf renderer: completing the shared browser folder under the tool folder pin');
        const t = await (this.opts.pdfBrowserEnsure ?? (() => this.ensurePinnedTool(PLAYWRIGHT_TOOL_ID)))();
        if (abort.signal.aborted) return;
        if (!t || (t.status !== 'ok' && t.status !== 'installed'))
          this.log.warn(`pdf renderer: could not complete the browser folder: ${t?.detail ?? 'no report'}`);
        return;
      }
      if (st.reason === 'unpinned') {
        this.log.info(`pdf renderer: ${st.detail}${st.internal ? ` (${st.internal})` : ''}`);
        return;
      }
      if (st.reason === 'untrusted') {
        this.log.warn(`pdf renderer: ${st.detail}`);
        return;
      }
      if (!pdfRepairable(st)) return; // any other reason: never download
      this.log.info('pdf renderer: browser missing, installing the verified copy in the background');
      const t = await (this.opts.pdfBrowserEnsure ?? (() => this.ensurePinnedTool(PLAYWRIGHT_TOOL_ID)))();
      if (abort.signal.aborted) return;
      if (t && (t.status === 'ok' || t.status === 'installed'))
        this.log.info(`pdf renderer: browser ${t.status} (shared copy)`);
      else
        this.log.warn(
          `pdf renderer: background install failed: ${t?.detail ?? 'no report'} (run \`${cliHint('pdf-renderer install')}\` or Check again)`,
        );
    })().catch(() => {
      if (!abort.signal.aborted)
        this.log.warn(`pdf renderer: background install failed (run \`${cliHint('pdf-renderer install')}\`)`);
    });
    this.pdfRepairRun = { abort, done };
  }

  /** `aom runner status|logs` and the `runner.diagnostics` command: this workstation's status and logs, secrets masked. */
  private diagnostics(request: unknown): Promise<RunnerDiagnosticsResult> {
    return runnerDiagnostics(request, {
      paths: this.paths,
      version: RUNNER_VERSION,
      status: () => ({
        connected: this.connected,
        pid: process.pid,
        platform: process.platform,
        node: process.version,
        uptimeSeconds: Math.round(process.uptime()),
        activeShifts: this.supervisor.size,
        idle: this.isIdle(),
        repos: this.repos.length,
        outboxPending: this.outbox.count(),
        ceoFullPower: this.freshConfig().ceo.fullPower,
        ceoOwnerPermissions: this.freshConfig().ceo.ownerPermissions,
      }),
    });
  }

  /**
   * T2 (S4): a policy from before the seal is sealed once, at the first start of this version. The toolchains already
   * registered are pinned (they stay on PATH), the paired browsers re-sealed, and held items written before the seal
   * are refused so whoever asked asks again. Any other unsealed state is refused by the store (everything asks).
   */
  /**
   * quiet-approvals phase B: once, on the first start of this version, the tool folders already installed are pinned as
   * they are (like T2's one adoption); from then on only the runner's own installs re-pin them.
   */
  private adoptTreePins(): void {
    try {
      const g = this.guard();
      const f = this.treePins.read();
      if (f.version === 1) {
        // Decision 1: an older pin file keeps the bin pins of the user's own folders; the Guildwise folder gets one trust
        // step (never adopted silently: it may have changed before this version)
        this.treePins.upgradeV1(g);
        this.log.info(
          'the tool folder pins were upgraded; the Guildwise tool folder waits for one yes on this computer',
        );
        return;
      }
      if (f.version !== 0) return;
      const bins = g.legacy.flatMap((w) => [w, join(w, 'bin')]).filter((d) => existsSync(d));
      // review S1: the first read of the whole folder (seconds per GB) runs asynchronously; meanwhile its tools are pending
      // (off, no Desk step) and env.ensure waits for it. The pin itself then reads only the warmed cache.
      this.adopting = (async () => {
        // gate-fixes-3: a DevOps subroot is never adopted (only the owner's yes pins one)
        for (const r of runnerPinnable(g)) await this.treePins.warm(r);
        const pinned = this.treePins.pin(runnerPinnable(g), bins);
        if (pinned.length || bins.length)
          this.log.info(
            `pinned ${pinned.length + bins.length} tool folder(s) as they are (first start of this version)`,
          );
      })()
        .catch((err) => this.log.warn(`could not pin the tool folders: ${String(err)}`))
        .finally(() => {
          this.adopting = null;
          this.treePins.clearMemo();
        });
    } catch (err) {
      this.log.warn(`could not pin the tool folders: ${String(err)}`);
    }
  }

  /** The one-time adoption of the tool folders while it runs (review S1). */
  private adopting: Promise<void> | null = null;
  /** The first check of the tool folder after this start; sessions wait for it before they take their toolchains. */
  private firstToolCheck: FirstToolCheck | null = null;

  private maintenanceSvc: MaintenanceService | null = null;

  /** The maintenance permission's runner-side actions (the review benchmark with the main sign-in, the tool-folder restore). */
  private maintenance(): MaintenanceService {
    if (this.maintenanceSvc) return this.maintenanceSvc;
    const pdir = this.opts.policyDir ?? policyDir();
    const allowed = (orgId: string, kind: MaintenanceKind) =>
      this.authority.maintenanceAllowed?.(orgId, kind) === true;
    const logDeps = {
      logFile: join(this.paths.logs, 'devops-audit.jsonl'),
      send: (entries: DevopsAuditEntry[]) => {
        if (this.client.isReady) this.client.send('devops.audit', { entries });
      },
      features: () => this.serverFeatures,
    };
    const log = (e: MaintenanceLogEvent) => void logMaintenance(logDeps, e);
    const git = (cwd: string, args: string[]) =>
      new Promise<{ code: number; stdout: string }>((res) => {
        execFile(
          'git',
          ['-C', cwd, ...args],
          { timeout: 5 * 60_000, maxBuffer: 4 * 1024 * 1024 },
          (err, stdout) =>
            res({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout: String(stdout) }),
        );
      });
    const tcRoot = this.opts.toolchainsRoot ?? toolchainsRoot();
    const bins = () => {
      const g = this.guard();
      return [join(tcRoot, 'bin'), dirname(process.execPath)].filter(
        (d) => existsSync(d) && this.treePins.ok(d, g),
      );
    };
    const benchmark = new BenchmarkService({
      dataDir: this.paths.root,
      allowed,
      log,
      note: async (shiftId, note) => {
        const r = await this.rpc(shiftId, 'card.comment', { note });
        if (!r.ok) throw new Error(r.error);
      },
      repoOf: async (_orgId, remote) => {
        const r = await this.findRepo(remote);
        if (!r) return 'this repository is not served by this computer';
        if (devopsWrittenFolderOf(r.localPath))
          return 'this clone is in a folder DevOps writes, so it cannot run next to the main sign-in';
        return {
          localPath: r.localPath,
          name: r.remoteUrl.replace(/^.*[/:]([^/:]+\/[^/]+?)(\.git)?$/, '$1'),
        };
      },
      git,
      prepare: async (worktree) => {
        const r = await prepareWorktree({
          worktree,
          launch: (argv, key) =>
            this.runs.checkLaunch({
              key: `maintenance-prep-${key}`,
              worktree,
              argv,
              network: 'none',
            }) as never,
          platform: process.platform as Platform,
          trustLockfile: this.opts.config.prepTrustLockfile !== false,
        });
        return { ok: r.ok, note: r.ok ? '' : prepNote(r) };
      },
      spawn: (argv, o) =>
        nodeSpawn(argv[0] as string, argv.slice(1), {
          cwd: o.cwd,
          env: o.env,
          detached: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        }),
      kill: (pid, sig) => process.kill(-pid, sig),
      verifiedBins: bins,
      pnpm: () =>
        bins()
          .map((d) => join(d, 'pnpm'))
          .find((p) => existsSync(p)) ?? 'pnpm',
      secretValues: () => this.claudeAccounts.signInValues(),
      home: homedir(),
      pidCwd: (pid) => {
        try {
          return readlinkSync(`/proc/${pid}/cwd`);
        } catch {
          return null;
        }
      },
    });
    const points = new RestorePoints({
      policyDir: pdir,
      dataDir: this.paths.root,
      ...(this.opts.config.maintenanceRestoreMaxBytes
        ? { maxBytes: this.opts.config.maintenanceRestoreMaxBytes }
        : {}),
    });
    this.maintenanceSvc = new MaintenanceService({
      allowed,
      log,
      benchmark,
      points,
      busy: () =>
        outsideState().active > 0
          ? 'a DevOps run outside the box is active now; try again when it ends'
          : liveToolchainWriters(pdir).length > 0
            ? 'a tool install is writing the tool folders now; try again when it ends'
            : null,
      withNoWriter: (fn) => withNoToolchainWriter(pdir, fn),
      excludeOf: (folder) => this.treePins.excludeOf(folder),
      afterRestore: (folder) => {
        this.treePins.clearMemo();
        this.treePins.status(folder);
      },
    });
    return this.maintenanceSvc;
  }

  /** Before an approved outside run: the guarded tool folders it can write get a restore point (permission on only). */
  private recordMaintenancePoints(run: OutsideRunWrites): Promise<void> {
    const g = this.guard();
    const roots = [...g.whole, ...g.legacy];
    const real = (p: string) => {
      try {
        return realpathSync(p);
      } catch {
        return p;
      }
    };
    const writes = run.folders.map(real);
    const tcRoot = real(this.opts.toolchainsRoot ?? toolchainsRoot());
    const devopsDir = join(tcRoot, 'devops');
    const folders = roots
      .map(real)
      .filter((r) => writes.some((w) => w === r || w.startsWith(`${r}/`) || r.startsWith(`${w}/`)))
      .filter((r) => r !== tcRoot || !writes.every((w) => w.startsWith(`${devopsDir}/`) || w === devopsDir));
    if (writes.some((w) => w === devopsDir || w.startsWith(`${devopsDir}/`)) && existsSync(devopsDir))
      folders.push(devopsDir);
    return this.maintenance().recordOutsideRun({ ...run, folders });
  }

  /** tool-pin-lib: the guarded tool folders (the Guildwise folder whole, the user's own by their bin pins). */
  private guard(): GuardRoots {
    return guardRoots(homedir(), this.opts.toolchainsRoot ?? toolchainsRoot());
  }

  /** Open trust steps by root or bin folder -> the code they show. */
  private readonly treeSteps = new Map<string, string>();

  /**
   * A whole root's fresh verdict: ok clears its trust step; changed, unpinned or refused raises one (with the code bound to
   * exactly this content), unless an env.ensure in flight verified that root at its start (its tools are just off until
   * it pins, review B3); pending raises nothing (the folder is still being read).
   */
  private noteTreeStatus(root: string, st: RootStatus): void {
    if (st.state !== 'pending' && root === (this.opts.toolchainsRoot ?? toolchainsRoot()))
      this.firstToolCheck?.noteVerdict();
    if (st.state === 'ok' || st.state === 'absent') {
      this.clearTreeStep(root);
      return;
    }
    if (st.state === 'pending' || this.adopting) return;
    if (runningBefore()?.has(root)) return;
    // gate-fixes-3: a DevOps subroot raises a trust step only once it has a pin record (an unpinned one waits for
    // `toolchain approve`, which shows it with its entry)
    if (this.guard().subroots?.includes(root) && !this.treePins.read().roots[root]) {
      this.clearTreeStep(root);
      return;
    }
    const code = st.state === 'failed' ? refusedCode(root, st.reason ?? '') : st.hash;
    if (!code) return;
    this.raiseTreeStep(
      root,
      code,
      st.state === 'failed'
        ? `the Guildwise tool folder holds something that cannot be allowed (${st.reason ?? 'see the command'}): its tools are off`
        : "the Guildwise tool folder changed outside Guildwise's own installs: the helpers stopped using it",
    );
  }

  /** A pinned bin folder of the user's own tools that changed: one trust step for it. */
  private noteChangedBin(dir: string): void {
    const g = this.guard();
    if (!g.legacy.some((r) => underRoot(resolve(dir), resolve(r)))) return;
    const code = this.treePins.changedBin(dir);
    if (code) this.raiseTreeStep(dir, code, `the tool folder ${dir} changed: the helpers stopped using it`);
  }

  private raiseTreeStep(key: string, code: string, summary: string): void {
    const prev = this.treeSteps.get(key);
    if (prev === code) return;
    if (prev) this.approvals.clearStep(`toolchain.trust:${key}:${prev}`);
    this.treeSteps.set(key, code);
    this.log.warn(`${summary} (${key})`);
    this.approvals.needStep({
      key: `toolchain.trust:${key}:${code}`,
      kind: 'toolchain.trust',
      summary,
      verb: 'toolchain trust',
      args: [code],
    });
  }

  private clearTreeStep(key: string): void {
    const prev = this.treeSteps.get(key);
    if (!prev) return;
    this.treeSteps.delete(key);
    this.approvals.clearStep(`toolchain.trust:${key}:${prev}`);
  }

  /** Re-checks the folders with an open trust step (the owner may have run it): clears the steps that verify now. */
  private recheckTreeSteps(): void {
    if (!this.treeSteps.size) return;
    const g = this.guard();
    this.treePins.clearMemo();
    for (const key of [...this.treeSteps.keys()]) {
      if (g.whole.includes(key)) this.treePins.status(key);
      else if (this.treePins.ok(key, g)) this.clearTreeStep(key);
    }
  }

  /** review S2: why a helper started now lacks some tools (logged, and in its toolchain note). */
  private toolsOffNote(names: string[]): string | undefined {
    const g = this.guard();
    const inFlight = g.whole.some((r) => runningBefore()?.has(r));
    const why = inFlight
      ? 'an environment preparation is installing tools right now; they come back for sessions started after it ends'
      : this.adopting || g.whole.some((r) => this.treePins.status(r).state === 'pending')
        ? (this.firstToolCheck?.reason() ??
          'the Guildwise tool folder is still being checked after a start or an install')
        : "a tool folder changed outside Guildwise's own installs (the owner is asked on this computer)";
    this.log.info(`toolchains off for a new session (${names.join(', ')}): ${why}`);
    return `Not available right now: ${names.join(', ')} (${why}).`;
  }

  private adoptPolicySeal(): void {
    const auth = this.authority;
    if (!(auth instanceof FileAuthority)) return;
    try {
      const store = auth.store;
      const unsealedHeld = new HeldStore(store.dir).unsealed();
      const devices = new DeviceStore(store.dir);
      let trusted: ReturnType<DeviceStore['devices']> = [];
      try {
        const raw = JSON.parse(readFileSync(devices.devicesFile, 'utf8')) as { devices?: unknown };
        if (!('integrity' in raw)) trusted = DevicesFileSchema.parse(raw).devices;
      } catch {
        // no paired browser
      }
      const hashes = this.toolchains.persisted().map((e) => toolchainHash(e));
      // read before the key exists: afterwards an unsealed record is quarantined on read
      const toRefuse = this.approvals.list().filter((r) => unsealedHeld.includes(r.id));
      if (!store.adopt(hashes)) return;
      this.log.warn(
        `sealed the local approval settings (${store.file}); ${hashes.length} registered toolchain(s) stay approved`,
      );
      if (trusted.length) devices.writeDevices(trusted);
      for (const r of toRefuse) {
        this.refuseHeld(r, 'held before this version sealed the approval settings: ask again');
        new HeldStore(store.dir).remove(r.id);
      }
    } catch (err) {
      this.log.warn(
        `sealing the local approval settings failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private writeStatus(connected: boolean): void {
    this.connected = connected;
    try {
      writeFileSync(
        this.paths.status,
        JSON.stringify({
          pid: process.pid,
          connected,
          updatedAt: new Date().toISOString(),
          activeShifts: this.supervisor.size,
          repos: this.repos.length,
          outboxPending: this.outbox.count(),
          testServices: this.supervisor.testServices(),
          connection: this.client.state(),
          ...(this.policyKeyCreatedAt ? { policyKeyCreatedAt: this.policyKeyCreatedAt } : {}),
        }),
      );
    } catch {
      // status is advisory
    }
  }

  private async runtimeInfos(): Promise<RuntimeInfo[]> {
    const out: RuntimeInfo[] = [];
    for (const a of this.adapters.values()) {
      const c = await a.capabilities();
      out.push({
        id: c.runtime,
        version: c.version,
        available: c.available,
        capabilities: c.capabilities,
        ...(c.sandbox ? { sandbox: c.sandbox, sandboxReason: c.sandboxReason } : {}),
        ...(c.auth ? { auth: c.auth } : {}),
        ...(c.usage ? { usage: c.usage } : {}),
        ...(c.limitedUntil ? { limitedUntil: c.limitedUntil } : {}),
        ...(c.limitedLabel ? { limitedLabel: c.limitedLabel } : {}),
        ...(c.accounts ? { accounts: c.accounts } : {}),
        ...(c.providers ? { providers: c.providers } : {}),
        ...(c.keys ? { keys: c.keys } : {}),
        ...(c.privateEndpoints ? { privateEndpoints: c.privateEndpoints } : {}),
        ...(c.endpoints ? { endpoints: c.endpoints } : {}),
        ...(c.backends ? { backends: c.backends } : {}),
        ...(c.models ? { models: c.models } : {}),
        ...(c.authVia ? { authVia: c.authVia } : {}),
        ...(this.writeLimits.get(c.runtime) ?? {}),
      });
    }
    return out;
  }

  /** Sends `runtimes.report` when what the runtimes report (availability, sandbox, login) changed since the last one. */
  private async reportRuntimes(): Promise<void> {
    const runtimes = await this.runtimeInfos();
    const key = JSON.stringify(runtimes);
    const changed = this.lastRuntimes !== undefined && key !== this.lastRuntimes;
    this.lastRuntimes = key;
    const signIn = signInKeyOf(runtimes);
    const signInChanged = this.lastSignIn !== undefined && signIn !== this.lastSignIn;
    this.lastSignIn = signIn;
    if (changed) {
      this.client.send('runtimes.report', { runtimes });
      void this.reportIntegrations(false);
    }
    // an AI sign-in, sign-out or account change: Settings shows the new AI sign-in check within seconds
    if (signInChanged) this.preflight.recheck('ai-sign-in');
  }

  /**
   * The agents' private copies of a main sign-in that is gone (`login-copies.ts`): removed under the login's locks, after one
   * more look under them. With a main sign-in there nothing is removed. Never throws.
   */
  async dropCopies(runtime: CopyRuntime): Promise<number> {
    let mainFile: string | undefined;
    let locks: string[];
    if (runtime === 'claude') {
      const main = this.claudeAccounts.main;
      if (!main?.usesSharedLogin()) return 0;
      mainFile = main.canonicalFile();
      locks = [join(this.paths.root, 'claude-credentials.lock')];
    } else {
      const reg = runtime === 'codex' ? this.codexAccounts : this.geminiAccounts;
      const folder = reg.main.folder;
      mainFile = runtime === 'codex' ? join(folder, 'auth.json') : folder;
      locks = reg.def.lockFiles(folder);
    }
    if (!mainFile) return 0;
    return dropSignedOutCopies(runtime, {
      mainFile,
      locks,
      agentsRoot: this.paths.agents,
      log: (m) => this.log.info(m),
    });
  }

  /**
   * A credentials file of an account changed (someone signed in from a terminal: `claude-work`, then `/login`) while the
   * account was `none` or `expired`: probe it at once, so work resumes within a minute instead of after the next 3-minute probe.
   */
  private async probeAccountLogins(): Promise<void> {
    const a = this.adapters.get('claude-code');
    if (!(a instanceof ClaudeCodeAdapter)) return;
    // main signed in or out (a credentials file, a token or an apiKeyHelper came or went): reported with the next runtimes report
    if (!realClaudeBlocked()) {
      this.claudeAccounts.refreshMainPresence();
      // the main login signed out in a terminal: the agents' copies of it go now
      await this.dropCopies('claude');
    }
    for (const account of this.claudeAccounts.poll()) {
      this.lastAuthProbe.set(account.key, Date.now());
      await a.probeLogin(account.key);
    }
    // main signed in again (maybe to another Claude account) while usage-limited: check usage now, not at the old reset time
    if (this.mainRecheck) return;
    this.mainRecheck = true;
    try {
      await recheckMainUsage(
        this.claudeAccounts,
        () => {
          this.lastUsageProbe.set(MAIN_ACCOUNT, Date.now());
          return a.probeUsage(MAIN_ACCOUNT);
        },
        this.log,
      );
    } finally {
      this.mainRecheck = false;
    }
  }

  /**
   * While an account's Claude login is expired: every 3 minutes a cheap probe (`claude auth status`, then one minimal call)
   * in that account's own environment; when it works the account is reported usable again and the server resumes
   * dispatching to it and clears its notice. Accounts are probed independently.
   */
  private async probeAuth(): Promise<void> {
    const a = this.adapters.get('claude-code');
    if (!(a instanceof ClaudeCodeAdapter)) return;
    for (const account of this.claudeAccounts.list()) {
      if (account.auth.state !== 'expired') continue;
      const last = this.lastAuthProbe.get(account.key) ?? 0;
      if (Date.now() - last < (this.opts.authProbeMs ?? 180_000)) continue;
      this.lastAuthProbe.set(account.key, Date.now());
      await a.probeLogin(account.key);
    }
  }

  /**
   * While an account's usage limit is in force: once its reset time has passed, a cheap probe (one minimal call) in that
   * account's environment; when it works the account is usable again and the server resumes dispatching to it; when the
   * limit is still there the new reset time extends the pause. A probe that could not tell is retried after 3 minutes.
   */
  private async probeUsage(): Promise<void> {
    const a = this.adapters.get('claude-code');
    if (!(a instanceof ClaudeCodeAdapter)) return;
    for (const account of this.claudeAccounts.list()) {
      const until = account.usage.limitedUntilMs;
      if (account.usage.state !== 'limited' || until === undefined || Date.now() < until) continue;
      const last = this.lastUsageProbe.get(account.key) ?? 0;
      // the first probe after a (new) reset time is never throttled; only a retry after "could not tell" waits
      if (last >= until && Date.now() - last < (this.opts.usageProbeMs ?? 180_000)) continue;
      this.lastUsageProbe.set(account.key, Date.now());
      await a.probeUsage(account.key);
    }
  }

  /**
   * "Make main" (`provider.account.promote`): a named account and the main account swap places. A login scope swaps the login
   * folders in this pairing's config; a key scope opens both sealed keys and seals them again under their new names with this
   * runner's own key. Claude Code swaps the model login of `~/.claude` and a named folder account (token accounts and a token
   * or key as main cannot be swapped).
   */
  private promoteLogFile(): string {
    return join(this.paths.root, 'promote-applied.json');
  }

  /** The answers to the "Make main" commands already applied here, by command nonce (the last 50). */
  private promoteLog(): Record<string, ProviderAccountPromoteResult> {
    try {
      const j = JSON.parse(readFileSync(this.promoteLogFile(), 'utf8')) as unknown;
      return j && typeof j === 'object' ? (j as Record<string, ProviderAccountPromoteResult>) : {};
    } catch {
      return {};
    }
  }

  /**
   * One "Make main" per command nonce: a command delivered twice (a lost answer, a reconnect) gets its first answer back and does
   * not swap the accounts again. The answer is remembered before it is reported.
   */
  private async promoteOnce(
    scope: string,
    key: string,
    nonce: string | undefined,
  ): Promise<ProviderAccountPromoteResult> {
    const id = nonce ? `${scope}/${key}/${nonce}` : undefined;
    const log = this.promoteLog();
    if (id && Object.hasOwn(log, id)) return log[id] as ProviderAccountPromoteResult;
    const r = await this.promoteAccount(scope, key);
    if (id) {
      const entries = Object.entries({ ...log, [id]: r }).slice(-50);
      try {
        mkdirSync(this.paths.root, { recursive: true });
        const tmp = `${this.promoteLogFile()}.${process.pid}.tmp`;
        writeFileSync(tmp, JSON.stringify(Object.fromEntries(entries)), { mode: 0o600 });
        renameSync(tmp, this.promoteLogFile());
      } catch (err) {
        this.log.warn(`could not remember the Make main answer: ${err instanceof Error ? err.message : err}`);
      }
    }
    return r;
  }

  private async promoteAccount(scope: string, key: string): Promise<ProviderAccountPromoteResult> {
    if (scope === 'codex' || scope === 'gemini') {
      const reg = scope === 'codex' ? this.codexAccounts : this.geminiAccounts;
      if (!reg.get(key) || key === 'main')
        return { ok: false, error: `there is no account ${key} on this computer` };
      this.rememberAccountFolders();
      const r = swapMainLoginAccount(this.paths.config, reg.def, key, homedir(), reg.main.folder);
      reg.refresh();
      this.rememberAccountFolders();
      return r.ok ? { ok: true } : { ok: false, error: r.error };
    }
    if (isKeyScope(scope)) return this.providers.promote(scope, key);
    if (scope === 'claude-code') {
      this.rememberAccountFolders();
      const r = await swapClaudeMain(key, {
        home: homedir(),
        root: this.paths.root,
        registry: this.claudeAccounts,
        machineScopeAllowed:
          this.freshConfig().integrations.machineScopeFromWeb === 'primary' &&
          (this.opts.isPrimaryPairing?.() ?? true),
        busy: () => this.supervisor.size > 0 || this.chat.size > 0,
        mainAuthMode: () => this.claudeAccounts.main.credential().authMode,
      });
      this.rememberAccountFolders();
      return r;
    }
    return { ok: false, error: `no accounts for ${scope}` };
  }

  /** Records every account folder config.json names now (around an account write). Never throws. */
  private rememberAccountFolders(): void {
    try {
      this.signInMemory.record(configSignInFolders(this.freshConfig(), homedir()));
    } catch {
      // the registries record what they read as well
    }
  }

  /** The instructions note for granted plugin MCP servers that are not signed in on this workstation. */
  private mcpSignInNote(granted: readonly string[] | undefined): string {
    if (!granted?.length) return '';
    try {
      const servers = (this.opts.mcpDiscover ?? (() => discoverPluginMcpServers()))();
      return mcpSignInNote(servers, granted, (this.opts.mcpAuth ?? mcpAuthStates)(), hostname());
    } catch {
      return '';
    }
  }

  private async buildHello(): Promise<Record<string, unknown>> {
    const proof = this.opts.releaseProof?.() ?? null;
    const built = this.opts.installedBuild?.() ?? null;
    const build = built
      ? {
          build: {
            sha8: built.sha256.slice(0, 8).toLowerCase(),
            ...(built.stamp ? { stamp: built.stamp } : {}),
          },
        }
      : {};
    if (this.refusedReason)
      // R21: a refused runner connects only to say why; it reports nothing else and runs nothing
      return {
        runnerVersion: RUNNER_VERSION,
        protocol: 1,
        platform: platform(),
        hostname: hostname(),
        runtimes: [],
        repos: [],
        vaults: [],
        activeShifts: [],
        outboxPending: 0,
        startupRefused: this.refusedReason.slice(0, 300),
        ...(proof ? { release: proof } : {}),
        ...build,
      };
    await this.scan();
    this.refreshCli();
    const cli = this.localCliText();
    const shortCli = this.localShortCli();
    return {
      ...(proof ? { release: proof } : {}),
      ...build,
      // always sent (true or false): the server then knows grants are held locally (W7 `localAuthority`)
      setupPending: setupPending(this.authority.policy()),
      // easy-runner-setup: how this runner's copy-paste commands start (the full form, and the short command when it
      // is in place), and its approvals page (or why it did not start)
      local: {
        ...(cli ? { cli } : {}),
        ...(shortCli ? { shortCli } : {}),
        ...(this.windowState?.port && !this.windowState.error ? { windowPort: this.windowState.port } : {}),
        ...(this.windowState?.error ? { windowError: this.windowState.error.slice(0, 200) } : {}),
      },
      runnerVersion: RUNNER_VERSION,
      protocol: 1,
      platform: platform(),
      hostname: hostname(),
      runtimes: await this.runtimeInfos().then((r) => {
        this.lastRuntimes = JSON.stringify(r);
        this.lastSignIn = signInKeyOf(r);
        // the first status report is built: the write checks of the boxes may run now, in the background
        this.openWriteChecks();
        return r;
      }),
      ...this.reposPayload(),
      vaults: await this.vaults.report(),
      activeShifts: this.supervisor.activeShifts(),
      heldShifts: this.approvals.heldShiftIds(),
      activeChats: this.chat.activeIds(),
      // "Runner's own value" on the Workstations page: config.json as it is now, not the limit in force
      maxConcurrentShifts: this.freshConfig().maxConcurrentShifts,
      sudoKey: this.keys.publicKey,
      // Run a branch needs process groups and /proc or ps: not on native Windows. Test environments for cards (`runs:3`) are
      // for real testers: the mock runtime (CI, demos) runs no tests, so its cards keep the plain test step.
      capabilities: [
        // Office work only: no run environments, and the server is told this computer takes no code work.
        ...(this.opts.config.mode === 'office' ? [OFFICE_ONLY_CAPABILITY] : []),
        ...(platform() === 'win32' || this.opts.config.mode === 'office'
          ? []
          : this.opts.config.runtimes.mock?.enabled
            ? ['runs:1', 'runs:2']
            : ['runs:1', 'runs:2', 'runs:3']),
        'ceo:1',
        DEVOPS_STATE_CAPABILITY,
        STORAGE_CAPABILITY,
        APP_INTEGRATIONS_CAPABILITY,
        POST_AS_CAPABILITY,
        POST_AS_V2_CAPABILITY,
        SIGN_OFF_CAPABILITY,
        TRACKER_POST_AS_CAPABILITY,
        STORAGE_DELETE_CAPABILITY,
        SHIFT_LIMIT_CAPABILITY,
        REJECT_LIMIT_CAPABILITY,
        SHIFT_LIMIT_REPORT_CAPABILITY,
        DISK_GUARD_CAPABILITY,
        HOUSEKEEPING_CAPABILITY,
        HELD_DENY_CAPABILITY,
        QUESTION_CONTINUE_CAPABILITY,
        CONSULT_CHAIN_CAPABILITY,
        READONLY_DESIGN_CAPABILITY,
        STACK_CAPABILITY,
        DESIGN_REVIEW_CAPABILITY,
        RELEASE_FACTS_CAPABILITY,
        PR_LIST_CAPABILITY,
        PR_LIST_CAPABILITY_2,
        COMMIT_STATUS_CAPABILITY,
        PR_REVIEW_CAPABILITY,
        PROJECT_PLAN_CAPABILITY,
        APP_DRAFT_CAPABILITY,
        PR_REVIEW_PAIR_CAPABILITY,
        PR_REVIEW_FOLLOWUP_CAPABILITY,
        PR_REVIEW_RANGE_CAPABILITY,
        PR_REVIEW_INTENT_CAPABILITY,
        PR_REVIEW_SETTINGS_CAPABILITY,
        PR_NOTICE_CAPABILITY,
        REPLAY_CAPABILITY,
        RELEASE_SHIP_CAPABILITY,
        LOCAL_REPO_CAPABILITY,
        BOOTSTRAP_CAPABILITY,
        COPY_ADDRESS_CAPABILITY,
        RELEASE_REF_CLEANUP_CAPABILITY,
        // The runner runs the project's confirmed checks (lint, format, typecheck) at `aom handoff`
        CHECKS_CAPABILITY,
        CHECKS_POLICY_CAPABILITY,
        RELEASE_DOCS_PREP_CAPABILITY,
        RELEASE_DOCS_PREP_CHANGELOG_CAPABILITY,
        RELEASE_DOCS_PREP_GUIDE_PATH_CAPABILITY,
        RELEASE_DOCS_PREP_WRITER_TASKS_CAPABILITY,
        // Release prep step 'assistant-pack': regenerates the assistant knowledge pack after the Help articles
        RELEASE_DOCS_PREP_ASSISTANT_PACK_CAPABILITY,
        RELEASE_PUBLISH_CAPABILITY,
        RUNNER_PIN_CAPABILITY,
        RUNNER_UPDATE_CHECK_CAPABILITY,
        // Sends the doctor's records (`preflight.report`) and answers `preflight.check` (Settings "Is everything working?")
        PREFLIGHT_CAPABILITY,
        PREFLIGHT_REQUEST_CAPABILITY,
        DELIVERY_CAPABILITY,
        // Keeps delivery/ci/ out of the recipe bundle and answers `ci.inspect` / `ci.write` (CI checks per repository)
        CI_CHECKS_CAPABILITY,
        // Reads CI configuration files at the tip of a working branch, read-only, for an import of CI checks
        CI_IMPORT_CAPABILITY,
        // Runs a repository's approved CI checks on a commit (`ci.run`): Linux only, bubblewrap is the only CI sandbox
        // ...and answers `ci.log.fetch` (the full masked log of one CI job, for the browser)
        ...(platform() === 'linux'
          ? [CI_RUN_CAPABILITY, CI_RUN_STARTED_CAPABILITY, CI_LOG_FETCH_CAPABILITY]
          : []),
        // Runs the full unit suites of a repository after a merge (`postmerge.run`) in the check sandbox
        POST_MERGE_UNITS_CAPABILITY,
        // Runs an agent's named test files of its card in the merge-check service (`testrun.request`)
        AGENT_TEST_RUN_CAPABILITY,
        // Runs merge-check jobs in this computer's merge-check service (`mergecheck.run`) and lands a tested chain in one
        // push (`mergecheck.land`); only where the service is installed (its socket exists)
        ...(platform() === 'linux' && existsSync(mergeCheckSocket(this.paths.root))
          ? [MERGE_CHECK_CAPABILITY, MERGE_CHECK_LAND_CAPABILITY]
          : []),
        // Runs a regression's whole end-to-end suite in batches (`suite.run`) in a test copy, Linux and macOS (run-step sandbox)
        ...(platform() === 'linux' || platform() === 'darwin'
          ? [SUITE_JOB_CAPABILITY, SUITE_JOB_SCOPE_CAPABILITY]
          : []),
        // ...and builds the images a merge touched (no push, no tag) on the runner's own Docker daemon
        POST_MERGE_IMAGES_CAPABILITY,
        // Reads the tip of a working branch, or checks a commit, for a deploy request
        DEPLOY_COMMIT_PROBE_CAPABILITY,
        // Reads a repository (a git address or a clone on this computer) and says what it is built with: read-only
        REPO_INSPECT_CAPABILITY,
        // ...and answers the submodule commits a commit pins (the CI gate checks each repository going into a deploy)
        DEPLOY_COMMIT_PROBE_SUBMODULES_CAPABILITY,
        // Guided deploy setup: `deploy.probe` and `recipe.write` (docs/design/deploy-run-ux-design.md section 6)
        DEPLOY_SETUP_CAPABILITY,
        // Finds stacks from container labels and home folders, reports where it looked, new update methods, key forget on remove
        DEPLOY_SETUP_V2_CAPABILITY,
        // Apps that run directly on the machine (systemd, pm2, a command): probe and release scripts
        DEPLOY_DIRECT_CAPABILITY,
        // The project's own deploy script from the vault: checked against its pinned hash right before a deploy
        DEPLOY_OWN_SCRIPT_CAPABILITY,
        RECIPE_FILES_CAPABILITY,
        // Guided connect, dedicated deploy keys and server preparation (design v2)
        ...(platform() === 'win32'
          ? []
          : [DEPLOY_CONNECT_CAPABILITY, DEPLOY_MOVE_CAPABILITY, SEAL_AAD_CAPABILITY]),
        // "Scan with DevOps": `aom setup propose` and a read-only scan brief (docs/design/deploy-run-ux-design.md section 5).
        SETUP_SCAN_CAPABILITY,
        LOCAL_VAULT_CAPABILITY,
        VAULT_REMOVE_CAPABILITY,
        CLAUDE_ACCOUNTS_CAPABILITY,
        // Named accounts of Codex, the Gemini CLI and the provider keys; "Make main" (`provider.account.promote`).
        PROVIDER_ACCOUNTS_CAPABILITY,
        // Asks the server before it hands a pack script to an agent that is gated on pack scripts (`pack.script.gate`).
        PACK_SCRIPT_GATE_CAPABILITY,
        // "Make main" for Claude Code: a named folder account and the main login swap places.
        CLAUDE_MAIN_SWAP_CAPABILITY,
        // A chat about a project's card runs on the account the project chose (`chat.start.account`).
        CHAT_ACCOUNTS_CAPABILITY,
        // An @mention may edit and run commands in the card's folder when the server granted it (`chat.start.mentionWork`).
        MENTION_WORK_CAPABILITY,
        // Runs the turns of discovery and boardroom sessions (`chat.start.session`) and indexes the capability registry.
        SESSION_TURNS_CAPABILITY,
        // The tool manager: trusted list, organization policy and one Desk request per tool (`tool.request`, `tools.report`).
        TOOL_MANAGER_CAPABILITY,
        // A session turn may call the `aom session ...` verbs (the facilitator's questions, notes, proposals and drafts).
        SESSION_VERBS_CAPABILITY,
        // A boardroom turn may call the `aom board ...` verbs (whiteboard notes, the Chair's speaker choice, the minutes).
        BOARD_VERBS_CAPABILITY,
        // The direct-model runtime (Vercel AI SDK, provider keys kept here): session turns and chats on OpenAI, Gemini, Anthropic's API or an OpenAI-compatible endpoint.
        DIRECT_MODEL_CAPABILITY,
        // An organization key beside the workstation's own, Claude Code backends (Bedrock, Vertex, gateways) and re-sealing the organization key.
        PROVIDER_KEYS_CAPABILITY,
        // Provider and backend credentials bound to their purpose (`h2` with associated data), organization key generations,
        // and re-sealing only on an approval made in the admin's browser.
        PROVIDER_KEYS_BOUND_CAPABILITY,
        // The workstation owner's private-endpoint allow-list (`provider.endpoints.set`).
        PRIVATE_ENDPOINTS_CAPABILITY,
        // Capability packs: git import pinned to a commit, hash-checked before use (`packs.sync`, `pack.check`, `packs.report`).
        PACKS_CAPABILITY,
        // Authored and private packs, deploy keys and tokens for private git packs, member opt-in, reads for the editor and for hiring.
        PACK_AUTHORING_CAPABILITY,
        // A pack's deploy key or token is opened only bound to the pack and the host of its git URL, and used for no other host.
        PACK_CREDENTIALS_BOUND_CAPABILITY,
        // The local opt-in (`aom-runner ceo full-power on`), read fresh: the server shows "Full power is off" without it.
        ...(this.freshConfig().ceo.fullPower ? [CEO_FULL_POWER_CAPABILITY] : []),
        // Logs and status of this workstation for the CEO (`runner.diagnostics`, `aom runner logs|status`).
        CEO_DIAGNOSTICS_CAPABILITY,
        // Every tool call of a chat turn is reported (`chat.activity`) before its result: a cut-off turn can be retried.
        CHAT_ACTIVITY_CAPABILITY,
        // GWP-600: a woken CEO shift can read in the runner's read box here (narrower than full power; no local opt-in)
        ...(this.ceoReadBoxReady() ? [CEO_READ_BOX_CAPABILITY] : []),
      ],
      maxRunEnvironments: this.freshConfig().maxRunEnvironments,
      integrationsVersion: INTEGRATIONS_VERSION,
    };
  }

  /** GWP-600: some runtime here can start the CEO read box now (its own check; any error counts as no). */
  private ceoReadBoxReady(): boolean {
    for (const a of this.adapters.values()) {
      try {
        if (a.ceoReadBoxMissing && a.ceoReadBoxMissing() === null) return true;
      } catch {
        // a failing check is a missing box
      }
    }
    return false;
  }

  private async rescan(): Promise<void> {
    await this.scan();
    this.client.send('repos.report', {
      ...this.reposPayload(),
    });
    // A re-probe may change a runtime (bubblewrap installed, claude upgraded): tell the server when it did.
    await this.refreshWriteLimits(false);
    // a new bubblewrap: the DevOps box is checked again (the runtimes note their versions in their status)
    if (this.writeChecksOpened) this.devopsCheck?.note();
    await this.reportRuntimes();
    await this.reportGit(false);
    await this.reportIntegrations(false);
    await this.reportOrgFolders();
    this.reportMcpServers(false);
    this.reportToolchains(false);
  }

  /**
   * Tells the server which MCP servers the installed, enabled Claude Code plugins of this machine offer (name, plugin,
   * transport, host name; never an environment value, header, token or argument). On `welcome` and when it changed.
   */
  private reportMcpServers(force: boolean): void {
    if (!(this.opts.mcpReport ?? !(this.opts.config.runtimes.mock?.enabled || process.env.VITEST))) return;
    try {
      const report = reportOf(
        (this.opts.mcpDiscover ?? (() => discoverPluginMcpServers()))(),
        (this.opts.mcpAuth ?? mcpAuthStates)(),
      );
      const key = JSON.stringify(report);
      if (!force && key === this.lastMcp) return;
      this.lastMcp = key;
      this.client.send('mcp.servers', { servers: report });
      void this.reportIntegrations(false);
    } catch (err) {
      this.log.warn(`plugin MCP server discovery failed: ${String(err)}`);
    }
  }

  /**
   * Tells the server which toolchains the sandboxed agents have (detected, configured, registered by the DevOps engineer):
   * names, folders and variable names, never a value. On `welcome`, when it changed and after `aom toolchain add|remove`.
   */
  private reportToolchains(force: boolean): void {
    if (!(this.opts.mcpReport ?? !(this.opts.config.runtimes.mock?.enabled || process.env.VITEST))) return;
    try {
      const report = this.toolchains
        .list()
        .slice(0, 64)
        .map((e) => ({
          name: e.name.slice(0, 80),
          source: e.source,
          ...(e.version ? { version: e.version.slice(0, 200) } : {}),
          binDirs: e.binDirs.slice(0, 8),
          readDirs: e.readDirs.slice(0, 16),
          envKeys: Object.keys(e.env).slice(0, 16),
          ...(e.addedAt ? { addedAt: e.addedAt } : {}),
          ...(e.addedBy ? { addedBy: e.addedBy } : {}),
        }));
      const key = JSON.stringify(report);
      if (!force && key === this.lastToolchains) return;
      this.lastToolchains = key;
      this.client.send('toolchains.report', { toolchains: report });
    } catch (err) {
      this.log.warn(`toolchain report failed: ${String(err)}`);
    }
  }

  /** Tells the server whether Jira is connected on this workstation and whether Jira accepts the saved credentials. */
  private async reportJira(force: boolean): Promise<void> {
    try {
      const status = await (this.external.jira?.checkStatus() ??
        Promise.resolve({ state: 'not_connected' as const }));
      const key = JSON.stringify(status);
      if (!force && key === this.lastJira) return;
      this.lastJira = key;
      this.client.send('jira.report', { status });
    } catch (err) {
      this.log.warn(`jira status check failed: ${String(err)}`);
    }
  }

  /** Tells the server which git providers this workstation is connected to (facts only, never a token). */
  private async reportGit(force: boolean): Promise<void> {
    if (!(this.opts.gitReport ?? !(this.opts.config.runtimes.mock?.enabled || process.env.VITEST))) return;
    void this.reportJira(force);
    try {
      const hosts: Partial<Record<'github' | 'gitlab', string[]>> = {};
      for (const r of this.repos) {
        const p = forgeForUrl(this.forgeEnv, r.remoteUrl);
        if (p && (p.repo.kind === 'github' || p.repo.kind === 'gitlab')) {
          const list = hosts[p.repo.kind] ?? [];
          if (!list.includes(p.repo.host)) list.push(p.repo.host);
          hosts[p.repo.kind] = list;
        }
      }
      const access = fileAccessStore(this.paths.root).read();
      const connections = (await gitConnections(this.forgeEnv, hosts)).map((c) => {
        const facts = c.provider === 'github' ? accessFacts(access, c.host) : undefined;
        return facts ? { ...c, access: facts } : c;
      });
      const statusTokens = (this.forgeEnv.statusTokens?.list() ?? []).map((t) => t.key).sort();
      const key = JSON.stringify([connections.map(({ checkedAt: _c, ...c }) => c), statusTokens]);
      if (!force && key === this.lastGit) return;
      const changed = this.lastGit !== undefined && key !== this.lastGit;
      this.lastGit = key;
      this.client.send('git.report', { connections, statusTokens });
      // a code host signed in or out, or its access changed: Settings shows the new code host check within seconds
      if (changed) this.preflight.recheck('git-host');
    } catch (err) {
      this.log.warn(`git status check failed: ${String(err)}`);
    }
  }

  /** The repository picker: the user's repositories on a connected provider (the answer holds no credential). */
  private async listForgeRepos(p: {
    provider: import('@aom/shared').ConnectableForge;
    search?: string | undefined;
  }) {
    const { forgeOfKind } = await import('./forge/index.ts');
    const forge = forgeOfKind(this.forgeEnv, p.provider);
    if (!forge.listRepos) return { ok: false, repos: [], error: `${p.provider} cannot list repositories` };
    try {
      return { ok: true, repos: await forge.listRepos({ search: p.search }) };
    } catch (err) {
      return {
        ok: false,
        repos: [],
        error: (err instanceof Error ? err.message : String(err)).slice(0, 400),
      };
    }
  }

  /**
   * Disk retention: prunes the agents' scratch folders now (not those of agents about to resume) and then every
   * `scratch.sweepIntervalHours` together with the stale-worktree sweep. An agent with a shift or chat running is skipped.
   */
  private startScratchSweeps(): void {
    const sweepScratch = (skip: string[] = []) =>
      sweepAgentScratch(this.paths, this.freshConfig().scratch, {
        skipAgentIds: skip,
        log: (m) => this.log.info(m),
      })
        .then((r) => {
          if (r.pruned)
            this.log.info(`scratch sweep: removed ${r.pruned} entries (${Math.round(r.bytes / 1048576)} MB)`);
        })
        .catch((err) => this.log.warn(`scratch sweep failed: ${String(err)}`));
    void sweepScratch(this.supervisor.persistedAgentIds());
    // GWP-158: the DevOps request folders and scratch clones, now (before the resume) and every hour
    void this.sweepDevops();
    const d = setInterval(
      () => {
        void this.sweepDevops();
        this.sweepCeoConversations('hourly');
      },
      Math.max(1000, this.opts.devopsSweepMs ?? DEVOPS_SWEEP_INTERVAL_MS),
    );
    d.unref();
    this.timers.push(d);
    const hours = this.freshConfig().scratch.sweepIntervalHours;
    const t = setInterval(
      () => {
        void sweepScratch(this.supervisor.persistedAgentIds());
        void this.localSweep();
      },
      Math.max(1000, this.opts.scratchSweepMs ?? hours * 3_600_000),
    );
    t.unref();
    this.timers.push(t);
  }

  /**
   * GWP-158: removes old DevOps request folders (72 h untouched), leftover scratch clones (24 h) and interrupted clone
   * removals. Skips every agent with a shift in progress, about to resume, or a DevOps request held for a yes or
   * handed over to outside work. One sweep at a time; never throws.
   */
  sweepDevops(): Promise<DevopsSweepResult & { caches?: JobCacheResult }> {
    if (this.devopsSweeping) return this.devopsSweeping;
    const run = (async (): Promise<DevopsSweepResult & { caches?: JobCacheResult }> => {
      try {
        await this.expireKept();
        const persisted = new Set(this.supervisor.persistedAgentIds());
        const r = await sweepDevopsFolders(this.paths, {
          inUse: (id) => this.devopsAgentInUse(id, persisted),
          ...(this.opts.devopsSweepNow ? { now: this.opts.devopsSweepNow() } : {}),
        });
        if (r.removed.length) this.log.info(describeRemovals('devops sweep', r.removed, r.bytes));
        for (const w of r.warnings) this.log.warn(`devops sweep: could not remove ${w}`);
        return { ...r, caches: await this.sweepJobHomeCaches() };
      } catch (err) {
        this.log.warn(`devops sweep failed: ${String(err)}`);
        return { removed: [], bytes: 0, warnings: [String(err)] };
      } finally {
        this.devopsSweeping = null;
      }
    })();
    this.devopsSweeping = run;
    return run;
  }

  private containerTarget(): { api: ReturnType<typeof dockerApi>; instance: string } | null {
    const p = this.authority.policy();
    const socket = daemonSocket(p, process.getuid?.() ?? null);
    if (!socket || !p.ceiling.docker) return null;
    return {
      api: dockerApi(socket),
      instance: createHash('sha256').update(this.paths.root).digest('hex').slice(0, 16),
    };
  }

  private keepTimer: NodeJS.Timeout | null = null;

  /** GWP-183: removes kept containers past their expiry (read from the labels, so a restart changes nothing), then arms a timer for the next one. */
  private async expireKept(): Promise<void> {
    const t = this.containerTarget();
    if (!t) return;
    try {
      const now = this.opts.devopsSweepNow ?? Date.now;
      const r = await expireKeptContainers(t.api, { instance: t.instance, now, log: this.log });
      if (this.keepTimer) clearTimeout(this.keepTimer);
      this.keepTimer = null;
      if (r.nextExpiry !== undefined) {
        const wait = Math.max(1000, Math.min(r.nextExpiry - Date.now(), DEVOPS_SWEEP_INTERVAL_MS));
        this.keepTimer = setTimeout(() => void this.expireKept(), wait);
        this.keepTimer.unref();
      }
    } catch (err) {
      this.log.warn(`kept container expiry failed: ${String(err)}`);
    }
  }

  /**
   * GWP-183 `devops.closed`: the request reached a terminal status. Its containers are stopped and removed (a valid
   * keep stays until its expiry). Skipped when a later attempt or a live shift of the request runs here.
   */
  private pendingClose = new Map<
    string,
    { requestId: string; attempt: number; status: 'done' | 'failed' | 'cancelled' }
  >();

  /** GWP-183: a DevOps shift ended; a close that waited for it runs now (a later attempt still skips it). */
  private runPendingClose(requestId: string): void {
    const p = this.pendingClose.get(requestId);
    if (!p) return;
    void this.closeDevopsRequest(p).catch((err) =>
      this.log.warn(`closed-request teardown failed: ${String(err)}`),
    );
  }

  private async closeDevopsRequest(p: {
    requestId: string;
    attempt: number;
    status: 'done' | 'failed' | 'cancelled';
  }): Promise<Record<string, unknown>> {
    const started = this.startedAttempts.get(p.requestId);
    if (started !== undefined && started > p.attempt) return { skipped: 'a later attempt runs' };
    // the shift that reported is still winding down: tear down when it has left (see runPendingClose)
    if (this.supervisor.devopsShiftOfRequest(p.requestId)) {
      this.pendingClose.set(p.requestId, p);
      while (this.pendingClose.size > 1000)
        this.pendingClose.delete(this.pendingClose.keys().next().value as string);
      return { deferred: 'a shift of the request is still ending' };
    }
    this.pendingClose.delete(p.requestId);
    const t = this.containerTarget();
    if (!t) return { skipped: 'no Docker' };
    const r = await teardownRequest(t.api, {
      instance: t.instance,
      requestId: p.requestId,
      reason: `request ${p.status}`,
      now: this.opts.devopsSweepNow ?? Date.now,
      log: this.log,
    });
    void this.expireKept();
    return {
      removed: r.removed.map((x) => ({ name: x.name, reason: x.reason })),
      kept: r.kept.map((k) => ({ name: k.name, until: k.until, reason: k.reason })),
      failed: r.failed.map((x) => ({ name: x.name, error: x.error ?? '' })),
    };
  }

  /**
   * GWP-542: removes the package caches left in DevOps job dirs. A job is kept while its request runs, is held or waits
   * to resume, or while its agent is busy at all; when a persisted shift cannot be read every job is kept this time.
   * Never throws.
   */
  private async sweepJobHomeCaches(): Promise<JobCacheResult | undefined> {
    try {
      const persisted = this.supervisor.persistedState();
      if (!persisted.complete) {
        this.log.warn(
          'job-home caches: a persisted shift could not be read; the sweep keeps every job dir this time',
        );
        return undefined;
      }
      // asked again right before each removal: a shift that started meanwhile counts
      const r = await sweepJobCaches(this.paths, {
        inUse: (agentId, requestId) =>
          this.supervisor.activeRequestIds().has(requestId) ||
          persisted.requestIds.has(requestId) ||
          this.devopsAgentInUse(agentId, persisted.agentIds),
      });
      for (const line of describeCacheRemovals('job-home caches (sweep)', r.removed)) this.log.info(line);
      for (const s of newSkips(r.skipped)) this.log.warn(`job-home caches (sweep): skipped ${s}`);
      for (const w of r.warnings)
        this.log.warn(`job-home caches (sweep): could not remove ${w}; the next sweep tries again`);
      return r;
    } catch (err) {
      this.log.warn(`job-home caches (sweep) failed: ${String(err)}`);
      return undefined;
    }
  }

  /** GWP-158: an agent whose DevOps folders the sweep leaves alone. */
  private devopsAgentInUse(agentId: string, persisted: Set<string>): boolean {
    if (persisted.has(agentId) || this.supervisor.activeAgentIds().has(agentId)) return true;
    if (agentTmpHeld(agentTmpDir(this.paths, agentId))) return true;
    for (const r of this.approvals.list()) {
      if (r.kind !== 'devops.task' || r.replay.type !== 'shift.start') continue;
      const body = r.replay.body as { agent?: { agentId?: string } } | undefined;
      if (body?.agent?.agentId === agentId) return true;
    }
    return false;
  }

  /** Once per process, shortly after the first connection: the stale-worktree sweep (owner decision 4). */
  private scheduleStartupSweep(): void {
    const delay = this.opts.startupSweepMs ?? 15_000;
    if (this.startupSweepDone || delay < 0) return;
    this.startupSweepDone = true;
    const t = setTimeout(() => {
      void this.localSweep();
    }, delay);
    t.unref();
    this.timers.push(t);
  }

  /** The runner's own stale-worktree sweep (start-up and timer): logged, and one line in the housekeeping audit. */
  private async localSweep(): Promise<void> {
    const startedAt = new Date();
    let r: WorktreeSweepResult | null = null;
    let error: string | undefined;
    try {
      r = await this.sweepWorktrees();
      if (r.removed.length || r.dirty.length || r.emptyDirsRemoved.length || r.skipped)
        this.log.info(`worktree sweep: ${JSON.stringify(r)}`);
    } catch (err) {
      error = String(err);
      this.log.warn(`worktree sweep failed: ${error}`);
    }
    await appendHousekeepingAudit(
      join(this.paths.logs, 'housekeeping.jsonl'),
      localSweepAuditRecord(r, startedAt, new Date(), error),
    );
  }

  /** Asks the server which worktrees are live (null: no answer in time). */
  private askLiveWorktrees(paths: string[]): Promise<Set<string> | null> {
    if (!this.client.isReady) return Promise.resolve(null);
    const queryId = uuidv7();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.sweepQueries.delete(queryId);
        resolve(null);
      }, this.opts.sweepAnswerMs ?? 15_000);
      timer.unref();
      this.sweepQueries.set(queryId, (live) => {
        clearTimeout(timer);
        resolve(new Set(live.map((p) => p)));
      });
      this.client.send('worktrees.query', { queryId, paths });
    });
  }

  /** Routine housekeeping (`housekeeping.run`): branch sync and finished cards' worktrees, no DevOps shift. */
  private housekeeping(): Housekeeping {
    this.housekeepingRun ??= new Housekeeping({
      busyPaths: () => this.busyWorktreePaths(),
      hygieneDeps: (postAs) => this.supervisor.housekeepingDeps(postAs),
      repoRoots: () => this.opts.config.repoRoots ?? [],
      worktreeRoots: () => [this.paths.worktrees],
      identity: async () => {
        const root = this.paths.root;
        const id = await resolveCommitIdentity(root, null).catch(() => null);
        return id ? { name: id.name, email: id.email } : null;
      },
      changeState: async (q) => {
        const r = await this.changeState(q);
        return r.ok ? ((r.result as { state?: 'open' | 'merged' | 'closed' | null }).state ?? null) : null;
      },
      // commits the routine makes (a realigned working branch) are signed off as the DevOps hygiene routine's are
      signOff: (postAs, url) => signOffFor(postAs, url),
      sweep: () => this.sweepWorktrees(),
      auditFile: join(this.paths.logs, 'housekeeping.jsonl'),
      log: this.log,
    });
    return this.housekeepingRun;
  }

  /** Worktrees a shift (running or waiting to resume), a run environment or a chat works in: never removed. */
  private busyWorktreePaths(): string[] {
    return removalBusyPaths({
      held: [...this.supervisor.worktreePaths(), ...this.runs.worktreeDirs(), ...this.chat.worktreePaths()],
      resuming: this.supervisor.resumingWorktreePaths(),
      worktreesRoot: this.paths.worktrees,
      warn: (m) => this.log.warn(m),
    });
  }

  /** Removes the worktrees of finalized, cancelled and unknown cards, empty project folders and runs `git worktree prune`. */
  sweepWorktrees(): Promise<WorktreeSweepResult> {
    // One sweep at a time: a second request joins the one in flight.
    this.sweeping ??= sweepWorktrees({
      worktreesDir: this.paths.worktrees,
      liveOf: async (paths) => {
        // The server answers in chunks of at most SWEEP_QUERY_MAX_PATHS; ask in one go while it fits.
        return this.askLiveWorktrees(paths);
      },
      busyPaths: this.busyWorktreePaths(),
      repoPaths: this.repos.map((r) => r.localPath),
      outboxPending: this.outbox.count(),
    }).finally(() => {
      this.sweeping = null;
    });
    return this.sweeping;
  }

  private platform(): Platform {
    return this.opts.platform ?? (process.platform as Platform);
  }

  /** `env.ensure`: detect the stacks of the project's repositories, verify and install their tools. */
  private async ensureEnv(payload: EnvEnsurePayload, opts: EnsureEnvOpts = {}) {
    // R18-S: Docker only where granted locally, whatever the server's access says
    const p = localEnvEnsure(this.authority.policy(), payload);
    // the organization's tool policy as last sent, so `aom toolchain ensure` from a shift follows it too
    if (p.toolPolicy && p.orgId) this.orgToolPolicies.set(p.orgId, p.toolPolicy);
    // tool-pin-lib B3: one env.ensure at a time on this computer (the folders are shared); a queued one says so (N2)
    return withEnsureLock(
      () => this.ensureEnvLocked(p, opts, ensureEnvironment),
      () => this.log.info(`env.ensure ${p.projectId}: waiting for another environment preparation to end`),
    );
  }

  /** Runs a starter's create steps in the deps box (Linux), never on the user's own account, in one environment lock. */
  private async createStarterBoxed(starter: Starter, parent: string, name: string): Promise<string> {
    return withEnsureLock(
      async () => {
        let exec = this.exec;
        if (this.platform() === 'linux') {
          const bw = probeBwrap();
          if (!bw.ok) throw new Error(`the tool box cannot start: ${bw.reason}`);
          const tcRoot = this.opts.toolchainsRoot ?? toolchainsRoot();
          const home = join(this.paths.root, 'toolbox-deps-home', 'starter');
          mkdirSync(home, { recursive: true, mode: 0o700 });
          exec = toolBoxExecutor(
            this.exec,
            depsBoxPlan(existsSync(tcRoot) ? [tcRoot] : [], parent, home, tcRoot),
          );
        }
        return createStarter(starter, parent, name, exec);
      },
      () => this.log.info('bootstrap starter: waiting for another environment preparation to end'),
    );
  }

  /** Grouped approvals: what an `env.ensure` would install, planned in the same tool box (nothing is installed). */
  private async planEnv(payload: EnvEnsurePayload): Promise<EnvPlan> {
    const p = localEnvEnsure(this.authority.policy(), payload);
    return withEnsureLock(
      () => this.ensureEnvLocked(p, {}, planEnvironment),
      () =>
        this.log.info(`env.ensure ${p.projectId}: planning waits for another environment preparation to end`),
    );
  }

  private async ensureEnvLocked<T>(
    p: EnvEnsurePayload,
    opts: EnsureEnvOpts,
    run: (p: EnvEnsurePayload, deps: EnsureDeps) => Promise<T>,
  ): Promise<T> {
    const g = this.guard();
    const tcRoot = this.opts.toolchainsRoot ?? toolchainsRoot();
    // quiet-approvals phase B / tool-pin-lib: checks and installs run in the recipe box (Linux; fail closed without
    // bubblewrap) with only the Guildwise tool folder writable; a project's own install steps run in its deps box with
    // every tool folder read-only. Only folders that verified now (or do not exist yet) are mounted or pinned afterwards.
    let exec = this.exec;
    let depsExec: ((remote: string, localPath: string) => Executor) | undefined;
    if (this.platform() === 'linux') {
      const bw = probeBwrap();
      if (!bw.ok) throw new Error(`the tool box for preparing environments cannot start: ${bw.reason}`);
    }
    // the box home of earlier versions held caches written with the user folders writable: started fresh once (inside
    // the lock, so no other run uses it meanwhile)
    const home = join(this.paths.root, 'toolbox-home');
    if (!existsSync(join(home, '.v2'))) {
      rmSync(home, { recursive: true, force: true });
      mkdirSync(home, { recursive: true, mode: 0o700 });
      writeFileSync(join(home, '.v2'), '');
    }
    // review S1: the one-time adoption first
    if (this.adopting) await this.adopting;
    // S2: the verdict after an awaited warm(), never a budget-limited one
    for (const r of g.whole) await this.treePins.warm(r);
    this.treePins.clearMemo();
    const oldPins = this.treePins.read().roots;
    const before: string[] = [];
    for (const r of g.whole) {
      const st = this.treePins.status(r).state;
      if (st === 'ok' || st === 'absent') before.push(r);
      else if (!g.subroots?.includes(r))
        this.log.warn(`env.ensure ${p.projectId}: ${r} did not verify (${st}): nothing is installed`);
    }
    // pre-review 1: a legacy root whose pinned bin folder changed is not mounted and not on the installer PATH either
    for (const r of g.legacy) {
      if (this.treePins.legacyRootOk(r)) before.push(r);
      else
        this.log.warn(
          `env.ensure ${p.projectId}: ${r} has a changed tool folder: it is left out of this run`,
        );
    }
    const allowInstalls = before.includes(tcRoot);
    if (allowInstalls) mkdirSync(tcRoot, { recursive: true, mode: 0o755 });
    setRunning(before.filter((r) => g.whole.includes(r)));
    const outside0 = outsideState();
    if (this.platform() === 'linux') {
      const repoDirs: string[] = [];
      for (const r of p.repos) {
        const found = await this.findRepo(r.remoteUrlNormalized).catch(() => undefined);
        if (found) repoDirs.push(found.localPath);
      }
      exec = toolBoxExecutor(this.exec, recipeBoxPlan(before, tcRoot, home));
      depsExec = (remote, localPath) => {
        const repoDir = repoDirs.find((d) => underRoot(resolve(localPath), resolve(d))) ?? localPath;
        const depsHome = join(
          this.paths.root,
          'toolbox-deps-home',
          createHash('sha256').update(remote).digest('hex').slice(0, 16),
        );
        mkdirSync(depsHome, { recursive: true, mode: 0o700 });
        return toolBoxExecutor(this.exec, depsBoxPlan(before, repoDir, depsHome, tcRoot));
      };
    }
    const accHome = accountHome();
    const userInstaller = createUserInstaller({
      ...this.opts.userInstallDeps,
      exec: installerExecutor(
        this.exec,
        before.map((r) => join(r, 'bin')),
        accHome,
      ),
      guard: { roots: allGuarded(g), before, exclude: Object.values(g.exclude ?? {}).flat() },
    });
    const toolManager =
      p.toolPolicy && p.orgId
        ? {
            manager: this.toolManager(userInstaller, tcRoot),
            ctx: { projectId: p.projectId, orgId: p.orgId, policy: p.toolPolicy },
          }
        : null;
    try {
      return await run(p, {
        exec,
        ...(toolManager ? { toolManager } : {}),
        ...(opts.approvedActions ? { approvedActions: opts.approvedActions } : {}),
        ...(opts.toolDownloadsOk ? { toolDownloadsOk: true } : {}),
        ...(depsExec ? { depsExec } : {}),
        userInstaller,
        toolchainsRoot: tcRoot,
        allowInstalls,
        // S6: while an approved run outside the box is active, nothing is installed outside a box
        userInstallBlocked: () =>
          outsideState().active > 0
            ? 'an approved DevOps run outside the safety box is active: tools are installed once it ends (check again then)'
            : null,
        ...(opts.toolsOnly ? { toolsOnly: true } : {}),
        ...(opts.onlyTools ? { onlyTools: opts.onlyTools } : {}),
        ...(opts.extraTools ? { extraTools: opts.extraTools } : {}),
        ...(opts.extraToolVersions ? { extraToolVersions: opts.extraToolVersions } : {}),
        ...(opts.depsAllowed ? { depsAllowed: opts.depsAllowed } : {}),
        platform: this.platform(),
        findRepo: (n) => this.findRepo(n),
        logFile: join(this.paths.envLogs, `${p.projectId}.log`),
        gradleWrapper: this.gradleWrapperHome(),
        dotnet: () =>
          selectDotnet({
            ...(this.opts.config.dotnetRoot ? { override: this.opts.config.dotnetRoot } : {}),
          }),
        // R18-S: installs run their scripts only for repositories allowed on this workstation
        installScriptsAllowed: (remote) => this.authority.policy().installScripts[remote] === true,
        // uat-runner-fixes-3: an empty repository (or a missing working branch) is told before any card is turned away
        repoState: (localPath, workingBranch) =>
          repoStartState(localPath, workingBranch, (url) => gitAuthFor(this.forgeEnv, url)),
        // card 21: the runner asks its own daemon (policy socket), never a `docker` CLI (see pingDockerDaemon)
        dockerDaemon: async () => {
          const why = this.dockerUnavailableReason();
          if (why) return { ok: false, cause: why };
          const policy = this.authority.policy();
          const uid = process.getuid?.() ?? null;
          const missing = missingDockerSocket(policy, { uid, instance: instanceOfUser(currentUser()) });
          if (missing) return { ok: false, cause: missing };
          const socket = daemonSocket(policy, uid);
          return socket
            ? pingDockerDaemon(socket)
            : { ok: false, cause: 'no Docker daemon was found on this computer' };
        },
      });
    } finally {
      // N3: pinned even after a throw; only the roots that verified at the start. S6: when an approved outside run was
      // active at any moment of the run, only roots that still equal their old pin are kept (the rest wait for the yes).
      // Review S2: decided right before the synchronous pin, after the asynchronous warm, so there is no window
      // gate-fixes-3: env.ensure never pins a DevOps subroot
      const roots = before.filter((r) => runnerPinnable(g).includes(r));
      try {
        await this.treePins.pinAsync(roots, () => {
          const outside1 = outsideState();
          if (!(outside0.active > 0 || outside1.active > 0 || outside1.epoch !== outside0.epoch))
            return undefined;
          this.log.warn(
            `env.ensure ${p.projectId}: an approved run outside the box overlapped it; changed tool folders are not approved again`,
          );
          return Object.fromEntries(roots.flatMap((r) => (oldPins[r] ? [[r, oldPins[r] as string]] : [])));
        });
      } catch (err) {
        this.log.warn(`could not pin the tool folders: ${String(err)}`);
      }
      setRunning([]);
      this.treePins.clearMemo();
      for (const r of roots) this.treePins.status(r);
    }
  }

  /** What this computer decides for tool installs: Strict, a setup that is not finished, or Balanced (= Standard). */
  private toolLevel(): ComputerLevel {
    const policy = this.authority.policy();
    if (setupPending(policy)) return 'setup';
    return profileOf(policy) === 'strict' ? 'strict' : 'balanced';
  }

  private toolStoreInst: InstalledStore | undefined;

  /** The one store of installed tools and tool requests of this runner (one instance, so writes never race). */
  private toolStore(): InstalledStore {
    if (!this.toolStoreInst) {
      const store = new InstalledStore(join(this.paths.root, 'tools.json'));
      store.onChange = () => this.reportTools();
      this.toolStoreInst = store;
    }
    return this.toolStoreInst;
  }

  /** `tools.report`: what is installed, installing or failed, for Settings > Tools. Ids and versions only. */
  private reportTools(): void {
    if (!this.serverFeatures.has(TOOL_POLICY_FEATURE)) return;
    this.client.send('tools.report', { tools: this.toolStore().report(MAX_TOOLS_REPORTED) });
  }

  /**
   * `tool.answered`: hands the answers given on this computer to the outbox (which keeps them on disk and resends them
   * until the server acknowledges them). Only to a server that reads them; an older server learns nothing and the answer
   * waits on the request record for a server that does.
   */
  private flushToolAnswers(): void {
    if (!this.serverFeatures.has(TOOL_ANSWER_FEATURE)) return;
    const store = this.toolStore();
    for (const { requestId, answer } of store.pendingAnswers()) {
      try {
        this.client.send('tool.answered', { requestId, decision: answer.decision, how: answer.how });
        store.setAnswer(requestId, { ...answer, queued: true });
      } catch (err) {
        this.log.warn(`could not send the answer to tool request ${requestId}: ${String(err)}`);
      }
    }
  }

  /** Keeps the computer's answer to a tool request and sends it when the server reads it. */
  private recordToolAnswer(
    requestId: string,
    decision: 'approved' | 'refused',
    how: 'local' | 'passkey' | 'web',
  ): void {
    try {
      this.toolStore().setAnswer(requestId, { decision, how, at: new Date().toISOString() });
    } catch (err) {
      this.log.warn(`could not keep the answer to tool request ${requestId}: ${String(err)}`);
      return;
    }
    this.flushToolAnswers();
  }

  /** The tool manager over the one installer of this run; its records live in `tools.json` in the runner's folder. */
  private toolManager(installer: UserInstaller, root: string): ToolManager {
    return new ToolManager({
      store: this.toolStore(),
      installer,
      root,
      platform: this.platform(),
      arch: process.arch,
      level: () => this.toolLevel(),
      raise: async (req) => {
        this.client.send('tool.request', {
          requestId: req.requestId,
          projectId: req.ctx.projectId,
          orgId: req.ctx.orgId,
          ...(req.ctx.cardId ? { cardId: req.ctx.cardId } : {}),
          ...(req.ctx.agentId ? { agentId: req.ctx.agentId } : {}),
          ...(req.ctx.shiftId ? { shiftId: req.ctx.shiftId } : {}),
          toolId: req.need.id,
          label: req.label.slice(0, 80),
          version: req.version.slice(0, 40),
          sizeBytes: req.sizeBytes,
          onList: req.onList,
          needsPasskey: req.needsPasskey,
          ...(req.need.why ? { why: req.need.why.slice(0, 300) } : {}),
        });
        // A tool the computer's level does not let the Desk relay approve waits for a passkey or a local yes: the same
        // held item as every other local approval (`guildwise-runner approve <id>`, or the approvals page).
        if (req.needsPasskey) {
          try {
            this.approvals.hold({
              decision: {
                action: 'hold',
                kind: 'tool.approve',
                summary:
                  `install ${req.label} ${req.version} for the project, in the Guildwise app's own folder`.slice(
                    0,
                    300,
                  ),
                detail: `Tool: ${req.label} ${req.version}\n${req.onList ? 'On the trusted list, with no pinned file for this computer yet.' : 'Not on the trusted list.'} Approving lets the tool's own resolver install it, checksum-checked, into the Guildwise app's own folder (never system-wide).`,
                commandHash: createHash('sha256').update(`tool.approve:${req.requestId}`).digest('hex'),
              },
              commandId: req.requestId,
              replay: { type: 'tool.approve', body: { requestId: req.requestId } },
            });
          } catch (err) {
            this.log.warn(`could not hold the tool request for a local answer: ${String(err)}`);
          }
        }
      },
      log: (l) => this.log.info(l),
    });
  }

  /** `tool.install` / `tool.decline` from the Desk: only a request this runner raised itself is accepted. */
  private toolAnswer(
    command: 'tool.install' | 'tool.decline',
    requestId: string,
  ): { ok: boolean; detail?: string } {
    const tm = this.toolManager(createUserInstaller(), this.opts.toolchainsRoot ?? toolchainsRoot());
    if (command === 'tool.decline') {
      const ok = tm.decline(requestId) !== null;
      if (ok) this.withdrawToolHold(requestId);
      return { ok };
    }
    const out = tm.accept(requestId, 'relay');
    if (out.status === 'approved') this.withdrawToolHold(requestId);
    return out.status === 'approved'
      ? { ok: true }
      : { ok: false, detail: out.status === 'failed' ? out.detail : out.status };
  }

  /** A tool request answered on the Desk no longer waits on this computer (a later local yes would find it answered). */
  private withdrawToolHold(requestId: string): void {
    this.approvals.withdraw(
      (h) =>
        h.replay.type === 'tool.approve' &&
        (h.replay.body as { requestId?: string } | undefined)?.requestId === requestId,
      'answered on the Desk',
    );
  }

  /** `repo.initial_commit`: the owner's one click for an empty repository (an empty first commit, pushed, never forced). */
  private async initialCommit(p: RepoInitialCommitPayload): Promise<RepoInitialCommitResult> {
    const repo = await this.findRepo(p.remoteUrlNormalized);
    if (!repo) return { ok: false, error: 'this computer has no clone of the repository' };
    const identity = await resolveCommitIdentity(repo.localPath, p.commitAs ?? null);
    if (!identity) return { ok: false, error: NO_IDENTITY_WIRE };
    const r = await makeInitialCommit({
      repo: repo.localPath,
      branch: p.branch,
      identity,
      ...(p.signOff ? { signOff: true } : {}),
      auth: (url) => gitAuthFor(this.forgeEnv, url),
    });
    if (r.ok) {
      this.log.info(`first commit ${r.sha.slice(0, 8)} on ${r.branch} of ${repo.localPath}`);
      await this.scan().catch(() => undefined);
    }
    return r.ok ? { ok: true, sha: r.sha, branch: r.branch } : { ok: false, error: r.error };
  }

  /** The repository fields of `hello` and `repos.report`. */
  private reposPayload(): {
    repos: RepoReport[];
    repoCatalog: ReturnType<Runner['repoCatalog']>;
    brokenRepos: BrokenRepoReport[];
  } {
    return {
      repos: this.reposWithReviewerToken(),
      repoCatalog: this.repoCatalog(),
      brokenRepos: this.brokenRepos,
    };
  }

  /** The repositories as reported to the server, each with whether a reviewer token is held (never the token). */
  private reposWithReviewerToken(): RepoReport[] {
    return this.repos.map((r) => ({
      ...r,
      reviewerToken: reviewerTokenFact(this.reviewerTokens, r.remoteUrl),
    }));
  }

  /** Scans the repoRoots once: project matching sees every clone with a remote, the picker catalog only what may be opened. */
  private async scan(): Promise<void> {
    // office work only: no repositories are ever looked for or reported (no git, no files)
    if (this.office) {
      this.repos = [];
      return;
    }
    // review 22-3: a clone inside a folder a DevOps box was given for writing holds box-written config: never registered
    const granted = grantFolders(this.paths.root);
    const all = (await scanAllRepos(this.opts.config.repoRoots)).filter((r) => {
      const g = inGrantFolder(r.localPath, granted);
      if (g)
        this.log.warn(
          `not using the clone ${r.localPath}: it is in ${g}, a folder DevOps could write; the runner clones the repository itself`,
        );
      return !g;
    });
    this.repos = withRemote(all);
    const broken = brokenRepos(all);
    const before = new Set(this.brokenRepos.map((b) => `${b.localPath}\n${b.error}`));
    for (const b of broken)
      if (!before.has(`${b.localPath}\n${b.error}`))
        this.log.warn(`the clone ${b.localPath} is broken: ${b.error}`);
    this.brokenRepos = broken;
    this.catalog = all.filter((r) => !forbiddenReadPath(r.localPath, this.paths.root));
  }

  /** What the server may offer in the reference repositories picker: names, normalized remotes, relative keys; no paths. */
  private repoCatalog(): Array<{ name: string; localKey: string; remoteUrlNormalized: string | null }> {
    return this.catalog.slice(0, 2000).map((r) => ({
      name: basename(r.localPath),
      localKey: r.localKey,
      remoteUrlNormalized: r.remoteUrl ? normalizeRemoteUrl(r.remoteUrl) : null,
    }));
  }

  /**
   * `repo.inspect`: reads a folder in the same lock and tool box as `planEnv`. Read-only: only the tools' own checks
   * run; nothing is installed.
   */
  private async inspectFolder(dir: string) {
    const requestId = randomUUID();
    const p: EnvEnsurePayload = {
      requestId,
      projectId: requestId,
      repos: [],
      access: { allowInstall: false, allowDocker: false, allowedPaths: [], sudo: false },
    };
    const platform = this.platform();
    return withEnsureLock(
      () => this.ensureEnvLocked(p, {}, (_p, deps) => inspectRepository(viewOf(dir, platform), deps)),
      () => this.log.info('repo.inspect: waiting for another environment preparation to end'),
    );
  }

  /** The clone with this catalog key (a path relative to a repoRoot), as last scanned. */
  private async findLocal(localKey: string): Promise<{ localPath: string } | undefined> {
    const match = (r: ScannedRepo) => r.localKey === localKey;
    let found = this.catalog.find(match);
    if (!found) {
      await this.scan();
      found = this.catalog.find(match);
    }
    return found;
  }

  /** The agents' Gradle cache and the runner-owned record of the wrapper distributions set up there. */
  private gradleWrapperHome(): WrapperHome {
    return {
      userHome: sharedCacheDir(sharedCacheRoot(this.paths), 'gradle'),
      stateDir: join(this.paths.root, 'gradle-wrapper'),
    };
  }

  private async findRepo(normalized: string): Promise<RepoReport | undefined> {
    const match = (r: RepoReport) => normalizeRemoteUrl(r.remoteUrl) === normalized;
    let found = this.repos.find(match);
    if (!found) {
      await this.scan();
      found = this.repos.find(match);
    }
    return found;
  }

  /**
   * `hygiene.change_state` (repository hygiene): is the pull request still open, merged or declined? Asked of the
   * card's git host with this workstation's login; `null` when the host cannot tell (plain git, no login, no network).
   */
  private async changeState(params: Record<string, unknown>): Promise<IpcRpcResponse> {
    const remoteUrl = typeof params.remoteUrl === 'string' ? params.remoteUrl : '';
    const prUrl = typeof params.prUrl === 'string' ? params.prUrl : '';
    // The id every adapter takes is the trailing number of the pull request link (pull/660, merge_requests/12, ...).
    const id = /(\d+)\/?(?:[?#].*)?$/.exec(prUrl)?.[1];
    const hit = remoteUrl && id ? forgeForUrl(this.forgeEnv, remoteUrl) : null;
    if (!hit || !id || !hit.forge.changeState) return { ok: true, result: { state: null } };
    try {
      return { ok: true, result: { state: await hit.forge.changeState(hit.repo, id) } };
    } catch {
      return { ok: true, result: { state: null } };
    }
  }

  /** R3c: the frames of a session turn carry the id of the dispatch they answer, so the server can tell a late one from the current. */
  private withAttempt<T extends object>(type: string, payload: T): T {
    if (type !== 'chat.delta' && type !== 'chat.activity' && type !== 'chat.done' && type !== 'chat.error')
      return payload;
    const id = (payload as { chatId?: string }).chatId;
    const attemptId = id ? this.chat.attemptOf(id) : undefined;
    return attemptId ? { ...payload, attemptId } : payload;
  }

  private rpc(
    shiftId: string,
    method: string,
    params: Record<string, unknown>,
    attemptId?: string,
  ): Promise<IpcRpcResponse> {
    if (!this.client.isReady)
      return Promise.resolve({ ok: false, error: 'server unreachable, try again later' });
    const rpcId = uuidv7();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.rpcs.delete(rpcId);
        resolve({ ok: false, error: 'server did not answer in time' });
      }, 30_000);
      this.rpcs.set(rpcId, (r) => {
        clearTimeout(timer);
        resolve(r);
      });
      this.client.send('rpc.request', {
        rpcId,
        shiftId,
        method,
        params,
        ...(attemptId ? { attemptId } : {}),
      });
    });
  }

  /**
   * Keeps the push tripwire in step with the server's current plan, with one rule: a payload that carries a plan
   * (even the empty one, which is how a `post-as:2` server says "no app") releases the repositories it does not put
   * on an app; a payload that could carry one but does not is refused when it touches a registered app repository, and
   * otherwise runs as today. Returns the refusal text, or null to go on.
   */
  private tripwireGate(urls: ReadonlyArray<string>, postAs: unknown, operation: string): string | null {
    const tripwire = appRepos.forRoot(this.paths.root);
    if (postAs === undefined || postAs === null) return missingPlanRefusal(tripwire, operation, urls);
    // a malformed plan is left to the command's own validation: nothing is released
    if (!PostAsPlanSchema.safeParse(postAs).success) return null;
    releaseUncoveredRepos(tripwire, postAs as PostAsPlan, urls);
    return null;
  }

  private onMessage(msg: ServerToRunner): void {
    // R21 (round-1 should-fix 1): a refused runner runs nothing at all; while the post-welcome start-up check runs,
    // server messages wait and are replayed (or dropped on a refusal)
    if (this.refusedReason) return;
    if (this.startupChecking) {
      if (this.checkQueue.length < 1000) this.checkQueue.push(msg);
      return;
    }
    switch (msg.type) {
      case 'involvement.choice.result':
        // applied or not, the question is closed: the stored offer follows the server and the record goes
        recordInvolvementResult(this.paths.root, msg);
        break;
      case 'shift.start': {
        if (this.refusedReason) break;
        // office work only, defence in depth (the server never sends these): no code, DevOps or non-model-only shift runs here
        {
          const office = officeShiftRefusal(this.opts.config.mode, msg);
          if (office) {
            this.supervisor.refuseStart(msg.shiftId, office);
            break;
          }
        }
        const urls = msg.kind === 'devops' ? devopsRepoUrls(msg.postAs) : payloadRepoUrls(msg);
        const refused = this.tripwireGate(urls, msg.postAs, 'shift start');
        if (refused) this.supervisor.refuseStart(msg.shiftId, refused);
        else this.startShiftGated(msg);
        break;
      }
      case 'shift.stop':
        this.approvals.withdraw(
          (r) =>
            r.replay.type === 'shift.start' &&
            (r.replay.body as { shiftId?: string })?.shiftId === msg.shiftId,
          'the server stopped the shift',
        );
        void this.supervisor.handleStop(msg.shiftId, msg.reason);
        break;
      case 'shift.kill_tools':
        void this.supervisor.killTools(msg.shiftId);
        break;
      case 'shift.report.result':
        this.supervisor.onReportResult(msg);
        break;
      case 'rpc.response': {
        const cb = this.rpcs.get(msg.rpcId);
        this.rpcs.delete(msg.rpcId);
        cb?.({
          ok: msg.ok,
          ...(msg.result !== undefined ? { result: msg.result } : {}),
          ...(msg.error ? { error: msg.error } : {}),
        });
        break;
      }
      case 'worktrees.live': {
        const cb = this.sweepQueries.get(msg.queryId);
        this.sweepQueries.delete(msg.queryId);
        cb?.(msg.live);
        break;
      }
      case 'command':
        // Only a command that can carry a plan says anything about it: a missing plan on any other command (commit
        // status, ref cleanup, runs, ...) is not a deselected app and must leave the tripwire alone.
        if (commandCarriesPlan(msg.command)) {
          const refused = this.tripwireGate(
            payloadRepoUrls(msg.payload),
            msg.payload && typeof msg.payload === 'object'
              ? (msg.payload as { postAs?: unknown }).postAs
              : undefined,
            msg.command,
          );
          if (refused) {
            this.log.warn(`command ${msg.command} refused: ${refused}`);
            this.client.send('command.result', { commandId: msg.commandId, ok: false, error: refused });
            break;
          }
        }
        if (this.refusedReason) break;
        {
          // office work only, defence in depth (the server never sends these): nothing that needs git, files or a shell
          const office = officeCommandRefusal(this.opts.config.mode, msg.command);
          if (office) {
            this.log.warn(`command ${msg.command} refused: office work only`);
            this.client.send('command.result', { commandId: msg.commandId, ok: false, error: office });
            break;
          }
        }
        this.runCommandGated(msg.commandId, msg.command, msg.payload);
        break;
      case 'run.follow':
        this.runs.follow(msg.envId, msg.follow);
        break;
      case 'copy.dial':
        this.copyDialer.handle(msg);
        break;
      case 'chat.start':
        if (this.refusedReason) break;
        this.startChatGated(msg);
        break;
      case 'chat.cancel':
        this.approvals.withdraw(
          (r) =>
            r.replay.type === 'chat.start' && (r.replay.body as { chatId?: string })?.chatId === msg.chatId,
          'the server cancelled the chat',
        );
        void this.chat.handleCancel(msg.chatId);
        break;
      case 'storage.write.open':
      case 'storage.write.chunk':
      case 'storage.write.end':
      case 'storage.write.abort':
      case 'storage.delete':
      case 'storage.grant.open':
      case 'storage.grant.status':
      case 'storage.grant.finish':
      case 'storage.grant.cancel':
        this.storage.onMessage(msg);
        break;
      case 'relay.request':
        void this.relay
          .dispatch(msg)
          .then((p) => {
            if (p) this.client.send('relay.response', { ...p });
          })
          .catch(() => this.log.warn(`relay request ${msg.requestId} could not be answered`));
        break;
      case 'repo.commit.probe':
        void probeCommit({ findRepo: (n) => this.findRepo(n) }, msg)
          .then((r) => this.client.send('repo.commit.probe.result', { ...r }))
          .catch(() => this.log.warn(`commit probe ${msg.requestId} could not be answered`));
        break;
      case 'repo.ci.read':
        void readCiSources({ findRepo: (n) => this.findRepo(n) }, msg)
          .then((r) => this.client.send('repo.ci.read.result', { ...r }))
          .catch(() => this.log.warn(`CI source read ${msg.requestId} could not be answered`));
        break;
      case 'ci.log.fetch':
        // never log the text: it is the job's log
        void fetchCiLog({ logsDir: this.paths.logs }, msg)
          .then((r) => this.client.send('ci.log.fetch.result', { ...r }))
          .catch(() => this.log.warn(`CI log fetch ${msg.requestId} could not be answered`));
        break;
      case 'relay.serve.result':
        for (const r of msg.refused)
          this.log.warn(`relay integration ${r.integrationId} refused by the server: ${r.reason}`);
        break;
      default:
        break;
    }
  }

  // ---------------------------------------------------------------- local authority (R18-S, R21, R22, R30)

  /**
   * A welcome's security part (R21): cache "Only signed runners" (the next start then refuses before connecting) and run
   * the start-up check again; when it now refuses, reconnect to report it and end. Returns true when refusing.
   */
  private onWelcomeSecurity(requireSigned: boolean): boolean {
    try {
      this.narrowing.setRequireSignedRunners(
        new URL(this.opts.config.serverUrl.replace(/^ws/, 'http')).origin,
        requireSigned,
      );
    } catch (err) {
      this.log.warn(`could not cache the server's signed-runner setting: ${String(err)}`);
    }
    if (!requireSigned || !this.opts.startupCheck) return false;
    this.startupChecking = true;
    void this.opts
      .startupCheck(true)
      .then(async (d) => {
        const queued = this.checkQueue.splice(0);
        this.startupChecking = false;
        if (d.action !== 'refuse' || this.refusedReason) {
          for (const m of queued) this.onMessage(m);
          return;
        }
        this.refusedReason = d.reason;
        this.log.error(
          `start-up refused after the welcome (the server requires signed runners): ${d.reason}`,
        );
        await this.supervisor.stopAll('manager').catch(() => undefined);
        // reconnect so the hello carries the reason; the next welcome ends the process with exit 78
        await this.client.stop();
        this.client.start();
      })
      .catch((err) => {
        // the probe itself failed: the check before connecting already passed, so go on and say so
        this.log.warn(`the post-welcome start-up check failed to run: ${String(err)}`);
        const queued = this.checkQueue.splice(0);
        this.startupChecking = false;
        for (const m of queued) this.onMessage(m);
      });
    return false;
  }

  /** A server command through the local gate: run it, hold it for `guildwise-runner approve`, or refuse it. */
  private runCommandGated(
    commandId: string,
    command: RunnerCommandName,
    payload: Record<string, unknown>,
  ): void {
    const repo = (payload as { repo?: { repoId?: unknown; remoteUrlNormalized?: unknown } | null }).repo;
    if (repo) this.learnRepo(repo.repoId, repo.remoteUrlNormalized);
    const repos = (payload as { repos?: unknown }).repos;
    if (Array.isArray(repos))
      for (const r of repos as Array<{ repoId?: unknown; remoteUrlNormalized?: unknown }>)
        this.learnRepo(r.repoId, r.remoteUrlNormalized);
    this.learnRepo(payload.repoId, payload.remoteUrlNormalized);
    // display only, before the decision: a target whose first deploy is held already gets its own toggle
    if (command === 'deploy.exec') {
      const dp = DeployExecPayloadSchema.safeParse(payload);
      if (dp.success) this.deployTargetsSeen.record(dp.data);
    }
    const policy = this.authority.policy();
    // A6: the settings as they are now; a later approval applies the change only if they are still these
    if (command === 'safety.request') payload = { ...payload, base: safetyHash(policy) };
    const d = gateCommand(policy, command, payload, {
      remoteOf: (id) => this.remoteOfRepo(id),
      codeRoots: this.freshConfig().repoRoots,
      folderOk: this.ceilingFolderOk,
    });
    if (command === 'env.ensure') this.readinessOfEnsure(payload, d);
    // quiet-approvals [D3]: the checksum-verified tool downloads run now; anything else waits for one local yes
    if (d.action === 'run' && d.toolsOnly && command === 'env.ensure') {
      void this.ensureToolsOnly(commandId, payload, d.depsRepos ?? []);
      return;
    }
    if (d.action === 'run' || (d.action === 'hold' && this.authority.autoApprove?.(d.kind))) {
      // only a deploy waits for its bundle snapshot; every other command is dispatched at once, in arrival order
      if (command === 'deploy.exec')
        void this.recordApprovedBundle(command, payload).then(() =>
          this.runCommand(commandId, command, payload),
        );
      else void this.runCommand(commandId, command, payload);
      return;
    }
    if (d.action === 'refuse') {
      this.log.warn(`command ${command} refused by the local policy: ${d.reason}`);
      this.client.send('command.result', { commandId, ok: false, error: d.reason });
      return;
    }
    // grouped approvals: an environment preparation is planned first, so the hold lists exactly what a yes runs
    if (command === 'env.ensure') {
      // the split for Standard with a folder outside the code folder: the checksum-verified downloads (inside the
      // profile, and independent of the folders) run first; only the rest waits. Strict is unchanged.
      const standardSplit =
        profileOf(policy) === 'standard' &&
        !setupPending(policy) &&
        outsidePaths(policy, payload, this.freshConfig().repoRoots).length > 0;
      if (standardSplit) {
        const repos = EnvEnsurePayloadSchema.safeParse(payload);
        void this.ensureToolsOnly(
          commandId,
          payload,
          repos.success ? depsAllowedFor(policy, repos.data.repos) : [],
          d,
        );
        return;
      }
      // Strict (or setup pending): the gate's hold stands whatever the repositories need; with the organization's tool
      // policy the tool installs are left out of the held actions (the tool manager decides them when a yes runs it).
      this.holdEnvPlanned(commandId, payload, d);
      return;
    }
    const body: Record<string, unknown> = { commandId, command, payload };
    if (command === 'release.sign') {
      const p = ReleaseSignPayloadSchema.parse(payload);
      body.artefactPath = this.artefacts.find(p.releaseId, p.targetId)?.path ?? null;
    }
    if (command === 'deploy.exec') {
      // the script, env names and diff go into the item BEFORE it is held, so an immediate approve sees them
      if (this.describing.has(commandId)) return;
      this.describing.add(commandId);
      void this.describeDeploy(payload)
        .then((extra) =>
          this.holdOrAnswer(commandId, {
            decision: { ...d, detail: `${d.detail}\n\n${extra}` },
            commandId,
            replay: { type: 'command', body },
          }),
        )
        .finally(() => this.describing.delete(commandId));
      return;
    }
    this.holdOrAnswer(commandId, { decision: d, commandId, replay: { type: 'command', body } });
  }

  /** A12.4: an `env.ensure` the gate decided on goes into the readiness log (running, waiting for a yes, refused). */
  private readinessOfEnsure(payload: Record<string, unknown>, d: GateDecision): void {
    const p = EnvEnsurePayloadSchema.safeParse(payload);
    if (!p.success) return;
    const names = p.data.repos.map((x) => x.name);
    if (d.action === 'refuse') this.readiness.ensureFailed(p.data.projectId, names, d.reason);
    else if (d.action === 'hold' && !this.authority.autoApprove?.(d.kind))
      this.readiness.ensureHeld(p.data.projectId, names, d.summary, d.beyond ?? []);
    else this.readiness.ensureStart(p.data.projectId, names);
  }

  /**
   * quiet-approvals [D3]: `env.ensure` under the local `toolInstall` tick. The checksum-verified downloads run at once;
   * when the project also needs a dependency step or a tool without a checksum, the same command is then held for one
   * local yes (listing those), exactly as without the tick.
   */
  private async ensureToolsOnly(
    commandId: string,
    payload: Record<string, unknown>,
    /** A12.4: the repositories whose dependency installs run without asking (Standard, accepted at setup). */
    depsRepos: readonly string[] = [],
    /** The gate's hold when this is the Standard split (a folder outside the code folder still waits). */
    holdBase?: GateDecision,
  ): Promise<void> {
    let p: EnvEnsurePayload;
    try {
      p = CommandPayloadSchemas['env.ensure'].parse(payload);
    } catch (err) {
      this.client.send('command.result', { commandId, ok: false, error: String(err).slice(0, 500) });
      return;
    }
    try {
      const { deferredDeps, waitingOnTools, ...report } = await this.ensureEnv(p, {
        toolsOnly: true,
        ...(depsRepos.length ? { depsAllowed: (remote: string) => depsRepos.includes(remote) } : {}),
      });
      const names = p.repos.map((x) => x.name);
      if (!report.deferred?.length && holdBase?.action !== 'hold') {
        const { deferred: _d, ...result } = report;
        this.readiness.ensureEnd(p.projectId, names, report);
        this.client.send('command.result', { commandId, ok: true, result });
        return;
      }
      const held =
        holdBase?.action === 'hold'
          ? holdBase
          : heldEnvEnsure(
              this.authority.policy(),
              payload,
              report.deferred ?? [],
              (item) => deferredDeps?.[item],
              (item) => waitingOnTools?.[item],
            );
      if (held.action !== 'hold') {
        this.readiness.ensureEnd(p.projectId, names, report);
        this.client.send('command.result', { commandId, ok: true, result: report });
        return;
      }
      // grouped approvals: the rest is planned again (the downloads that ran are now ready) and held as exact actions
      this.readiness.ensureHeld(p.projectId, names, held.summary, held.beyond ?? report.deferred ?? []);
      this.holdEnvPlanned(commandId, payload, held, { ranFirst: true });
    } catch (err) {
      const error = (err instanceof Error ? err.message : String(err)).slice(0, 500);
      this.readiness.ensureFailed(
        p.projectId,
        p.repos.map((x) => x.name),
        error,
      );
      this.client.send('command.result', { commandId, ok: false, error });
    }
  }

  /**
   * Grouped approvals: holds an `env.ensure` with its plan (exact tool downloads, dependency steps and folders), so a
   * yes covers exactly those and the approved run refuses anything that changed. Under Standard (or with the download
   * tick) the checksum-verified downloads are not part of it; dependency installs always are. When planning fails the
   * item is held with no actions: a yes then installs nothing beyond what may run without one. A plan with nothing to
   * approve (`EnvPlanHold.nothingToApprove`) is not held: it runs as a yes with no approved action would run it.
   */
  private holdEnvPlanned(
    commandId: string,
    payload: Record<string, unknown>,
    base: GateDecision,
    opts: {
      ranFirst?: boolean;
      /** An approved run found a changed step: always held (else an empty plan would run and fail again, forever). */
      afterApprovedRun?: boolean;
    } = {},
  ): void {
    if (base.action !== 'hold') return;
    if (this.describing.has(commandId)) return;
    this.describing.add(commandId);
    void (async () => {
      let p: EnvEnsurePayload;
      try {
        p = CommandPayloadSchemas['env.ensure'].parse(payload);
      } catch (err) {
        this.client.send('command.result', { commandId, ok: false, error: String(err).slice(0, 500) });
        return;
      }
      const policy = this.authority.policy();
      const standard = profileOf(policy) === 'standard' && !setupPending(policy);
      let plan: EnvPlan | null = null;
      let planError: string | undefined;
      try {
        plan = await this.planEnv(p);
      } catch (err) {
        planError = (err instanceof Error ? err.message : String(err)).slice(0, 300);
        this.log.warn(`env.ensure ${p.projectId}: the plan could not be made: ${planError}`);
      }
      const depsRepos = depsAllowedFor(policy, p.repos);
      const held = envPlanHold(base, p, plan, {
        standard,
        toolDownloadsOk: toolDownloadsAllowed(policy),
        ...(depsRepos.length ? { depsAllowed: (remote: string) => depsRepos.includes(remote) } : {}),
        paths: standard
          ? outsidePaths(policy, payload, this.freshConfig().repoRoots)
          : p.access.allowedPaths.map((path) => ({ path, line: `write to ${path}` })),
        ...(opts.ranFirst ? { ranFirst: true } : {}),
        ...(planError ? { planError } : {}),
        ...(p.toolPolicy && p.orgId ? { toolsByManager: true } : {}),
        setupPending: setupPending(policy),
      });
      // nothing for a yes to approve: no hold (never after an approved run found a change, which always asks again)
      if (held.nothingToApprove && !opts.afterApprovedRun) {
        this.log.info(`env.ensure ${p.projectId}: nothing to approve; the check runs without a yes`);
        return 'run' as const;
      }
      this.holdOrAnswer(commandId, {
        decision: held.decision,
        commandId,
        replay: { type: 'command', body: { commandId, command: 'env.ensure', payload } },
        actions: held.actions,
        ranWithout: held.ranWithout,
      });
      return 'held' as const;
    })()
      .finally(() => this.describing.delete(commandId))
      .then((r) => {
        if (r !== 'run') return;
        // exactly what a yes on this hold would run: no approved action, so only what the plan lists under "runs
        // without your yes" runs; any new or changed install or dependency step is refused and held again
        this.approvedEnv.set(commandId, new Set());
        void this.runCommand(commandId, 'env.ensure', payload);
      });
  }

  /** Holds a command; if it cannot be held, the server gets an error answer instead of silence (Follow-up 3). */
  private holdOrAnswer(commandId: string, input: Parameters<Approvals['hold']>[0]): void {
    try {
      this.approvals.hold(input);
    } catch (err) {
      const why = `could not hold the command for a local approval: ${err instanceof Error ? err.message : String(err)}`;
      this.log.error(why);
      this.client.send('command.result', { commandId, ok: false, error: why.slice(0, 500) });
    }
  }

  /** REVIEW blocker 3: the deploy prompt shows the script, the env names and the diff since the last approved deploy. */
  private async describeDeploy(payload: Record<string, unknown>): Promise<string> {
    const p = DeployExecPayloadSchema.parse(payload);
    try {
      const snap = await Promise.race([
        this.deployExec.snapshot(p),
        new Promise<never>((_, no) =>
          setTimeout(() => no(new Error('reading the recipe took too long')), 60_000).unref(),
        ),
      ]);
      return describeBundle(p, snap, this.approvedBundles.get(p));
    } catch (err) {
      return `WARNING: the recipe could not be read on this computer (${err instanceof Error ? err.message : String(err)}); the run refuses anything but recipe hash ${p.hash}.`;
    }
  }

  /** The bundle a deploy runs with, kept for the next approval's diff. Best effort; never blocks the run. */
  private async recordApprovedBundle(command: string, payload: Record<string, unknown>): Promise<void> {
    if (command !== 'deploy.exec') return;
    // REVIEW S3: a deploy the local gate let run makes its target reachable from the outer box
    try {
      new DeployHosts(this.paths.root).record(DeployExecPayloadSchema.parse(payload).target.host);
    } catch {
      // advisory
    }
    try {
      const p = DeployExecPayloadSchema.parse(payload);
      const snap = await this.deployExec.snapshot(p);
      if (snap.hash === p.hash) this.approvedBundles.put(p, snap);
    } catch {
      // the run itself reports why the bundle cannot be read
    }
  }

  /** A shift start through the local gate: DevOps shifts need a local grant and (unless `auto`) a local yes [rv4-2]. */
  private startShiftGated(msg: Extract<ServerToRunner, { type: 'shift.start' }>): void {
    this.learnRepo(msg.worktree?.repoId, msg.worktree?.remoteUrlNormalized);
    if (!msg.agent?.isDevops && msg.kind !== 'devops') {
      void this.supervisor.handleStart(msg);
      return;
    }
    const policy = this.authority.policy();
    const orgId = msg.orgId ?? '';
    if (orgId && msg.kind === 'devops') this.devopsOrgsSeen.add(orgId);
    const granted = this.authority.devopsGranted(orgId, msg.agent.agentId);
    // quiet-approvals R1-R3: decided here, locally; the server can ask, never choose. Routed (and remembered, R2) as it
    // will run: with the access narrowed to the local grants, so a box shift handed back is the same job
    const beyond = msg.devops?.access ? beyondCeiling(policy, msg.devops.access, this.ceilingFolderOk) : [];
    // A12.3: one local step per missing folder (or Docker), whatever the number of requests that ask for it; it drops
    // by itself once the ceiling covers it
    if (msg.devops?.requestId && msg.devops.access)
      for (const b of beyondCeilingItems(policy, msg.devops.access, this.ceilingFolderOk))
        this.approvals.needStep({
          key:
            b.kind === 'docker'
              ? 'devops.ceiling:docker'
              : `devops.ceiling:folder:${createHash('sha256').update(b.path).digest('hex').slice(0, 16)}`,
          kind: 'devops.ceiling',
          summary:
            b.kind === 'docker'
              ? 'DevOps asked for Docker, above the limit set on this computer'
              : `DevOps asked for the folder ${b.path}, above the limit set on this computer`,
          match: b.kind === 'docker' ? ['docker'] : ['folder', b.path],
          shiftId: msg.shiftId,
        });
    if (beyond.length)
      this.log.info(
        `DevOps request ${msg.devops?.requestId?.slice(0, 8)}: ${beyond.join(', ')} needs a change on this computer (Approvals on this computer, "The most DevOps may get"); it runs without it`,
      );
    // gate-fixes-1 F3 (B1): decided ONCE, here: a request shift reaches Docker only through the gatekeeper (`proxy`), so held
    // bodies and remembered (R2) jobs carry that value; the later re-narrowing can only lower it
    msg = this.narrowShift(msg, isRequestShift(msg) ? 'proxy' : 'direct');
    // e2e-found-fixes B1 (b): first sight, recorded synchronously before routing (two starts never both pass)
    const requestId = msg.kind === 'devops' ? msg.devops?.requestId : undefined;
    const firstSight = !!requestId && !this.seenDevopsRequests.has(requestId);
    if (requestId) {
      this.seenDevopsRequests.add(requestId);
      while (this.seenDevopsRequests.size > 5000)
        this.seenDevopsRequests.delete(this.seenDevopsRequests.values().next().value as string);
    }
    if (requestId && this.refuseCancelledStart(msg, requestId)) return;
    // e2e-found-fixes S4: one active shift per DevOps request: a second one (box or outside) would share its folder
    if (this.busyRequest(msg)) return;
    // GWP-509: a runtime that cannot host the DevOps box here at all (Codex in its own sandbox) is refused before routing:
    // no "fix the box" step, nothing held, no yes asked for work the runtime would refuse
    const runtimeProblem = devopsRuntimeProblem(msg.agent.runtime, this.devopsEnvOf(msg));
    if (runtimeProblem) {
      this.supervisor.refuseStart(msg.shiftId, `runtime_role_refused: ${runtimeProblem}`);
      return;
    }
    const route = routeDevopsShift(policy, msg, {
      granted,
      approved: this.approved(),
      boxMissing: this.boxMissing(msg),
      boxBroken: this.boxBroken(msg),
      crossRequestOk: (id, agentId) => firstSight && id === requestId && this.crossRequestOk(id, agentId),
      scanInBox: devopsScanInBox(msg.agent.runtime),
      prepInBox: msg.agent.runtime === 'claude-code' || devopsPrepInBox(msg.agent.runtime),
      prepBoxMissing: this.adapters.get(msg.agent.runtime)?.prepBoxMissing?.() ?? null,
    });
    if (route.route === 'refuse') {
      const broken = this.boxBroken(msg) ? this.boxMissing(msg) : null;
      if (broken) this.askBoxFix(broken);
      // what the server offers becomes a suggestion for `guildwise-runner setup` (W9), never a grant
      // easy-runner-setup: the exact command that gives this grant, by name in the summary
      if (orgId && msg.agent.agentId && /^[0-9a-f-]{36}$/i.test(orgId)) {
        const offer = readSetupOffers(this.paths.root).find((o) => o.orgId === orgId);
        this.approvals.needStep({
          key: `devops.grant:${orgId}`,
          kind: 'devops.grant',
          summary: `let ${offer?.orgName ?? 'this organisation'}'s DevOps helper "${msg.agent.name}" work on this computer`,
          verb: 'devops grant',
          args: [orgId, '--agent', msg.agent.agentId],
          shiftId: msg.shiftId,
        });
      }
      if (orgId)
        try {
          recordSetupOffer(this.paths.root, {
            orgId,
            orgName: `organization ${orgId.slice(0, 8)}`,
            role: 'unknown',
            devopsAgentId: msg.agent.agentId,
          });
        } catch (err) {
          this.log.warn(`could not record the DevOps offer for setup: ${String(err)}`);
        }
      this.supervisor.refuseStart(msg.shiftId, route.reason, this.blockedOpts(msg, route.blocked));
      return;
    }
    // GWP-443: work this runtime or backend cannot do (outside the inner box on opencode, outside any box on a backend
    // model) is refused here, naming the guarantee, before anything is held: never a yes the runtime then refuses
    const workProblem = devopsRouteProblem(route, msg, this.guardShellMissingOf(msg), this.devopsEnvOf(msg));
    if (workProblem) {
      this.supervisor.refuseStart(msg.shiftId, `runtime_role_refused: ${workProblem}`);
      return;
    }
    switch (route.route) {
      case 'asBefore':
      case 'scan':
        void this.supervisor.handleStart(this.narrowShift(msg));
        return;
      case 'box':
        // REVIEW B-2: a box run writes the request folder an outside run would work in: it voids the request's remembered yes
        if (requestId)
          try {
            this.approved().drop(requestId);
          } catch (err) {
            this.log.warn(
              `could not forget the approved DevOps job of a request that ran in the box: ${String(err)}`,
            );
          }
        {
          const held = requestId ? this.approvals.heldOfRequest(requestId) : undefined;
          const recheck: RecheckFacts | undefined =
            msg.devops?.recheck || held
              ? {
                  ...(held ? { heldSince: held.createdAt } : {}),
                  ...(msg.devops?.attempt ? { attempt: msg.devops.attempt } : {}),
                }
              : undefined;
          void this.supervisor.handleStart(this.narrowShift(msg, 'proxy'), undefined, {
            devopsMode: 'box',
            ...(recheck ? { recheck } : {}),
          });
        }
        return;
      case 'outside':
        this.log.info(
          `DevOps shift ${msg.shiftId.slice(0, 8)} runs outside the box: ${route.why === 'r2' ? 'the exact job approved on this computer' : 'the resume of a job approved on this computer, for commands its session asked for'}`,
        );
        if (route.adopt && requestId)
          try {
            this.approved().adopt(route.adopt, requestId, route.msg);
          } catch (err) {
            this.log.warn(`could not note the approved DevOps job under its new request: ${String(err)}`);
          }
        this.outsideRuns.set(msg.shiftId, route.key);
        void this.supervisor.handleStart(this.narrowShift(route.msg, 'proxy'), undefined, {
          devopsMode: 'outside',
        });
        return;
      case 'hygiene':
        if (
          route.decision.action === 'run' ||
          (route.decision.action === 'hold' && this.authority.autoApprove?.(route.decision.kind))
        ) {
          void this.supervisor.handleStart(msg, undefined, { devopsMode: 'hygiene' });
          return;
        }
        if (route.decision.action === 'hold') this.holdDevopsShift(msg, route.decision);
        return;
      case 'hold':
        if (this.authority.autoApprove?.(route.decision.kind)) {
          void this.supervisor.handleStart(this.narrowShift(msg));
          return;
        }
        this.holdDevopsShift(msg, route.decision);
        return;
    }
  }

  /**
   * quiet-approvals R5-B1: a folder a Desk click asks for passes only by its real location under a ceiling root, never on
   * the never-list.
   */
  private readonly ceilingFolderOk = (path: string, roots: readonly string[]): boolean =>
    checkFolder(
      path,
      roots,
      {
        home: homedir(),
        policyRoot: this.opts.policyDir ?? policyDir(),
        worktrees: this.paths.worktrees,
        runnerRoot: this.paths.root,
      },
      // gate-fixes-5: an Always folder that does not exist yet passes (the outer box makes it, under the ceiling only)
      { allowMissing: true },
    ).ok;

  /**
   * p8: the write folders a LOCAL "Yes, and always for these folders" remembered for (organization, DevOps engineer),
   * only while that engineer is still granted the organization here, each re-checked against the current ceiling and
   * never-list. The box start opens each one again through `openGrants` (deny lists, realpath, fd/fstat).
   */
  private rememberedWrites(orgId: string, agentId: string): string[] {
    const policy = this.authority.policy();
    if (!orgId || !agentId || policy.devops.agents[orgId] !== agentId) return [];
    const e = policy.devops.writeFolders?.[orgId];
    if (!e || e.agentId !== agentId) return [];
    return e.folders.filter((p) => this.ceilingFolderOk(p, policy.ceiling.mountRoots));
  }

  /**
   * e2e-found-fixes B1 (a) and (c): an exact job approved under another request may run outside under `requestId` only
   * when the owner did not refuse this request here (24 h) and its request folder is new: the folder is created here,
   * without `recursive`, at the path the supervisor uses (an existing one, or an existing temp folder, means the box).
   * (b), first sight, is checked by the caller before this. The folder is claimed last, so a refused request never
   * claims one.
   */
  private crossRequestOk(requestId: string, agentId: string): boolean {
    const refusedAt = this.refusedRequests.get(requestId);
    if (refusedAt !== undefined && Date.now() - refusedAt < 24 * 3_600_000) return false;
    if (!/^[0-9a-f-]{36}$/i.test(requestId) || !agentId) return false;
    try {
      const sb = sandboxFor(this.paths, agentId);
      if (existsSync(join(sb.tmp, requestId))) return false;
      const dir = devopsRequestDir(sb.root, requestId);
      mkdirSync(dirname(dir), { recursive: true, mode: 0o700 });
      mkdirSync(dir, { mode: 0o700 });
      return true;
    } catch {
      // EEXIST (the request ran here before) or any other failure: the box
      return false;
    }
  }

  /**
   * e2e-found-fixes B2: the pin check of the agents' PATH, for `aom devops install`: the toolchains DevOps registered that
   * wait for the owner's yes, the tree pin of the box-writable tool folders, and which of those roots a path lies under.
   */
  private toolGate(): ToolGate {
    // tool-pin-lib S1: every guarded root, the Guildwise folder and the user's own
    const roots = allGuarded(this.guard()).flatMap((r) => {
      try {
        return [realpathSync(r)];
      } catch {
        return [];
      }
    });
    return {
      waiting: this.toolchains.waiting().map(({ entry, hash }) => ({
        name: entry.name,
        hash,
        dirs: [...entry.binDirs, ...entry.readDirs],
      })),
      treeOk: (d) => (this.toolchains.treeOk ? this.toolchains.treeOk(d) : true),
      guardedRootOf: (p) => {
        let real: string;
        try {
          real = realpathSync(p);
        } catch {
          return null;
        }
        return roots.find((r) => underRoot(real, r)) ?? null;
      },
    };
  }

  /**
   * e2e-found-fixes S4 (REVIEW S-1): one active shift per DevOps request, also on the paths that start a shift after a
   * hold. True when it answered busy.
   */
  private busyRequest(msg: Extract<ServerToRunner, { type: 'shift.start' }>): boolean {
    const requestId = msg.kind === 'devops' ? msg.devops?.requestId : undefined;
    if (!requestId || !this.supervisor.devopsRequestActive(requestId, msg.shiftId)) return false;
    this.supervisor.refuseBusy(
      msg.shiftId,
      `another shift of DevOps request ${requestId.slice(0, 8)} is still running on this computer`,
    );
    return true;
  }

  /**
   * GWP-32: a start of a cancelled attempt is refused (the cancel can arrive while the server is still sending the
   * start); a higher attempt is a retry: it forgets the cancel, an earlier refusal and every remembered yes of the
   * request, so a retry never runs on an older yes.
   */
  private refuseCancelledStart(
    msg: Extract<ServerToRunner, { type: 'shift.start' }>,
    requestId: string,
  ): boolean {
    const attempt = msg.devops?.attempt ?? 1;
    const cancelled = this.cancelledRequests.get(requestId);
    if (attempt > (this.startedAttempts.get(requestId) ?? 0)) {
      this.startedAttempts.set(requestId, attempt);
      while (this.startedAttempts.size > 1000)
        this.startedAttempts.delete(this.startedAttempts.keys().next().value as string);
    }
    if (cancelled && attempt <= cancelled.attempt) {
      this.supervisor.refuseStart(msg.shiftId, `cancelled by ${cancelled.by}`);
      return true;
    }
    if (cancelled) this.cancelledRequests.delete(requestId);
    const refused = this.refusedAttempts.get(requestId);
    if (refused !== undefined && attempt > refused) {
      this.refusedRequests.delete(requestId);
      this.refusedAttempts.delete(requestId);
    }
    if (attempt > 1 && (cancelled || refused !== undefined)) this.approved().drop(requestId);
    return false;
  }

  /**
   * GWP-32 `devops.cancel`: the request was cancelled in the web app. Drops its held item, forgets a remembered yes,
   * stops a shift that is running for it and refuses a later start of the same attempt. Idempotent; a cancel of an
   * attempt older than one already started here is ignored.
   */
  private cancelDevopsRequest(p: {
    requestId: string;
    attempt: number;
    by: string;
    shiftId?: string;
    reason?: 'no_longer_needed';
    keepShiftId?: string;
  }): {
    dropped: number;
    stopped: boolean;
  } {
    // a late cancel of an older attempt never touches a retry that already reached this runner
    const started = this.startedAttempts.get(p.requestId);
    if (started !== undefined && started > p.attempt) {
      this.log.info(
        `DevOps request ${p.requestId.slice(0, 8)}: ignoring the cancel of attempt ${p.attempt} (attempt ${started} runs)`,
      );
      return { dropped: 0, stopped: false };
    }
    const prev = this.cancelledRequests.get(p.requestId);
    if (!prev || prev.attempt < p.attempt) {
      this.cancelledRequests.set(p.requestId, { attempt: p.attempt, by: p.by });
      while (this.cancelledRequests.size > 1000)
        this.cancelledRequests.delete(this.cancelledRequests.keys().next().value as string);
    }
    const closed = p.reason === 'no_longer_needed';
    const dropped = this.approvals.withdrawRequest(
      p.requestId,
      closed ? `no longer needed (checked by ${p.by})` : `cancelled by ${p.by}`,
    );
    this.approvals.clearStep(`devops.ceiling:${p.requestId}`);
    this.blocked.delete(p.requestId);
    this.approved().drop(p.requestId);
    const shiftId = this.supervisor.devopsShiftOfRequest(p.requestId) ?? p.shiftId;
    const stopped = !!shiftId && this.supervisor.hasShift(shiftId);
    if (shiftId && shiftId === p.keepShiftId) {
      this.log.info(
        `DevOps request ${p.requestId.slice(0, 8)} closed as no longer needed (checked by ${p.by}): its shift ${shiftId.slice(0, 8)} ends on its own`,
      );
      return { dropped, stopped: false };
    }
    if (shiftId) {
      this.log.info(
        `DevOps request ${p.requestId.slice(0, 8)} ${closed ? 'closed as no longer needed' : 'cancelled'} by ${p.by}: stopping shift ${shiftId.slice(0, 8)}`,
      );
      void this.supervisor.handleStop(shiftId, 'manager');
    }
    return { dropped, stopped };
  }

  /** GWP-34: the re-check sessions running now: request id -> shift id. */
  private rechecking = new Map<string, string>();
  private lastRecheckScan = 0;

  /** The request id of a held DevOps task that may be re-checked in the box (a plain request, not hygiene/scan/run/conflict). */
  private recheckableRequest(
    r: HeldRecord,
  ): { requestId: string; msg: Extract<ServerToRunner, { type: 'shift.start' }> } | null {
    if (r.kind !== 'devops.task' || r.state !== 'held' || r.replay.type !== 'shift.start') return null;
    const msg = r.replay.body as Extract<ServerToRunner, { type: 'shift.start' }>;
    const d = msg.devops;
    if (msg.kind !== 'devops' || !msg.agent?.isDevops || !d?.requestId) return null;
    if (d.hygiene || d.run || d.scan || d.scanKind || d.conflictCard || d.conflictRepo) return null;
    return { requestId: d.requestId, msg };
  }

  /**
   * GWP-34: one short re-check session in the safety box for a request that waits for a yes: after 30 minutes, then every
   * 2 hours. It only closes the request as no longer needed or notes that it is still needed; it never runs or approves it.
   */
  private maybeRecheckHeld(): void {
    const now = Date.now();
    if (now - this.lastRecheckScan < (this.opts.recheckScanMs ?? 60_000)) return;
    this.lastRecheckScan = now;
    if (this.rechecking.size > 0) return;
    for (const r of this.approvals.list()) {
      const c = this.recheckableRequest(r);
      if (!c) continue;
      if (now - Date.parse(r.createdAt) < DEVOPS_RECHECK_AFTER_MS) continue;
      if (r.recheckedAt && now - Date.parse(r.recheckedAt) < DEVOPS_RECHECK_EVERY_MS) continue;
      if (this.cancelledRequests.has(c.requestId)) continue;
      if (this.boxMissing(c.msg) || this.boxBroken(c.msg)) continue;
      if (this.supervisor.devopsRequestActive(c.requestId, c.msg.shiftId)) continue;
      if (!this.supervisor.hasFreeSlot()) return; // try again on a later scan
      this.approvals.markRechecked(r.id, new Date(now).toISOString());
      this.rechecking.set(c.requestId, c.msg.shiftId);
      this.log.info(
        `held devops.task ${r.id}: re-checking whether request ${c.requestId.slice(0, 8)} is still needed`,
      );
      void this.supervisor
        .handleStart(this.narrowShift(c.msg, 'proxy'), undefined, {
          devopsMode: 'box',
          recheckOnly: true,
          startedSent: true,
          recheck: { heldSince: r.createdAt },
        })
        .catch((err) => {
          this.log.warn(`re-check of ${r.id} failed: ${String(err)}`);
        })
        // whatever happened, the re-check is over: a yes is no longer deferred and the next one may start
        .finally(() => this.rechecking.delete(c.requestId));
      return; // one at a time
    }
  }

  /** A yes arrived while a re-check of that request runs: stop it; the record stays approved and runs on a later poll. */
  private deferForRecheck(r: HeldRecord): boolean {
    const key = requestKeyOf(r);
    const id = key?.startsWith('devops:') ? key.slice('devops:'.length) : undefined;
    const shiftId = id ? this.rechecking.get(id) : undefined;
    if (!id || !shiftId) return false;
    void this.supervisor.handleStop(shiftId, 'manager');
    return true;
  }

  private recheckDone(
    msg: Extract<ServerToRunner, { type: 'shift.start' }>,
    res: { verdict: 'not_needed' | 'still_needed' | 'none'; checked?: string },
  ): void {
    const requestId = msg.devops?.requestId;
    if (!requestId) return;
    this.rechecking.delete(requestId);
    // only a close voids the request's remembered yes; a deferred re-check keeps the owner's yes for the next poll
    if (res.verdict === 'not_needed')
      try {
        this.approved().drop(requestId);
      } catch {
        // advisory
      }
    const held = this.approvals.heldOfRequest(requestId);
    if (res.verdict === 'not_needed') {
      this.approvals.withdrawRequest(requestId, 'no longer needed (re-checked by DevOps)');
      this.log.info(`held devops.task of request ${requestId.slice(0, 8)} re-checked: no longer needed`);
    } else if (res.verdict === 'still_needed' && held) {
      this.approvals.annotate(
        held.id,
        `Re-checked by DevOps at ${new Date().toISOString()}: still needed. ${res.checked ?? ''}`.trim(),
      );
      this.log.info(`held devops.task ${held.id} re-checked: still needed (${res.checked ?? ''})`);
    } else {
      this.log.info(`held devops.task of request ${requestId.slice(0, 8)} re-check ended without an answer`);
    }
  }

  /** The exact-job memory (R2), created on first use. */
  private approved(): ApprovedRequests {
    this.approvedRequests ??= ApprovedRequests.forRoot(
      this.paths.root,
      this.opts.policyDir ?? policyDir(),
      (m) => this.log.warn(m),
    );
    return this.approvedRequests;
  }

  /** quiet-approvals [B2] (fail closed): why the DevOps box cannot start for this shift here, or null. */
  /** REVIEW S4: the runtime builds the box but cannot here (an approved run would fail the same way). */
  private boxBroken(msg: BoxMsg): boolean {
    const adapter = this.adapters.get(msg.agent.runtime);
    return !!adapter?.boxMissing && adapter.boxMissing(boxAgentOf(msg)) !== null;
  }

  /** REVIEW S4: one Desk step that says why DevOps cannot work here and how to fix it. */
  private askBoxFix(reason: string): void {
    this.approvals.needStep({
      key: 'devops.box',
      kind: 'devops.box',
      summary: `DevOps cannot work on this computer yet: ${reason}`.slice(0, 300),
      verb: 'setup',
    });
  }

  private boxMissing(msg: BoxMsg): string | null {
    const adapter = this.adapters.get(msg.agent.runtime);
    if (!adapter) return `the ${msg.agent.runtime} runtime is not set up on this computer`;
    if (!adapter.boxMissing) return `the ${msg.agent.runtime} runtime has no safety box`;
    return adapter.boxMissing(boxAgentOf(msg));
  }

  /**
   * One held `devops.task` for a DevOps shift (UAT 1.10.0 finding 3): accepted (it waits here, for the person at the
   * machine), one held item per request, and a request refused here stays refused for 24 hours.
   */
  private holdDevopsShift(
    msg: Extract<ServerToRunner, { type: 'shift.start' }>,
    d: Extract<GateDecision, { action: 'hold' }>,
    writes?: string[],
  ): void {
    const requestId = msg.devops?.requestId;
    const refusedAt = requestId ? this.refusedRequests.get(requestId) : undefined;
    if (requestId && refusedAt !== undefined) {
      if (Date.now() - refusedAt < 24 * 3_600_000) {
        this.supervisor.refuseStart(msg.shiftId, 'refused on this computer earlier', {
          refusedLocally: true,
        });
        return;
      }
      this.refusedRequests.delete(requestId);
      this.refusedAttempts.delete(requestId);
    }
    this.client.send('shift.accepted', { shiftId: msg.shiftId });
    if (requestId) this.blocked.delete(requestId);
    // gate-fixes-3 (S1): a local yes on a DevOps request can run it outside the box (runApproved): say what that adds
    const grant = requestId ? this.outsideGrantLines(msg) : '';
    this.approvals.hold({
      decision: grant ? { ...d, detail: `${d.detail}\n${grant}` } : d,
      // p3 card 8 (S3): the write folders beside the body, never inside it (the R2 record and `rebind` never carry them)
      replay: { type: 'shift.start', body: msg, ...(writes?.length ? { writes } : {}) },
      ...(requestId ? { requestKey: `devops:${requestId}` } : {}),
    });
  }

  /**
   * gate-fixes-3 (c): what an approved outside run may write in the Guildwise tool folder: new `<tool>/<version>` folders
   * in `<tcRoot>/devops`, only with the local "download tools" tick and setup done, Linux only; the pinned DevOps subroots
   * stay read-only. Null: no toolchain write.
   */
  private toolchainWrite(): import('./adapters/types.ts').ToolchainWrite | null {
    if (this.platform() !== 'linux') return null;
    const root = this.opts.toolchainsRoot ?? toolchainsRoot();
    const dir = toolchainWriteDir(this.authority.policy(), root);
    return dir ? { root, dir, pinned: this.treePins.pinnedSubroots() } : null;
  }

  /**
   * gate-fixes-3 (S1): the runner's own lines about what an approved outside run gets beyond what the helper wrote (never
   * built from its words): GitHub's download hosts and the DevOps tools folder, both only with the "download tools" tick.
   */
  private outsideGrantLines(msg: Extract<ServerToRunner, { type: 'shift.start' }>): string {
    const w = this.toolchainWrite();
    // GWP-519: a runtime whose outer box cannot write the tool folder (opencode) is never told it may
    if (!w || this.outerBoxLacksOf(msg).toolWrite) return '';
    return [
      '',
      'Outside the box it may also (set by this computer, not by the helper):',
      `  - reach GitHub's download hosts: ${GITHUB_ASSET_HOSTS.join(', ')}`,
      `  - write new tools in ${w.dir}/<tool>/<version>; they wait for \`toolchain approve\``,
    ].join('\n');
  }

  /** GWP-519: why the guard shell of the agent's runtime cannot run here (its adapter's probe), or null. */
  private guardShellMissingOf(msg: { agent: { runtime: string } }): string | null {
    return this.adapters.get(msg.agent.runtime)?.guardShellMissing?.() ?? null;
  }

  /** GWP-509: where the agent's runtime runs here, for the DevOps rule (Codex: its harness sandbox or its own). */
  private devopsEnvOf(msg: {
    agent: { runtime: string };
  }): Pick<RuntimeEnvironment, 'harness' | 'runtimeVersion' | 'platform'> {
    // GWP-934: the OS too, so a runtime whose DevOps box is Linux-only is refused plainly on a Mac (nothing parked)
    const env = {
      platform: this.platform(),
      ...(this.adapters.get(msg.agent.runtime)?.devopsEnvironment?.() ?? {}),
    };
    // GWP-650: the runner always knows the version of a runtime with proven versions: no adapter (the program is not
    // installed here) or no version from it reads as unreadable, which is refused (deny by default)
    if (RUNTIME_GUARANTEES[msg.agent.runtime]?.devopsProvenVersions && env.runtimeVersion === undefined)
      return { ...env, runtimeVersion: null };
    return env;
  }

  /** GWP-519: what the agent's runtime's outer box cannot provide yet (nothing for Claude Code). */
  private outerBoxLacksOf(msg: { agent: { runtime: string } }): { docker?: string; toolWrite?: string } {
    return this.adapters.get(msg.agent.runtime)?.outerBoxLacks?.() ?? {};
  }

  /** GWP-519: the one outer rule (routing, the backstop and the box messages). */
  private outerProblem(msg: { agent: { runtime: string; model: string } }): string | null {
    return devopsOuterProblem(msg, this.guardShellMissingOf(msg), this.devopsEnvOf(msg));
  }

  /** GWP-519: the way out of a tool install: the outer rule, or the runtime's outer box that cannot write the tool folder. */
  private toolOuterProblem(msg: { agent: { runtime: string; model: string } }): string | null {
    return this.outerProblem(msg) ?? this.outerBoxLacksOf(msg).toolWrite ?? null;
  }

  /**
   * quiet-approvals R1: a box session asked to work outside the box (`aom devops-outside`). The same shift start is held
   * as one `devops.task` naming what it needs and why; `devopsRequests: auto` runs it outside at once (the owner's
   * opt-out). Approving runs it outside the box and remembers the exact job (R2).
   */
  private holdOutside(
    msg: Extract<ServerToRunner, { type: 'shift.start' }>,
    ask: { why: string; needs: string; writes?: string[] },
  ): void {
    // GWP-443/519: a runtime, backend or computer that cannot run the outer box: refused, never held
    const outer = this.outerProblem(msg);
    if (outer) {
      this.supervisor.refuseStart(msg.shiftId, `runtime_role_refused: ${outer}`);
      return;
    }
    this.leftBox.add(msg.shiftId);
    const policy = this.authority.policy();
    const orgId = msg.orgId ?? '';
    const d = gateDevopsShift(
      policy,
      devopsShiftInput(msg),
      this.authority.devopsGranted(orgId, msg.agent.agentId),
    );
    if (d.action === 'refuse') {
      this.supervisor.refuseStart(msg.shiftId, d.reason, this.blockedOpts(msg, d.blocked));
      return;
    }
    if (d.action === 'run' || this.authority.autoApprove?.(d.kind)) {
      if (this.busyRequest(msg)) return;
      // p3 card 8: no local yes here, so no `--write` folder is opened (the helper was told so at its ask)
      void this.supervisor.handleStart(this.narrowShift(msg, 'proxy'), undefined, {
        devopsMode: 'outside',
        startedSent: true,
      });
      return;
    }
    // p3 card 8 (S2): the runner's own line on what the yes also opens comes FIRST, above the helper's untrusted text, and
    // the one-line summary (lists, the Desk) says it too
    const writes = ask.writes?.length ? ask.writes : undefined;
    const mark = writes ? ` + writes ${writes.length} folder${writes.length === 1 ? '' : 's'}` : '';
    const writeLine = writes
      ? `Approving also opens for writing, for this request only:\n${writes.map((w) => `  ${w}`).join('\n')}\n\n`
      : '';
    this.holdDevopsShift(
      msg,
      {
        ...d,
        summary: `${`DevOps helper ${msg.agent.name} needs to work outside the safety box: ${ask.needs}`.slice(0, 300 - mark.length)}${mark}`,
        detail: `${writeLine}asks to work outside the safety box (as received from the helper, untrusted):\n  needs: ${ask.needs}\n  why:   ${ask.why}\n\n${d.detail}`,
      },
      writes,
    );
  }

  /** p3 card 8 (c): a box shift that asks to leave runs outside without a local yes (as `holdOutside` decides). */
  private outsideRunsUnasked(msg: Extract<ServerToRunner, { type: 'shift.start' }>): boolean {
    const d = gateDevopsShift(
      this.authority.policy(),
      devopsShiftInput(msg),
      this.authority.devopsGranted(msg.orgId ?? '', msg.agent.agentId),
    );
    return d.action === 'run' || (d.action === 'hold' && this.authority.autoApprove?.(d.kind) === true);
  }

  /** Why DevOps has no Docker on this computer (the local ceiling, or no daemon for the policy), or null. */
  private dockerUnavailableReason(): string | null {
    return dockerUnavailableFor(this.authority.policy(), process.getuid?.() ?? null);
  }

  /** `ci.run`: the CI executor with the sandbox launch, the job secrets (grant + local yes) and a test Postgres per job. */
  private createPostMergeRuns(): PostMergeRuns {
    const cfg = this.opts.config;
    return new PostMergeRuns({
      root: this.paths.root,
      logsDir: this.paths.logs,
      findRepo: (n) => this.findRepo(n),
      checkLaunch: (o) => this.runs.checkLaunch(o),
      prepare: prepareAdapter({ trustLockfile: cfg.prepTrustLockfile !== false }),
      services: (declared) =>
        allowedServices(decidePostMergeServices(declared, process.platform, this.supervisor.runnerPorts())),
      busy: () =>
        this.supervisor.checksBusy() || this.ciExec.inFlight() > 0 || !this.supervisor.hasFreeSlot(),
      send: (type, payload) => void this.client.send(type as never, payload as never),
      progressSteps: () => this.serverFeatures.has(POST_MERGE_PROGRESS_FEATURE),
      docker: defaultDockerCli(),
      localDockerOff: () => localRunDockerOff(this.authority.policy()),
      log: this.log,
    });
  }

  /** `mergecheck.run`: the job goes to the merge-check service over its socket; the base is origin's tip in the clone. */
  private createMergeCheckCommands(): MergeCheckCommands {
    return new MergeCheckCommands({
      service: new MergeCheckClient(mergeCheckSocket(this.paths.root)),
      originTip: async (remote, branch) => {
        const repo = await this.findRepo(remote);
        if (!repo) return { why: `no local clone for ${remote}` };
        const a = await originAuth(repo.localPath, this.scopeFor(null).auth).catch(() => null);
        if (a) await git(repo.localPath, [...a.args, 'fetch', '--', 'origin', branch], { env: a.env });
        const sha = await originTip(repo.localPath, branch, a ?? undefined);
        return sha ? { sha } : { why: `origin has no branch ${branch}` };
      },
      treeOf: cloneTreeOf((n) => this.findRepo(n)),
      progress: (p) => void this.client.send('mergecheck.progress' as never, p as never),
    });
  }

  /**
   * `mergecheck.land`: lands exactly the tested chain (GWP-592 section 4.7). Each card is checked as a finalize would,
   * with the same credentials and worktree hold, but not rebased; one push of the final merge commit.
   */
  private async landMergeChecked(p: MergeCheckLandPayload): Promise<MergeCheckLandResult> {
    const first = p.cards[0]!.finalize;
    const answer = (error: string): MergeCheckLandResult => ({
      landingId: p.landingId,
      cards: [{ cardId: first.cardId, ok: false, action: 'merge', error }],
    });
    const repo = await this.findRepo(first.remoteUrlNormalized);
    if (!repo) return answer(`no local clone for ${first.remoteUrlNormalized}`);
    const cards = [];
    for (const c of p.cards) {
      const f = c.finalize;
      const scope = this.scopeFor(f.postAs);
      const sshRefusal = appOriginRefusal(scope, repo.remoteUrl);
      if (sshRefusal) return answer(sshRefusal);
      const input: CompletionInput = {
        payload: f,
        repoPath: repo.localPath,
        appProbe: this.appProbe,
        worktreePath: this.paths.worktreePath(f.projectKey, f.ref, f.projectId),
        worktreesDir: this.paths.worktrees,
        integrationDir: this.paths.integration,
        ledger: BranchLedger.forRoot(this.paths.root, (m) => this.log.warn(m)),
        pr: this.opts.prCreator ?? forgePrCreator(scope.forgeEnv),
        auth: scope.auth,
        renew: scope.renew,
        rules:
          this.opts.branchRules ??
          ((cwd, branch, forge) => branchRulesFor(scope.forgeEnv, cwd, branch, forge)),
      };
      cards.push({ input, sha: c.sha });
    }
    const r = await landChain({
      baseSha: p.baseSha,
      tree: p.tree,
      cards,
      hold: (card, fn) => withWorktreeHeld(card.input.worktreePath, 'finalize', fn),
    });
    if (r.cards.some((c) => c.ok))
      void this.sync.sync({
        repoId: first.repoId,
        remoteUrlNormalized: first.remoteUrlNormalized,
        workingBranch: first.baseBranch,
      });
    return {
      landingId: p.landingId,
      ...(r.baseMoved ? { baseMoved: true } : {}),
      ...(r.baseNow ? { baseNow: r.baseNow } : {}),
      ...(r.treeMismatch ? { treeMismatch: true } : {}),
      cards: r.cards.map((c, i) => ({ ...c, cardId: p.cards[(r.firstIndex ?? 0) + i]!.finalize.cardId })),
    };
  }

  /** `suite.run`: launches go through `RunManager.suiteLaunch`, never the agent's sandbox. */
  private createSuiteJobs(): SuiteJobs {
    const cfg = this.opts.config;
    return new SuiteJobs({
      root: this.paths.root,
      logsDir: this.paths.logs,
      findRepo: (n) => this.findRepo(n),
      exec: async (o) => {
        let l: Awaited<ReturnType<RunManager['suiteLaunch']>> | undefined;
        try {
          l = await this.runs.suiteLaunch({
            key: o.key,
            worktree: o.cwd,
            argv: o.argv,
            runsIn: o.runsIn,
            ...(o.runId ? { runId: o.runId } : {}),
            extraEnv: o.env,
          });
          return await capture(l as never, o.cwd, o.timeoutMs, o.signal, nodeSpawn, { lowPriority: true });
        } catch (err) {
          return { output: '', exitCode: null, timedOut: false, aborted: false, spawnError: String(err) };
        } finally {
          if (l?.tmp) rmSync(l.tmp, { recursive: true, force: true });
        }
      },
      prepare: (o) => {
        const prepare = prepareAdapter({ trustLockfile: cfg.prepTrustLockfile !== false });
        return prepare({
          worktree: o.worktree,
          ...(o.projectPath ? { projectPath: o.projectPath } : {}),
          launch: (argv, key) =>
            this.runs.checkLaunch({
              key: `suite-prep-${key}`,
              worktree: o.worktree,
              argv,
              network: 'none',
            }) as never,
        });
      },
      busy: () =>
        this.supervisor.checksBusy() || this.ciExec.inFlight() > 0 || !this.supervisor.hasFreeSlot(),
      dockerOff: () => localRunDockerOff(this.authority.policy()),
      send: (type, payload) => void this.client.send(type as never, payload as never),
      progressSteps: () => true,
      log: this.log,
    });
  }

  private createCiExecutor(): CiExecutor {
    const instance = () => createHash('sha256').update(this.paths.root).digest('hex').slice(0, 16);
    const cfg = this.opts.config;
    const ciExec = new CiExecutor({
      root: this.paths.root,
      logsDir: this.paths.logs,
      vaults: this.vaults,
      findRepo: (n) => this.findRepo(n),
      launcher: this.docsPrepLauncher,
      checkLaunch: (o) => this.runs.checkLaunch(o),
      secretsFor: (p, job) =>
        ciJobSecrets(
          {
            projectId: p.projectId,
            repoName: p.repo.name,
            path: p.path,
            sha256: p.sha256,
            computer: hostname(),
            grants: p.grants,
            approvals: new CiSecretApprovals(this.opts.policyDir ?? policyDir()),
            valuesFor: (names) => this.deploySecrets.valuesFor(p.projectId, names).values,
            isHeld: (key) => ciSecretHeldIn(this.approvals.list(), key),
            hold: (h) => {
              // a newer CI checks version replaces the older waiting release of the same slot (approving the old
              // one later would overwrite the release of the newer version)
              const older = (r: Parameters<typeof ciSecretReleaseOf>[0]) => {
                const b = ciSecretReleaseOf(r);
                return !!b && ciSecretSameSlot(b, h.replay.body) && b.sha256 !== h.replay.body.sha256;
              };
              if (this.approvals.list().some((r) => r.state === 'held' && older(r)))
                this.approvals.withdraw(older, 'replaced by a newer version of the CI checks');
              // no requestKey or commandId here: those paths belong to DevOps requests and server commands
              this.approvals.hold({
                decision: {
                  action: 'hold',
                  kind: h.kind,
                  summary: h.summary,
                  detail: h.detail,
                  commandHash: h.commandHash,
                },
                replay: h.replay,
              });
            },
          },
          job,
        ),
      servicesUp: (p, job, ix) => {
        const policy = this.authority.policy();
        return ciPostgresUp(
          {
            runId: p.runId,
            instance: instance(),
            socket: daemonSocket(policy, process.getuid?.() ?? null),
            dockerAllowed: policy.ceiling.docker,
            bridgeImage: cfg.testServicesBridgeImage,
            ...(cfg.ciPostgresImages ? { images: cfg.ciPostgresImages } : {}),
          },
          job,
          ix,
        );
      },
      sweep: async () => {
        const policy = this.authority.policy();
        const socket = daemonSocket(policy, process.getuid?.() ?? null);
        // Docker off here: nothing of ours can be left over, and no access to look
        if (!socket || !policy.ceiling.docker) return 0;
        return sweepCiServices(dockerApi(socket), instance(), INSTANCE_LABEL);
      },
      maxConcurrent: Math.min(cfg.maxConcurrentCiRuns ?? 2, Math.max(1, cfg.maxConcurrentShifts ?? 4)),
      send: (type, payload) => void this.client.send(type as never, payload as never),
      log: this.log,
    });
    return ciExec;
  }

  /**
   * quiet-approvals S6/D9: test services from a recipe, on the runner's own Docker (never from a box). No internet unless
   * the local ceiling allows it AND this exact recipe (sha256 + image digests) was approved by a Desk click (the passkey
   * kind `test.recipe_egress`); a recipe that asks for it otherwise raises the matching step and runs without it.
   */
  private async testServicesUp(
    msg: Extract<ServerToRunner, { type: 'shift.start' }>,
    text: string,
  ): Promise<IpcRpcResponse> {
    const policy = this.authority.policy();
    const socket = daemonSocket(policy, process.getuid?.() ?? null);
    const bridgeImage = this.opts.config.testServicesBridgeImage;
    // gate-fixes-1 S1: this job's own Docker access (the website switch AND the local ceiling, re-checked now)
    const access = msg.devops?.access
      ? narrowAccess(policy, msg.devops.access, this.ceilingFolderOk, 'proxy')
      : undefined;
    if (!socket || !policy.ceiling.docker)
      return { ok: false, error: 'Docker is not allowed for DevOps on this computer' };
    if (!access?.allowDocker)
      return {
        ok: false,
        error:
          'Docker is off for this computer (the Docker switch of the DevOps engineer on the Computers page)',
      };
    if (!bridgeImage)
      return {
        ok: false,
        error: 'no port bridge image is set on this computer (config.json testServicesBridgeImage)',
      };
    let recipe: TestRecipe;
    try {
      recipe = parseRecipe(text);
    } catch (err) {
      return {
        ok: false,
        error: `the recipe is not valid: ${err instanceof SyntaxError ? 'not JSON' : err instanceof Error ? err.message : String(err)}`,
      };
    }
    const projectKey = msg.brief?.project?.key ?? 'project';
    const projectId = msg.brief?.project?.id ?? projectKey;
    const approvals = new RecipeApprovals(this.opts.policyDir ?? policyDir());
    const plan = planTestServices({
      instance: createHash('sha256').update(this.paths.root).digest('hex').slice(0, 16),
      projectKey,
      recipe,
      recipeText: text,
      bridgeImage,
      ceilingEgress: policy.ceiling.containerEgress,
      ...(approvals.get(projectId) ? { approved: approvals.get(projectId) } : {}),
    });
    let note = '';
    if (recipe.egress && !plan.egress) {
      if (!policy.ceiling.containerEgress) {
        this.approvals.needStep({
          key: `devops.ceiling:recipe:${projectId}`,
          kind: 'devops.ceiling',
          summary: `the test services of ${projectKey} ask for internet, above the limit set on this computer`,
        });
        note =
          ' The recipe asked for internet: that needs a change on this computer; the services run without it.';
      } else {
        this.approvals.hold({
          decision: {
            action: 'hold',
            kind: RECIPE_EGRESS_KIND,
            summary: `internet for the test services of ${projectKey} (exactly this recipe)`.slice(0, 300),
            detail: `test services recipe of ${projectKey}\n  sha256 ${recipeSha256(text)}\n  images ${recipe.services.map((s) => s.image).join(', ')}\n\nApproving lets these containers reach the internet. Any change to the recipe or an image asks again.`,
            commandHash: recipeSha256(text),
          },
          replay: { type: 'test.recipe', body: { projectId, text, digests: recipeDigests(recipe) } },
        });
        note =
          ' The recipe asked for internet: approve it on the Desk (passkey); the services run without it until then.';
      }
    }
    try {
      const services = await runTestServices(socket, plan);
      return {
        ok: true,
        result: { message: `Test services up at ${services.join(', ')}.${note}`, services },
      };
    } catch (err) {
      await downTestServices(socket, plan).catch(() => undefined);
      return {
        ok: false,
        error: `the test services could not start: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  /** quiet-approvals C2: commands an OUTSIDE-box session asked for (after the guard's R4-S3 check), for its resume. */
  private noteAskedCommands(
    msg: Extract<ServerToRunner, { type: 'shift.start' }>,
    data: Record<string, unknown>,
    mode: DevopsMode | undefined,
  ): void {
    if (mode !== 'outside') return;
    const key = this.outsideRuns.get(msg.shiftId);
    const requestId = msg.devops?.requestId;
    const parsed = DevopsApprovalDataSchema.safeParse(data);
    if (!key || !requestId || !parsed.success || !parsed.data.blockedBy) return;
    try {
      this.approved().noteAsked(requestId, key, parsed.data.commands);
    } catch (err) {
      this.log.warn(`could not record the commands a DevOps session asked for: ${String(err)}`);
    }
  }

  /** quiet-approvals C2: the Claude session an approved outside-box run created (a resume must name exactly it). */
  private noteOutsideSession(
    msg: Extract<ServerToRunner, { type: 'shift.start' }>,
    sessionId: string,
    mode: DevopsMode | undefined,
  ): void {
    if (mode !== 'outside') return;
    const key = this.outsideRuns.get(msg.shiftId);
    const requestId = msg.devops?.requestId;
    if (!key || !requestId) return;
    try {
      this.approved().noteSession(requestId, key, sessionId);
    } catch (err) {
      this.log.warn(`could not record the session of an approved DevOps run: ${String(err)}`);
    }
  }

  /**
   * quiet-approvals [B1]: `aom toolchain ensure <tool>` inside the box. Only with the local `toolInstall` tick and setup
   * done; only a tool the request's project needs, by its signed checksum recipe (`toolsOnly`); no dependency step.
   * Without the tick it is refused with the way out (one local yes through `aom devops-outside`).
   */
  /** `aom fetch-pinned`: one pinned upstream file, downloaded and checked here, outside the shift's sandbox. */
  private async fetchPinned(
    msg: Extract<ServerToRunner, { type: 'shift.start' }>,
    params: Record<string, unknown>,
    shift: { outDirs: string[] },
  ): Promise<FetchBody> {
    const str = (k: string): string | undefined =>
      typeof params[k] === 'string' ? (params[k] as string) : undefined;
    const limits = this.freshConfig().fetchPinned;
    const file = { name: 'download', url: str('url') ?? '' };
    if (!limits.enabled)
      return {
        ok: false,
        status: 'refused',
        exitCode: 5,
        reason: '`aom fetch-pinned` is switched off on this computer (config fetchPinned.enabled)',
        file,
      };
    const lower = (cfg: number, ask: unknown): number =>
      typeof ask === 'number' && Number.isFinite(ask) && ask > 0 ? Math.min(cfg, ask) : cfg;
    const list: PinnedLoad = msg.vault
      ? await this.vaults
          .exclusive(msg.vault.vaultId, async (dir) =>
            loadPinnedKeys(dir, (msg.vault as { folder: string }).folder),
          )
          .catch(
            (err): PinnedLoad => ({
              ok: false,
              reason: `the project vault is not available (${err instanceof Error ? err.message : String(err)})`,
            }),
          )
      : { ok: false, reason: 'this project has no pinned-key list (no project vault); ask the owner' };
    const quarantineRoot = join(this.paths.root, 'fetch-quarantine');
    sweepQuarantine(quarantineRoot);
    const url = str('url');
    return fetchPinned(
      {
        url: url ?? '',
        ...(str('sig') ? { sig: str('sig') as string } : {}),
        ...(str('key') ? { key: str('key') as string } : {}),
        ...(str('checksums') ? { checksums: str('checksums') as string } : {}),
        ...(str('checksumsSig') ? { checksumsSig: str('checksumsSig') as string } : {}),
        ...(str('name') !== undefined ? { name: str('name') as string } : {}),
        ...(str('mirror') ? { mirror: str('mirror') as string } : {}),
        ...(str('out') ? { out: str('out') as string } : {}),
      },
      {
        list,
        quarantineRoot,
        limits: {
          maxBytes: lower(limits.maxBytes, params.maxBytes),
          timeoutMs: lower(limits.timeoutSec * 1000, params.timeoutMs),
        },
        outDirs: shift.outDirs,
        shiftKey: msg.shiftId,
      },
    );
  }

  /** The organization tool policy of each organization, as last sent with an environment preparation. */
  private readonly orgToolPolicies = new Map<string, NonNullable<EnvEnsurePayload['toolPolicy']>>();

  private async toolchainEnsure(
    msg: Extract<ServerToRunner, { type: 'shift.start' }>,
    tool: string,
  ): Promise<IpcRpcResponse> {
    const policy = this.authority.policy();
    if (!toolDownloadsAllowed(policy))
      return {
        ok: false,
        error: `Downloading tools is not allowed without asking on this computer. ${boxRefusal(`toolchain ensure ${tool}`, this.toolOuterProblem(msg))}`,
      };
    // tool-pin-lib N2: env.ensure runs one at a time and can take up to 30 minutes; the box's request is answered now
    // instead of timing out silently behind it
    if (ensureBusy())
      return {
        ok: false,
        error: 'waiting for another environment preparation on this computer: ask again in a few minutes',
      };
    const urls = new Set<string>();
    if (msg.devops?.card?.remoteUrlNormalized) urls.add(msg.devops.card.remoteUrlNormalized);
    for (const r of msg.postAs?.repos ?? []) if (r.remoteUrlNormalized) urls.add(r.remoteUrlNormalized);
    // gate-fixes-3 (S2): a catalogued tool whose version is fixed in code is installed even when the project does not
    // use it (no repository needed); any other tool only when the project needs it
    const id = catalogueToolId(tool);
    const spec = id ? TOOLS[id] : undefined;
    const pinnedTool = !!(id && spec?.versionPinned && spec.userInstall);
    if (urls.size === 0 && !pinnedTool)
      return {
        ok: false,
        error: id
          ? `${spec?.name ?? tool} is not needed by this project. ${outsideWay(this.toolOuterProblem(msg))}`
          : 'this request names no project repository to prepare',
      };
    // the payload needs one repository: a tools-only run of a pinned tool without one names none that exists
    if (urls.size === 0) urls.add('none.invalid/no-repository');
    const repos = [...urls].map((u, i) => ({
      repoId: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
      name: u.split('/').pop() ?? u,
      remoteUrlNormalized: u,
      projectPath: '',
    }));
    try {
      const report = await this.ensureEnv(
        EnvEnsurePayloadSchema.parse({
          requestId: msg.shiftId,
          projectId: msg.brief?.project?.id ?? '00000000-0000-4000-8000-000000000000',
          repos,
          access: { allowInstall: true, allowDocker: false, sudo: false, allowedPaths: [] },
          // the same organization policy as an environment preparation: the manager decides, so this cannot bypass it
          ...(msg.orgId && this.orgToolPolicies.has(msg.orgId)
            ? { orgId: msg.orgId, toolPolicy: this.orgToolPolicies.get(msg.orgId) }
            : {}),
        }),
        {
          toolsOnly: true,
          onlyTools: [id ?? tool],
          ...(pinnedTool && id ? { extraTools: [id] } : {}),
        },
      );
      const t = report.tools.find((x) => x.stack !== 'repository');
      if (!t)
        return {
          ok: false,
          error: id
            ? `${spec?.name ?? tool} is not needed by this project. ${outsideWay(this.toolOuterProblem(msg))}`
            : `the project needs no tool "${tool}" (${report.summary})`,
        };
      if (t.status === 'ok' || t.status === 'installed')
        return { ok: true, result: { message: `${t.tool}: ${t.status}${t.version ? ` ${t.version}` : ''}` } };
      return {
        ok: false,
        error: `${t.tool}: ${t.detail ?? t.status}${t.fix ? ` (${t.fix})` : ''}`.slice(0, 1500),
      };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /**
   * Office work only: the local AI key page's calls (null in full mode). The key is sealed here and never sent to the
   * server; once it is stored the runtimes are reported at once (names and models only), so the server sees the model-only
   * runtime available without waiting for a reconnect (office mode runs no periodic rescan).
   */
  officeWindow(): import('./window/server.ts').OfficeWindowDeps | null {
    if (this.opts.config.mode !== 'office') return null;
    return {
      enterKey: async (input) => {
        const answer = await enterOfficeKey({ store: this.providers, publicKey: this.keys.publicKey }, input);
        if (answer.state === 'ok') await this.reportRuntimes();
        return answer;
      },
      state: () => ({
        pc: hostname(),
        connected: this.client.isReady,
        keyStored: this.providers.configured().length > 0,
        officeReason: this.opts.config.officeReason ?? null,
      }),
    };
  }

  /** The DevOps requests waiting for a switch of this workstation (Approvals on this computer). */
  blockedDevops(): import('./window/server.ts').BlockedDevops[] {
    const now = Date.now();
    for (const [k, b] of this.blocked) if (now - Date.parse(b.at) > 24 * 3_600_000) this.blocked.delete(k);
    return [...this.blocked.values()];
  }

  /**
   * A DevOps shift asked for approval (`aom devops-approval`): when a switch of this workstation that is off explains it,
   * the request waits for that switch (the server holds it), and Approvals on this computer shows it as one item.
   */
  private noteDevopsApproval(
    msg: Extract<ServerToRunner, { type: 'shift.start' }>,
    data: Record<string, unknown>,
  ): void {
    const requestId = msg.devops?.requestId;
    const access = msg.devops?.access;
    const parsed = DevopsApprovalDataSchema.safeParse(data);
    if (!requestId || !access || !parsed.success) return;
    const sw = blockedSwitch(access, parsed.data);
    if (!sw) return;
    const label = DEVOPS_SWITCH_LABEL[sw];
    this.blocked.set(requestId, {
      requestId,
      switch: sw,
      switchLabel: label,
      // REVIEW S3: server text without control or bidi characters
      agentName: plainText(msg.agent.name).slice(0, 100),
      summary: plainText(msg.devops?.summary ?? parsed.data.action).slice(0, 300),
      at: new Date().toISOString(),
    });
    const command = sw === 'allowInstall' ? localCommand(this.sentCli(), 'devops install', ['on']) : null;
    this.log.info(
      `DevOps request ${requestId.slice(0, 8)} waits: "${label}" is off for this workstation. Turn it on on the Workstations page${command ? `, or run on this computer: ${command}` : ''}. It continues by itself once the switch is on.`,
    );
  }

  /** A20: the refusal's structured cause, and whether this server parks on it (else the reason stays `internal`). */
  private blockedOpts(
    msg: Extract<ServerToRunner, { type: 'shift.start' }>,
    blocked: { cause: string; missing: string; command: string | null } | undefined,
  ): Parameters<ShiftSupervisor['refuseStart']>[2] {
    if (!blocked || !msg.orgId) return {};
    // a box refusal means the cached probe is stale: probe again on the next tick (and every 30 s while broken)
    if (blocked.cause === 'box') this.devopsBoxProbe = undefined;
    return {
      devopsBlocked: {
        cause: blocked.cause,
        orgId: msg.orgId,
        agentId: msg.agent.agentId,
        missing: blocked.missing,
        ...(blocked.command ? { command: blocked.command } : {}),
      },
      parkReason: this.serverFeatures.has(DEVOPS_PARK_FEATURE),
    };
  }

  /** Sends the local install choice to the server when it is set and not sent yet on this connection. */
  /**
   * A20: tells the server which DevOps grants and box setups this computer has, on welcome and whenever that changes, so
   * parked DevOps work resumes within seconds of the fix. Only organisations this server named are listed (a runner paired
   * with two servers never tells one about the other's), and the box is probed again at most every 30 s, only while broken.
   */
  private reportDevopsState(): void {
    if (!this.client.isReady || !this.serverFeatures.has(DEVOPS_PARK_FEATURE)) return;
    const named = new Set<string>(this.devopsOrgsSeen);
    try {
      for (const o of readSetupOffers(this.paths.root)) named.add(o.orgId);
    } catch {
      // no offers file yet
    }
    const agents = this.authority.policy().devops.agents;
    const grants = Object.entries(agents)
      .filter(([orgId]) => named.has(orgId))
      .map(([orgId, agentId]) => ({ orgId, agentId }))
      .sort((a, b) => a.orgId.localeCompare(b.orgId))
      .slice(0, 500);
    const now = Date.now();
    const probe = this.devopsBoxProbe;
    let boxes = probe?.boxes;
    if (!boxes || (now - (probe?.at ?? 0) >= 30_000 && boxes.some((b) => b.missing !== null))) {
      boxes = [...this.adapters.entries()]
        .filter(([, a]) => !!a.boxMissing)
        .map(([runtime, a]) => ({
          runtime: runtime.slice(0, 40),
          missing: a.boxMissing?.()?.slice(0, 300) ?? null,
        }))
        .slice(0, 20);
      this.devopsBoxProbe = { at: now, boxes };
    }
    const state = { grants, boxes };
    const text = JSON.stringify(state);
    if (text === this.sentDevopsState) return;
    this.sentDevopsState = text;
    // one line when something that was blocked is fine again; nothing per tick
    const okNow = new Set<string>([
      ...grants.map((g) => `grant:${g.orgId}`),
      ...boxes.filter((b) => b.missing === null).map((b) => `box:${b.runtime}`),
    ]);
    for (const k of this.devopsWasBlocked)
      if (okNow.has(k))
        this.log.info(
          `DevOps ${k.startsWith('grant') ? 'grant' : 'box setup'} is present again (${k}): parked requests resume`,
        );
    this.devopsWasBlocked = new Set([
      ...boxes.filter((b) => b.missing !== null).map((b) => `box:${b.runtime}`),
      ...[...named].filter((o) => !okNow.has(`grant:${o}`)).map((o) => `grant:${o}`),
    ]);
    this.client.send('devops.state', state);
  }

  /**
   * A6: what the settings of this computer are, for this server's Settings > Computers. Rows 1 and 5 use only this
   * pairing's offers, so another organisation on this computer is never named. Display only on the server.
   */
  private safetyInputs(which: 'all' | 'this', policyFile: string): SafetyInputs {
    const root = resolveDataDir();
    return {
      pairingDirs: which === 'all' ? pairingDirsOf(root) : [this.paths.root],
      home: homedir(),
      runnerRoot: root,
      policyFile,
      platform: process.platform,
    };
  }

  /**
   * The Owner's first involvement answer given at this computer: sent to a server that announced it, and kept until the
   * server answers (sent again on the next welcome or minute). Nothing is sent without a record this runner sealed.
   */
  sendInvolvementChoice(): void {
    if (!this.client.isReady || !this.serverFeatures.has(INVOLVEMENT_CHOICE_FEATURE)) return;
    const rec = readInvolvementChoice(this.paths.root, this.opts.policyDir ?? policyDir());
    if (!rec) return;
    this.client.send('involvement.choice', {
      choiceId: rec.choiceId,
      orgId: rec.orgId,
      level: rec.level,
      ...(rec.kinds ? { kinds: rec.kinds } : {}),
      ...(rec.goWithRecommendations === undefined
        ? {}
        : { goWithRecommendations: rec.goWithRecommendations }),
    });
  }

  private reportSafetyState(): void {
    if (!this.client.isReady || !this.serverFeatures.has(SAFETY_STATE_FEATURE)) return;
    try {
      const dir = this.opts.policyDir ?? policyDir();
      const store = new PolicyStore(dir);
      const policy = this.authority.policy();
      const local = new LocalPasskeyStore(dir).list().length;
      const choiceOpen = firstChoiceOpen(
        {
          root: resolveDataDir(),
          store,
          inputs: () => this.safetyInputs('all', store.file),
          localPasskeys: () => local,
        },
        policy,
      );
      const base = safetyState(policy, this.safetyInputs('this', store.file), {
        choiceOpen,
        canChange: local > 0 ? 'passkey' : 'terminal',
      });
      // the maintenance permission only for a server that stores it (an older one drops a state it cannot parse)
      const state = withMaintenanceState(base, this.serverFeatures, policy, this.offeredOrgIds());
      const text = JSON.stringify(state);
      if (text === this.sentSafetyState) return;
      this.sentSafetyState = text;
      this.client.send('safety.state', state);
    } catch (err) {
      this.log.warn(`could not report the safety settings: ${String(err).slice(0, 200)}`);
    }
  }

  /** The organizations this pairing's server offers here (lowercase ids). */
  private offeredOrgIds(): Set<string> {
    try {
      return new Set(readAllOffers([this.paths.root]).orgs.map((o) => o.orgId.toLowerCase()));
    } catch {
      return new Set();
    }
  }

  /**
   * The maintenance permission for actions taken under it: the check reads the policy afresh on every call (switching
   * off stops the very next step), and each action is logged in the workstation's DevOps log and, for a server that
   * stores maintenance entries, sent to it.
   */
  private maintenanceDeps(): MaintenanceDeps {
    return {
      refusal: (orgId, kind) =>
        maintenanceRefusal(new PolicyStore(this.opts.policyDir ?? policyDir()), orgId, kind),
      log: (entry) => {
        recordMaintenanceAction(entry, {
          logFile: join(this.paths.logs, 'devops-audit.jsonl'),
          send: serverTakesMaintenance(this.serverFeatures)
            ? (entries) => this.client.send('devops.audit', { entries })
            : null,
          redact: redactCommand,
        });
      },
      withVault: (vaultId, fn) => (this.vaults.vault(vaultId) ? this.vaults.exclusive(vaultId, fn) : null),
    };
  }

  /**
   * Sends the maintenance permission's switches (local `window/audit.log`) to this pairing's server as DevOps log entries,
   * only for the organizations it offers, and only to a server that stores them.
   */
  private reportMaintenanceLog(): void {
    if (!this.client.isReady || !serverTakesMaintenance(this.serverFeatures)) return;
    try {
      const dir = this.opts.policyDir ?? policyDir();
      const batch = pendingMaintenanceLog(
        dir,
        join(this.paths.root, MAINTENANCE_LOG_CURSOR),
        this.offeredOrgIds(),
      );
      if (!batch) return;
      this.client.send('devops.audit', { entries: batch.entries });
      batch.commit();
    } catch (err) {
      this.log.warn(`could not report the maintenance permission log: ${String(err).slice(0, 200)}`);
    }
  }

  private reportInstallChoice(): void {
    if (!this.client.isReady) return;
    this.reportOverrideRequest();
    const on = this.authority.policy().devopsInstall;
    if (on === undefined || on === this.sentInstall) return;
    this.client.send('devops.install.local', { on });
    this.sentInstall = on;
    if (on) for (const [k, b] of this.blocked) if (b.switch === 'allowInstall') this.blocked.delete(k);
  }

  /**
   * GWP-462: the installer chose a non-Claude backend (`backend set gateway --request-override`). Sent once; the server
   * turns the workstation switch on only when none is set yet and ignores a request id it already applied.
   */
  private reportOverrideRequest(): void {
    const req = pendingOverrideRequest(this.paths.root);
    if (!req) return;
    this.client.send('workstation.override.local', { override: req.override, requestId: req.requestId });
    markOverrideRequestSent(this.paths.root, req.requestId);
  }

  /**
   * A DevOps chat turn runs as the user, outside the sandbox (REVIEW blocker 1): the same local grant and local yes as a
   * DevOps shift. Without a grant it is refused; with one each turn waits for `guildwise-runner approve` unless the owner
   * chose `devopsRequests: auto`. Other chats are not affected.
   */
  private startChatGated(msg: Extract<ServerToRunner, { type: 'chat.start' }>): void {
    if (!msg.agent?.isDevops) {
      void this.chat.handleStart(msg);
      return;
    }
    const orgId = msg.context?.orgId ?? '';
    const d = gateDevopsShift(
      this.authority.policy(),
      {
        orgId,
        agentId: msg.agent.agentId,
        agentName: msg.agent.name,
        shiftId: msg.chatId,
        cardTitle: 'DevOps chat turn',
        request: msg.message.slice(0, 4000),
      },
      this.authority.devopsGranted(orgId, msg.agent.agentId),
    );
    if (d.action === 'refuse') {
      this.chat.refuseStart(msg, d.reason);
      return;
    }
    // quiet-approvals R1: every DevOps chat turn runs inside the box, without asking
    const missing = this.boxMissing(msg);
    if (!missing) {
      void this.chat.handleStart(msg, { devopsBox: true });
      return;
    }
    // REVIEW S4: a runtime that builds the box but cannot here: refused with the reason (an approved run would fail too)
    if (this.boxBroken(msg)) {
      this.askBoxFix(missing);
      this.chat.refuseStart(msg, boxBrokenText(missing));
      return;
    }
    // fail closed: a runtime without a box: the turn waits for one local yes (and then runs as before, outside it)
    const held = gateDevopsShift(
      { ...this.authority.policy(), devopsRequests: 'ask' },
      {
        orgId,
        agentId: msg.agent.agentId,
        agentName: msg.agent.name,
        shiftId: msg.chatId,
        cardTitle: 'DevOps chat turn',
        request: msg.message.slice(0, 4000),
      },
      this.authority.devopsGranted(orgId, msg.agent.agentId),
    );
    if (held.action === 'refuse') {
      this.chat.refuseStart(msg, held.reason);
      return;
    }
    if (held.action !== 'hold') return;
    if (this.authority.autoApprove?.(held.kind)) {
      void this.chat.handleStart(msg);
      return;
    }
    this.approvals.hold({
      decision: {
        ...held,
        summary: `DevOps chat turn for ${msg.agent.name}: ${msg.message}`.slice(0, 300),
        detail: `${held.detail}\n\nThe safety box cannot start on this computer (${missing}): approving runs this turn outside it.`,
      },
      replay: { type: 'chat.start', body: msg },
    });
  }

  /**
   * The server's DevOps access flags narrowed to what policy.json grants (Docker; never sudo); never widened. `docker`:
   * see `narrowAccess` (gate-fixes-1 F3: `proxy` for a request shift, `direct` for everything else).
   */
  private narrowShift(
    msg: Extract<ServerToRunner, { type: 'shift.start' }>,
    docker: 'direct' | 'proxy' = 'direct',
  ): typeof msg {
    if (!msg.devops) return msg;
    return {
      ...msg,
      devops: {
        ...msg.devops,
        access: narrowAccess(this.authority.policy(), msg.devops.access, this.ceilingFolderOk, docker),
      },
    };
  }

  /** T2 (D2): one local step per toolchain that waits for the owner's yes (with its copy-paste command). */
  private askToolchainPins(): void {
    for (const { entry, hash } of this.toolchains.waiting())
      this.approvals.needStep({
        key: `toolchain.approve:${hash}`,
        kind: 'toolchain.approve',
        summary: `allow the tool "${entry.name}" the DevOps helper installed for the other helpers`,
        verb: 'toolchain approve',
        args: [hash],
      });
  }

  /** Runs a held item once it was approved (locally, or by a passkey for the two routine kinds). */
  private async runApproved(r: HeldRecord): Promise<void> {
    // quiet-approvals D9: a Desk click (verified passkey) or a local yes approved exactly this recipe's internet
    if (r.replay.type === 'test.recipe') {
      const b = r.replay.body as { projectId: string; text: string; digests: string[] };
      new RecipeApprovals(this.opts.policyDir ?? policyDir()).approve(b.projectId, b.text, b.digests);
      this.log.info(`internet approved for exactly this test-services recipe of ${b.projectId}`);
      return;
    }
    if (r.replay.type === 'tool.approve') {
      const { requestId } = r.replay.body as { requestId: string };
      const out = this.toolManager(
        createUserInstaller(),
        this.opts.toolchainsRoot ?? toolchainsRoot(),
      ).accept(requestId, r.decidedBy === 'passkey' ? 'passkey' : 'local');
      this.log.info(`tool request ${requestId} answered ${r.decidedBy ?? 'locally'}: ${out.status}`);
      // the Desk item closes with the computer's yes (a request that was no longer waiting sends nothing)
      if (out.status === 'approved')
        this.recordToolAnswer(requestId, 'approved', r.decidedBy === 'passkey' ? 'passkey' : 'local');
      return;
    }
    if (r.replay.type === 'ci.secret') {
      const b = r.replay.body as CiSecretRelease;
      new CiSecretApprovals(this.opts.policyDir ?? policyDir()).approve(b);
      this.log.info(
        `${b.secret} released to CI job "${b.job}" of ${b.path} (exactly this CI checks version)`,
      );
      return;
    }
    if (r.replay.type === 'shift.start') {
      const msg = r.replay.body as Extract<ServerToRunner, { type: 'shift.start' }>;
      // quiet-approvals [B4]: an approved tidy-up is still the fixed routine, never an AI session
      if (msg.kind === 'devops' && msg.agent?.isDevops && msg.devops?.hygiene) {
        await this.supervisor.handleStart(msg, undefined, { devopsMode: 'hygiene' });
        return;
      }
      // quiet-approvals R2: a LOCAL yes for a DevOps request remembers exactly this job (never a passkey decision)
      const request = msg.kind === 'devops' && msg.agent?.isDevops ? msg.devops?.requestId : undefined;
      // REVIEW S-1/B-3: a shift of the same request started while this one waited for the yes: answered busy BEFORE the
      // yes is remembered, so the yes is spent and a re-send asks again or goes into the box (that shift wrote its folder)
      if (request && this.busyRequest(msg)) return;
      if (request && r.decidedBy === 'local')
        try {
          this.outsideRuns.set(msg.shiftId, this.approved().record(request, msg).key);
        } catch (err) {
          this.log.warn(`could not remember the approved DevOps job: ${String(err)}`);
        }
      const startedSent = this.leftBox.delete(msg.shiftId);
      // GWP-34: after the yes the session still checks first whether the request is needed (it waited a while)
      const waited = Date.now() - Date.parse(r.createdAt) >= DEVOPS_RECHECK_AFTER_MS;
      const recheck: RecheckFacts | undefined =
        request && (waited || msg.devops?.recheck) ? { heldSince: r.createdAt } : undefined;
      // p3 card 8: the `--write` folders open only after a LOCAL yes on exactly this item (never a passkey decision)
      const writes = request && r.decidedBy === 'local' ? r.replay.writes : undefined;
      await this.supervisor.handleStart(
        this.narrowShift(msg, request && isRequestShift(msg) ? 'proxy' : 'direct'),
        undefined,
        request
          ? {
              devopsMode: 'outside',
              ...(startedSent ? { startedSent: true } : {}),
              ...(writes?.length ? { onceWriteFolders: writes } : {}),
              ...(recheck ? { recheck } : {}),
            }
          : {},
      );
      return;
    }
    if (r.replay.type === 'chat.start') {
      await this.chat.handleStart(r.replay.body as Extract<ServerToRunner, { type: 'chat.start' }>);
      return;
    }
    if (r.replay.type !== 'command') return;
    const b = r.replay.body as {
      commandId: string;
      command: RunnerCommandName;
      payload: Record<string, unknown>;
      artefactPath?: string | null;
    };
    // easy-runner-setup: an approved vault set-up remembers its online locations (the same set-up then runs unattended)
    if (b.command === 'vault.configure' && r.decidedBy === 'local')
      try {
        new PolicyStore(this.opts.policyDir ?? policyDir()).update((p) => rememberVaultRemotes(p, b.payload));
      } catch (err) {
        this.log.warn(`could not remember the approved vault locations: ${String(err)}`);
      }
    if (b.command === 'release.sign' && r.signature) {
      // signed at the keyboard by `guildwise-runner approve` (a passphrase key signs only there)
      const p = ReleaseSignPayloadSchema.parse(b.payload);
      this.client.send('command.result', {
        commandId: b.commandId,
        ok: true,
        result: { keyId: p.keyId, artefactSha256: p.artefactSha256, minisig: r.signature },
      });
      return;
    }
    // grouped approvals: an approved environment preparation runs exactly the listed actions (none when it had none)
    if (b.command === 'env.ensure')
      this.approvedEnv.set(b.commandId, new Set((r.actions ?? []).map((a) => a.hash)));
    await this.recordApprovedBundle(b.command, b.payload);
    await this.runCommand(b.commandId, b.command, b.payload);
  }

  private refuseHeld(r: HeldRecord, reason: string, opts: { denied?: boolean } = {}): void {
    if (r.replay.type === 'chat.start') {
      this.chat.refuseStart(r.replay.body as Extract<ServerToRunner, { type: 'chat.start' }>, reason);
      return;
    }
    if (r.replay.type === 'tool.approve') {
      const { requestId } = r.replay.body as { requestId: string };
      const out = this.toolManager(
        createUserInstaller(),
        this.opts.toolchainsRoot ?? toolchainsRoot(),
      ).decline(requestId);
      // a no on this computer (or relayed from the web) closes the Desk item; the 24 h expiry and internal withdrawals
      // send nothing (the server closes the item from what the computer has installed)
      if (out && opts.denied)
        this.recordToolAnswer(requestId, 'refused', r.decidedBy === 'web' ? 'web' : 'local');
      return;
    }
    if (r.replay.type === 'shift.start') {
      // REVIEW S1: a local no (or no answer in 24 h) ends the request; it is not sent back to the queue
      const devops = (r.replay.body as { devops?: { requestId?: unknown; attempt?: number } }).devops;
      const requestId = devops?.requestId;
      if (typeof requestId === 'string') {
        this.refusedRequests.set(requestId, Date.now());
        this.refusedAttempts.set(requestId, devops?.attempt ?? 1);
        while (this.refusedRequests.size > 1000)
          this.refusedRequests.delete(this.refusedRequests.keys().next().value as string);
      }
      this.supervisor.refuseStart((r.replay.body as { shiftId: string }).shiftId, reason, {
        refusedLocally: true,
        // a deny (not the 24 h expiry) cancels the request on the server, like the web Cancel
        ...(opts.denied && typeof requestId === 'string' ? { cancelled: true, requestId } : {}),
      });
      return;
    }
    const commandId = (r.replay.body as { commandId?: string }).commandId;
    if (commandId) this.client.send('command.result', { commandId, ok: false, error: reason });
  }

  /** repoId -> normalized remote, learned from server payloads that carry both (the runner has no other map). */
  private learnRepo(repoId: unknown, remote: unknown): void {
    if (typeof repoId !== 'string' || typeof remote !== 'string' || !repoId || !remote) return;
    const file = join(this.paths.root, 'repo-ids.json');
    let map: Record<string, string> = {};
    try {
      map = JSON.parse(readFileSync(file, 'utf8')) as Record<string, string>;
    } catch {
      // first entry
    }
    if (map[repoId] === remote) return;
    map[repoId] = remote;
    try {
      writeFileSync(file, `${JSON.stringify(map)}\n`, { mode: 0o600 });
    } catch {
      // advisory
    }
  }

  private remoteOfRepo(repoId: string): string | null {
    try {
      const map = JSON.parse(readFileSync(join(this.paths.root, 'repo-ids.json'), 'utf8')) as Record<
        string,
        string
      >;
      return map[repoId] ?? null;
    } catch {
      return null;
    }
  }

  /** `release.prepare` after its local approval (R30, W14): package, record, report the exact manifest text. */
  private async releasePrepare(
    p: ReleasePreparePayload,
  ): Promise<{ artefactSha256: string; version: string }> {
    const remote = this.remoteOfRepo(p.repoId);
    const repo = remote ? await this.findRepo(remote) : undefined;
    if (!repo)
      throw new Error(`repository ${p.repoId} has no clone on this computer that the Guildwise app knows of`);
    const r = await prepareRelease({
      payload: p,
      repoPath: repo.localPath,
      workRoot: join(this.paths.root, RELEASE_PREP_DIR),
      git: (cwd, args) => git(cwd, args, { timeoutMs: 300_000 }),
      findRepo: (n) => this.findRepo(n),
      ...(this.opts.prepareExec ? { exec: this.opts.prepareExec } : {}),
    });
    this.artefacts.record({
      releaseId: p.releaseId,
      targetId: p.targetId,
      path: r.artefactPath,
      sha256: r.sha256,
      version: p.version,
    });
    this.client.send('release.artefact.prepared', {
      releaseId: p.releaseId,
      targetId: p.targetId,
      artefactSha256: r.sha256,
      version: p.version,
      manifest: r.manifest,
    });
    return { artefactSha256: r.sha256, version: p.version };
  }

  /**
   * R30 gate on the workstation (W14 review item 3): a deploy to a target that requires a signed runner runs only when the
   * signature verifies against the target's key and the prepared manifest on disk; it is then written beside it.
   * Returns the refusal, or null to go on.
   */
  private checkDeploySignature(p: DeployExecPayload): DeployExecResult | null {
    if (!p.signing) return null;
    const refuse = (why: string): DeployExecResult => ({
      outcome: 'refused',
      refused: 'runner_signature_invalid',
      summary: `refused: the signature of the release does not hold (${why})`.slice(0, 500),
      logTail: '',
      durationMs: 0,
    });
    const found = p.target.id ? this.artefacts.find(p.signing.releaseId, p.target.id) : null;
    if (!found) return refuse('the release was not prepared for this target on this computer');
    if (!insideRoot(join(this.paths.root, RELEASE_PREP_DIR), found.path))
      return refuse('the artefact is outside the prepared releases');
    if (found.sha256 !== p.signing.artefactSha256)
      return refuse('the prepared manifest is not the one that was signed');
    const v = verifyArtefactSignature({
      artefactPath: found.path,
      minisig: p.signing.minisig,
      targetPublicKey: p.signing.publicKey,
      expectedSha256: p.signing.artefactSha256,
      writeBeside: true,
    });
    if (!v.ok) return refuse(v.reason);
    if (v.keyId !== p.signing.keyId) return refuse(`signed by ${v.keyId}, not ${p.signing.keyId}`);
    return null;
  }

  /** `release.sign` that runs unattended (a local `autoSign` key without a passphrase) or after a local approval (R30). */
  private async releaseSign(payload: Record<string, unknown>): Promise<unknown> {
    const p = ReleaseSignPayloadSchema.parse(payload);
    const key = this.authority.policy().signingKeys.find((k) => k.keyId === p.keyId);
    if (!key) throw new Error(`this computer holds no signing key ${p.keyId}`);
    const artefact = this.artefacts.find(p.releaseId, p.targetId);
    if (!artefact)
      throw new Error(`the artefact of release ${p.releaseId} for ${p.targetName} is not on this computer`);
    return signArtefact({
      payload: p,
      key,
      artefactPath: artefact.path,
      interactive: false,
      allowedRoot: join(this.paths.root, RELEASE_PREP_DIR),
      ...(this.opts.minisign ? { minisign: this.opts.minisign } : {}),
    });
  }

  private async runCommand(
    commandId: string,
    command: RunnerCommandName,
    payload: Record<string, unknown>,
  ): Promise<void> {
    const done = (ok: boolean, result?: unknown, error?: string) =>
      this.client.send('command.result', {
        commandId,
        ok,
        ...(result !== undefined ? { result } : {}),
        ...(error ? { error } : {}),
      });
    try {
      if (command === 'agent.wipe') {
        const p = CommandPayloadSchemas['agent.wipe'].parse(payload);
        done(true, await wipeAgent(this.paths, p.agentId));
      } else if (command === 'worktree.remove') {
        const p = CommandPayloadSchemas['worktree.remove'].parse(payload);
        done(
          true,
          await removeWorktree({
            path: p.path,
            branchName: p.branchName,
            deleteBranch: p.deleteBranch,
            roots: [this.paths.worktrees],
            // the server finalized, cancelled or archived the card; a shift's folder, uncommitted files and commits that
            // are not on origin still keep it (the routine housekeeping run asks DevOps about it)
            guard: { cardFinished: true, busyPaths: this.busyWorktreePaths() },
          }),
        );
      } else if (command === 'release.sign') {
        done(true, await this.releaseSign(payload));
      } else if (command === 'passkey.offer') {
        const offer = PasskeyOfferPayloadSchema.parse(payload);
        this.approvals.onPasskeyOffer(offer);
        this.approvals.needStep({
          key: `passkey.trust:${offer.credentialId.slice(0, 64)}`,
          kind: 'passkey.trust',
          summary: `trust your passkey "${offer.name}" for routine approvals`,
          verb: 'passkey trust',
          args: [offer.credentialId.slice(0, 64)],
        });
        done(true, { pending: true });
      } else if (command === 'passkey.withdraw') {
        const withdrawn = PasskeyWithdrawPayloadSchema.parse(payload).credentialId;
        this.approvals.onPasskeyWithdraw(withdrawn);
        this.approvals.clearStep(`passkey.trust:${withdrawn.slice(0, 64)}`);
        done(true, {});
      } else if (command === 'approval.passkey') {
        const r = await this.approvals.onPasskeyAssertion(ApprovalPasskeyPayloadSchema.parse(payload));
        done(r.ok, r, r.ok ? undefined : r.reason);
      } else if (command === 'approval.deny') {
        const r = await this.approvals.onRemoteDeny(
          CommandPayloadSchemas['approval.deny'].parse(payload).itemId,
        );
        done(r.ok, r, r.ok ? undefined : r.reason);
      } else if (command === 'runner.pin') {
        // Safe mode: the platform team pinned (or unpinned) this workstation's runner version.
        const p = CommandPayloadSchemas['runner.pin'].parse(payload);
        this.opts.onRunnerPin?.(p.version);
        done(true, { version: p.version });
      } else if (command === 'runner.diagnostics') {
        // The CEO's full-power owner turn reads this runner's logs and status through the server: read-only, secrets masked.
        const p = CommandPayloadSchemas['runner.diagnostics'].parse(payload);
        done(true, await this.diagnostics(p));
      } else if (command === 'preflight.check') {
        // "Check again" on Settings: answered at once; the report follows when the checks are done
        const p = CommandPayloadSchemas['preflight.check'].parse(payload);
        done(true, { ok: true });
        void this.preflight.runOnce(p.requestId);
      } else if (command === 'runner.update.check') {
        // "Check for updates": the answer is ok:true whatever the outcome (up to date, found, paused, disabled, failed).
        CommandPayloadSchemas['runner.update.check'].parse(payload);
        done(
          true,
          (await this.opts.onUpdateCheck?.()) ?? {
            outcome: 'disabled',
            version: null,
            detail: 'this Guildwise app has no updater',
          },
        );
      } else if (command === 'provider.account.promote') {
        // "Make main": the named account and the main account swap places (login folders, or the two sealed keys)
        const p = CommandPayloadSchemas['provider.account.promote'].parse(payload);
        const r = await this.promoteOnce(p.scope, p.key, p.nonce);
        this.log.info(`provider account ${p.scope}/${p.key}: make main ${r.ok ? 'done' : 'refused'}`);
        void this.reportRuntimes();
        done(true, r);
      } else if (command === 'claude.account.ensure') {
        // Provision an additional Claude account (folder, config entry, alias); an unexpected error is ok:false only.
        const p = CommandPayloadSchemas['claude.account.ensure'].parse(payload);
        const claude = this.adapters.get('claude-code');
        this.log.info(`claude account ${p.key}: provisioning requested`);
        const answer = await ensureClaudeAccount(p, {
          home: homedir(),
          root: this.paths.root,
          configPath: this.paths.config,
          machineScopeAllowed:
            this.freshConfig().integrations.machineScopeFromWeb === 'primary' &&
            (this.opts.isPrimaryPairing?.() ?? true),
          registry: this.claudeAccounts,
          probeLogin: async (key) =>
            claude instanceof ClaudeCodeAdapter ? await claude.probeLogin(key) : 'unknown',
          afterRegister: () => this.reportRuntimes(),
        });
        this.log.info(`claude account ${p.key}: provisioning ${answer.state}`, {
          configDir: answer.configDir,
          aliasAdded: answer.aliasAdded,
          aliasExisting: answer.aliasExisting !== undefined,
          aliasConflict: answer.aliasConflict === true,
          ...(answer.detail ? { detail: answer.detail.slice(0, 200) } : {}),
        });
        done(true, answer);
      } else if (command === 'shifts.limit') {
        // The owner changed the limit on the Workstations page: it applies to the next shift offered, no restart.
        const p = CommandPayloadSchemas['shifts.limit'].parse(payload);
        this.applyShiftLimit(p.shiftLimit, p.maxConcurrentShifts, p.source);
        done(true, { maxConcurrentShifts: this.limit.max, source: this.limit.source });
      } else if (command === 'disk.limits') {
        // The owner changed the disk limits on Settings > Computers: the next reading and start use them, no restart.
        const p = CommandPayloadSchemas['disk.limits'].parse(payload);
        const problem = validateDiskLimits(
          p.warnBytes ?? DEFAULT_DISK_WARN_BYTES,
          p.stopBytes ?? DEFAULT_DISK_STOP_BYTES,
        );
        if (problem) done(false, { error: problem });
        else {
          this.diskLimitsSetting = p;
          this.diskGuard.limitsChanged();
          const l = this.diskLimits();
          done(true, { warnBytes: l.warnBytes, stopBytes: l.stopBytes, source: l.source });
        }
      } else if (command === 'worktrees.sweep') {
        // The hygiene job's sweep: the result is an answer (ok:true) even when nothing could be swept.
        CommandPayloadSchemas['worktrees.sweep'].parse(payload);
        done(true, await this.sweepWorktrees());
      } else if (command === 'housekeeping.run') {
        // Routine housekeeping: the answer is the run's audit record (ok:true) even when it refused or failed.
        done(true, await this.housekeeping().run(CommandPayloadSchemas['housekeeping.run'].parse(payload)));
      } else if (command === 'repo.sync') {
        // "Sync now": the answer is the branch's state (ok:true) even when it could not be moved.
        const p = CommandPayloadSchemas['repo.sync'].parse(payload);
        const r = await this.sync.sync({
          repoId: p.repoId,
          remoteUrlNormalized: p.remoteUrlNormalized,
          workingBranch: p.workingBranch,
        });
        done(true, toRepoSyncStatus(r));
      } else if (command === 'run.start') {
        // A refusal (cap, no clone, unknown branch) is an answer: the server ends the environment as failed.
        done(true, await this.runs.startEnv(CommandPayloadSchemas['run.start'].parse(payload)));
      } else if (command === 'run.stop') {
        await this.runs.stop(CommandPayloadSchemas['run.stop'].parse(payload));
        done(true, { stopped: true });
      } else if (command === 'run.restart') {
        // A refusal (no plan, rewritten branch, worktrees gone) is an answer, shown to the person who pressed the button.
        done(true, await this.runs.restart(CommandPayloadSchemas['run.restart'].parse(payload)));
      } else if (command === 'run.extend') {
        this.runs.extend(CommandPayloadSchemas['run.extend'].parse(payload));
        done(true, { extended: true });
      } else if (command === 'repos.rescan') {
        await this.rescan();
        done(true, { repos: this.repos.length });
      } else if (command === 'graph.org') {
        done(true, await this.graph.buildOrg(CommandPayloadSchemas['graph.org'].parse(payload)));
      } else if (command === 'graph.index' || command === 'graph.update') {
        // A repository that cannot be indexed is an answer (ok:true, result.ok:false with a fixed reason code).
        const p = CommandPayloadSchemas[command].parse(payload);
        done(true, await (command === 'graph.update' ? this.graph.update(p) : this.graph.index(p)));
      } else if (command === 'recipe.inspect') {
        // What `delivery/` of the project vault holds, with its hash; a failure is an answer (ok:true, result.ok:false).
        done(true, await this.delivery.inspect(CommandPayloadSchemas['recipe.inspect'].parse(payload)));
      } else if (command === 'deploy.scripts') {
        // Read-only: the vault's script files for the own deploy script picker (a failure is an answer).
        done(true, await this.delivery.scripts(CommandPayloadSchemas['deploy.scripts'].parse(payload)));
      } else if (command === 'recipe.files') {
        // Read-only: the text of delivery/ for review before approval (a failure is an answer).
        done(true, await this.delivery.files(CommandPayloadSchemas['recipe.files'].parse(payload)));
      } else if (command === 'recipe.write') {
        // Writes the generated delivery/ files into the project vault; a refusal is an answer (ok:true, result.ok:false).
        done(true, await this.delivery.write(CommandPayloadSchemas['recipe.write'].parse(payload)));
      } else if (command === 'ci.inspect') {
        // The CI checks files of the project vault; a failure is an answer (ok:true, result.ok:false).
        done(true, await this.delivery.ciInspect(CommandPayloadSchemas['ci.inspect'].parse(payload)));
      } else if (command === 'ci.write') {
        // One CI checks file into the project vault; a refusal is an answer (ok:true, result.ok:false).
        done(true, await this.delivery.ciWrite(CommandPayloadSchemas['ci.write'].parse(payload)));
      } else if (command === 'ci.run') {
        // A CI run in the sandbox; whatever happens is an answer (outcome), never an exception.
        done(true, await this.ciExec.run(CommandPayloadSchemas['ci.run'].parse(payload)));
      } else if (command === 'postmerge.run') {
        // The full unit suites after a merge; whatever happens is an answer, never an exception.
        done(true, await this.postMerge.run(CommandPayloadSchemas['postmerge.run'].parse(payload)));
      } else if (command === 'testrun.request') {
        // An agent's named test files through the merge-check service; whatever happens is an answer.
        done(true, await this.agentTestRuns.run(CommandPayloadSchemas['testrun.request'].parse(payload)));
      } else if (command === 'testrun.cancel') {
        const { runId } = CommandPayloadSchemas['testrun.cancel'].parse(payload);
        done(true, { cancelled: await this.agentTestRuns.cancel(runId) });
      } else if (command === 'mergecheck.run') {
        // A merge-check job in the service; whatever happens is an answer (not_run with a reason), never an exception.
        done(true, await this.mergeChecks.run(CommandPayloadSchemas['mergecheck.run'].parse(payload)));
      } else if (command === 'mergecheck.cancel') {
        const { jobId } = CommandPayloadSchemas['mergecheck.cancel'].parse(payload);
        done(true, await this.mergeChecks.cancel(jobId));
      } else if (command === 'mergecheck.land') {
        // The tested chain in one push; a moved base or another tree is an answer, nothing landed.
        done(true, await this.landMergeChecked(CommandPayloadSchemas['mergecheck.land'].parse(payload)));
      } else if (command === 'suite.run') {
        // A regression's whole end-to-end suite in batches; whatever happens is an answer, never an exception.
        done(true, await this.suiteJobs.run(CommandPayloadSchemas['suite.run'].parse(payload)));
      } else if (command === 'suite.cancel') {
        const { jobId } = CommandPayloadSchemas['suite.cancel'].parse(payload);
        done(true, { cancelled: this.suiteJobs.cancel(jobId) });
      } else if (command === 'deploy.probe') {
        // Read-only questions to Docker / a server; a failure is an answer, never an exception.
        done(
          true,
          await runDeployProbe(CommandPayloadSchemas['deploy.probe'].parse(payload), {
            keys: this.deployKeys,
          }),
        );
      } else if (command === 'deploy.hostkey') {
        // What fingerprint does the server show? Nothing is trusted or written by this.
        done(
          true,
          await this.deployConnector.hostKeyScan(CommandPayloadSchemas['deploy.hostkey'].parse(payload)),
        );
      } else if (command === 'deploy.key') {
        // This computer's dedicated key for a server: public key and fingerprint out, the private key stays here.
        done(true, await this.deployConnector.createKey(CommandPayloadSchemas['deploy.key'].parse(payload)));
      } else if (command === 'deploy.connect') {
        // A password or key file is sealed to this runner, used once in memory, never stored. A failure is an answer.
        done(
          true,
          await this.deployConnector.connect(CommandPayloadSchemas['deploy.connect'].parse(payload)),
        );
      } else if (command === 'deploy.revoke') {
        done(true, await this.deployConnector.revoke(CommandPayloadSchemas['deploy.revoke'].parse(payload)));
      } else if (command === 'deploy.prepare') {
        done(true, await this.deployPreparer.run(CommandPayloadSchemas['deploy.prepare'].parse(payload)));
      } else if (command === 'deploy.move') {
        // One step of moving an app to a new server; a refusal or a failure is an answer, never an exception.
        done(true, await this.deployMover.run(CommandPayloadSchemas['deploy.move'].parse(payload)));
      } else if (command === 'deploy.exec') {
        // Runs an approved deploy outside any model. A refusal or a failed deploy is an ANSWER: the server never retries it.
        const p = CommandPayloadSchemas['deploy.exec'].parse(payload);
        const unsigned = this.checkDeploySignature(p);
        done(true, unsigned ?? (await this.deployExec.run(p)));
      } else if (command === 'release.prepare') {
        done(true, await this.releasePrepare(CommandPayloadSchemas['release.prepare'].parse(payload)));
      } else if (command === 'deploy.secret.set') {
        // Ciphertext in, a fact out: the value is never in an answer, a log line or an event.
        done(true, this.deploySecrets.setFor(CommandPayloadSchemas['deploy.secret.set'].parse(payload)));
      } else if (command === 'vault.configure') {
        this.vaults.configure(CommandPayloadSchemas['vault.configure'].parse(payload));
        done(true, { vaults: this.vaults.configured() });
      } else if (command === 'vault.write') {
        done(true, await this.vaults.write(CommandPayloadSchemas['vault.write'].parse(payload)));
      } else if (command === 'vault.write_file') {
        done(
          true,
          await this.vaults.writeFile(CommandPayloadSchemas['vault.write_file'].parse(payload), (id) =>
            this.serverHttp.documentFile(id),
          ),
        );
      } else if (command === 'vault.read_file') {
        // Read-only: a hand-placed vault file the server adopts as a document; the bytes go to its upload ticket.
        done(
          true,
          await this.vaults.readFile(CommandPayloadSchemas['vault.read_file'].parse(payload), (id, bytes) =>
            this.serverHttp.uploadDocument(id, bytes),
          ),
        );
      } else if (command === 'vault.remove') {
        // The owner undid an approval: the document and its stub leave the vault's docs folder.
        done(true, await this.vaults.remove(CommandPayloadSchemas['vault.remove'].parse(payload)));
      } else if (command === 'vault.move') {
        done(true, await this.vaults.move(CommandPayloadSchemas['vault.move'].parse(payload)));
      } else if (command === 'vault.merge') {
        done(true, await this.vaults.merge(CommandPayloadSchemas['vault.merge'].parse(payload)));
      } else if (command === 'card.restack') {
        done(true, await this.restack(CommandPayloadSchemas['card.restack'].parse(payload)));
      } else if (command === 'card.rebuild') {
        done(true, await this.rebuild(CommandPayloadSchemas['card.rebuild'].parse(payload)));
      } else if (command === 'finalize.execute') {
        const p = CommandPayloadSchemas['finalize.execute'].parse(payload);
        const repo = await this.findRepo(p.remoteUrlNormalized);
        if (!repo) {
          done(true, { ok: false, action: p.action, error: `no local clone for ${p.remoteUrlNormalized}` });
        } else {
          const scope = this.scopeFor(p.postAs);
          const sshRefusal = appOriginRefusal(scope, repo.remoteUrl);
          const completion = sshRefusal
            ? { ok: false, action: p.action, error: sshRefusal }
            : // the runner's own work on the card worktree, never the DevOps engineer's (REVIEW B1)
              await withWorktreeHeld(
                this.paths.worktreePath(p.projectKey, p.ref, p.projectId),
                'finalize',
                () =>
                  executeCompletion({
                    payload: p,
                    repoPath: repo.localPath,
                    appProbe: this.appProbe,
                    worktreePath: this.paths.worktreePath(p.projectKey, p.ref, p.projectId),
                    worktreesDir: this.paths.worktrees,
                    integrationDir: this.paths.integration,
                    ledger: BranchLedger.forRoot(this.paths.root, (m) => this.log.warn(m)),
                    pr: this.opts.prCreator ?? forgePrCreator(scope.forgeEnv),
                    auth: scope.auth,
                    renew: scope.renew,
                    rules:
                      this.opts.branchRules ??
                      ((cwd, branch, forge) => branchRulesFor(scope.forgeEnv, cwd, branch, forge)),
                  }),
              );
          done(true, completion);
          // The working branch on origin may have moved (a merge, or a pull request merged since): bring the local one along.
          if (completion.ok && (p.action === 'pr' || p.action === 'merge'))
            void this.sync.sync({
              repoId: p.repoId,
              remoteUrlNormalized: p.remoteUrlNormalized,
              workingBranch: p.baseBranch,
            });
        }
      } else if (command === 'repo.open_pr') {
        // "No clone here", "nothing to open" and every git host refusal are answers (ok:true, result.ok:false).
        const p = CommandPayloadSchemas['repo.open_pr'].parse(payload);
        const repo = await this.findRepo(p.remoteUrlNormalized);
        done(
          true,
          repo
            ? await this.openPrAs(p, repo)
            : { ok: false, error: `no local clone for ${p.remoteUrlNormalized}` },
        );
      } else if (command === 'repo.release_facts') {
        // Read-only. "No clone here" and a missing branch are answers (ok:true, result.ok:false).
        const p = CommandPayloadSchemas['repo.release_facts'].parse(payload);
        const repo = await this.findRepo(p.remoteUrlNormalized);
        done(
          true,
          repo
            ? await readReleaseFacts({
                payload: p,
                repoPath: repo.localPath,
                auth: this.scopeFor(p.postAs).auth,
                findRepo: (n) => this.findRepo(n),
              })
            : { ok: false, error: `no local clone for ${p.remoteUrlNormalized}` },
        );
      } else if (command === 'repo.list_prs') {
        // Read-only (PR-only review). "No clone here", an unsupported git host and a missing login are answers.
        const p = CommandPayloadSchemas['repo.list_prs'].parse(payload);
        const repo = await this.findRepo(p.remoteUrlNormalized);
        done(
          true,
          await listOpenPrs({
            payload: p,
            remoteUrl: repo?.remoteUrl ?? null,
            forgeEnv: this.scopeFor(p.postAs).forgeEnv,
          }),
        );
      } else if (command === 'repo.commit_status') {
        // Sets one commit status with the size check status token. A resent command for a post that is still live
        // is answered once, under its own command id.
        const p = CommandPayloadSchemas['repo.commit_status'].parse(payload);
        const repo = await this.findRepo(p.remoteUrlNormalized);
        done(
          true,
          await this.statusPosts.once(p.statusId, () =>
            postCommitStatus({
              payload: p,
              remoteUrl: repo?.remoteUrl ?? null,
              forgeEnv: this.scopeFor(p.postAs).forgeEnv,
            }),
          ),
        );
      } else if (command === 'repo.list_merged_prs') {
        // Read-only (20-PR replay). "No clone here", an unsupported git host and a missing login are answers.
        const p = CommandPayloadSchemas['repo.list_merged_prs'].parse(payload);
        const repo = await this.findRepo(p.remoteUrlNormalized);
        done(
          true,
          await listMergedPrs({
            payload: p,
            remoteUrl: repo?.remoteUrl ?? null,
            forgeEnv: this.scopeFor(p.postAs).forgeEnv,
          }),
        );
      } else if (command === 'project.plan') {
        // Ada drafts a project plan: always answers ok with a plan, a question or a failure (never part of a plan).
        done(true, await this.plans.run(payload));
      } else if (command === 'project.plan.cancel') {
        done(true, this.plans.cancel(payload));
      } else if (command === 'app.draft') {
        // Ada drafts an app: always answers ok with a draft, a question or a failure.
        done(true, await this.appDrafts.run(payload));
      } else if (command === 'app.draft.cancel') {
        done(true, this.appDrafts.cancel(payload));
      } else if (command === 'pr_review.run') {
        // The run never posts: it answers with its findings, a timeout or a failure. A resent command for a live run
        // awaits the same run (one model session) and answers under its own command id.
        const p = CommandPayloadSchemas['pr_review.run'].parse(payload);
        done(true, await this.prReviews.run(p));
      } else if (command === 'devops.closed') {
        done(true, await this.closeDevopsRequest(CommandPayloadSchemas['devops.closed'].parse(payload)));
      } else if (command === 'devops.cancel') {
        done(true, this.cancelDevopsRequest(CommandPayloadSchemas['devops.cancel'].parse(payload)));
      } else if (command === 'pr_review.cancel') {
        const p = CommandPayloadSchemas['pr_review.cancel'].parse(payload);
        done(true, this.prReviews.cancel(p));
      } else if (command === 'pr_review.post') {
        const p = CommandPayloadSchemas['pr_review.post'].parse(payload);
        done(true, await this.prReviews.post(p));
      } else if (command === 'pr_review.notice') {
        // A body-only comment review that tells the author to split the pull request (reviewer token, never gh).
        const p = CommandPayloadSchemas['pr_review.notice'].parse(payload);
        done(true, await this.prReviews.notice(p));
      } else if (command === 'release.ship') {
        // "No clone here" and every git refusal are answers (ok:true, result.ok:false): the server puts them on the desk.
        const p = CommandPayloadSchemas['release.ship'].parse(payload);
        const repo = await this.findRepo(p.remoteUrlNormalized);
        const result = repo
          ? await shipReleaseCommit({
              payload: p,
              repoPath: repo.localPath,
              appProbe: this.appProbe,
              integrationDir: this.paths.integration,
              auth: this.scopeFor(p.postAs).auth,
              // The repository's own formatter on the files the release commit writes, with the toolchain PATH.
              exec: async (cmd, args, o) => {
                const tc = this.toolchains.resolve();
                const r = await this.exec.run(cmd, args, {
                  cwd: o.cwd,
                  timeoutMs: o.timeoutMs,
                  env: { ...tc.env, PATH: toolchainPathValue(tc.pathDirs, process.env.PATH) },
                });
                return { ...r, timedOut: false };
              },
              toolPathDirs: toolchainPathDirs(this.toolchains.resolve().pathDirs, process.env.PATH),
              formatterPinned: (hash) => this.authority.policy().formatterPins.includes(hash),
              // easy-runner-setup: the unapproved formatter becomes a local step with its copy-paste command
              onUnpinnedFormatter: (hash) =>
                this.approvals.needStep({
                  key: `formatter.pin:${hash}`,
                  kind: 'formatter.pin',
                  summary: `approve the release formatting settings of ${p.projectName}`,
                  verb: 'formatter pin',
                  args: [hash],
                }),
            })
          : {
              ok: false,
              step: 'prepare',
              error: `no local clone for ${p.remoteUrlNormalized}`,
              components: [],
              notices: [],
            };
        done(true, result);
        if (result.ok)
          void this.sync.sync({
            repoId: p.repoId,
            remoteUrlNormalized: p.remoteUrlNormalized,
            workingBranch: p.workingBranch,
          });
      } else if (command === 'release.ref_cleanup') {
        // The kept ref of a dismissed release: no clone here means there is no ref to remove either.
        const p = CommandPayloadSchemas['release.ref_cleanup'].parse(payload);
        const repo = await this.findRepo(p.remoteUrlNormalized);
        done(
          true,
          repo ? await deleteKeptReleaseRef(repo.localPath, p.version) : { ok: true, deleted: false },
        );
      } else if (command === 'release.docs_prep') {
        // "No clone here" and every git refusal are answers (ok:true, result.state:'failed'): the server fails the run.
        const p = CommandPayloadSchemas['release.docs_prep'].parse(payload);
        const repo = await this.findRepo(p.remoteUrlNormalized);
        const result = repo
          ? await runReleaseDocsPrep({
              payload: p,
              repoPath: repo.localPath,
              appProbe: this.appProbe,
              integrationDir: this.paths.integration,
              dataDir: this.paths.root,
              auth: this.scopeFor(p.postAs).auth,
              // The repository's own commands (PDF guide, assistant pack, videos): always in the runner's sandbox.
              execFor: sandboxedDocsPrepExec({
                runnerRoot: this.paths.root,
                realHome: homedir(),
                cacheRoot: sharedCacheRoot(this.paths),
                launcher: this.docsPrepLauncher,
                toolchains: () => this.toolchains.resolve(),
                log: this.log,
              }),
            })
          : {
              ok: false,
              state: 'failed' as const,
              error: `no local clone for ${p.remoteUrlNormalized}`,
              files: [],
              notices: [],
            };
        done(true, result);
        if (result.pushed)
          void this.sync.sync({
            repoId: p.repoId,
            remoteUrlNormalized: p.remoteUrlNormalized,
            workingBranch: p.releaseBranch,
          });
      } else if (command === 'release.publish') {
        // "No clone here", "not merged yet" and every git or forge refusal are answers (ok:true): the server decides.
        const p = CommandPayloadSchemas['release.publish'].parse(payload);
        const repo = await this.findRepo(p.remoteUrlNormalized);
        const relScope = this.scopeFor(p.postAs);
        const result = repo
          ? await publishRelease({
              payload: p,
              repoPath: repo.localPath,
              appProbe: this.appProbe,
              integrationDir: this.paths.integration,
              forgeEnv: relScope.forgeEnv,
              auth: relScope.auth,
              renew: relScope.renew,
              pr: this.opts.prCreator ?? forgePrCreator(relScope.forgeEnv),
            })
          : {
              ok: false,
              stage: 'failed' as const,
              failedStep: 'land' as const,
              error: `no local clone for ${p.remoteUrlNormalized}`,
            };
        done(true, result);
        if (result.land?.by === 'guildwise')
          void this.sync.sync({
            repoId: p.repoId,
            remoteUrlNormalized: p.remoteUrlNormalized,
            workingBranch: p.workingBranch,
          });
      } else if (command === 'repo.bump_submodule') {
        // "No clone here", "not a submodule", a refused push: answers (ok:true, result.ok:false), the server decides.
        const p = CommandPayloadSchemas['repo.bump_submodule'].parse(payload);
        const repo = await this.findRepo(p.remoteUrlNormalized);
        done(
          true,
          repo
            ? await bumpSubmodule({
                payload: p,
                repoPath: repo.localPath,
                appProbe: this.appProbe,
                integrationDir: this.paths.integration,
                auth: this.scopeFor(p.postAs).auth,
              })
            : { ok: false, error: `no local clone for ${p.remoteUrlNormalized}` },
        );
      } else if (command === 'repair.run') {
        // Owner's Card 71: Ada's repair, sent only after the server measured a ground. A refusal is an answer (ok:true);
        // the command is at-most-once, so it never runs twice.
        const p = CommandPayloadSchemas['repair.run'].parse(payload);
        done(
          true,
          await this.supervisor.adaRepair(
            p,
            (orgId) => this.authority.maintenanceAllowed?.(orgId, 'repair.ada') === true,
          ),
        );
      } else if (command === 'outbound.post') {
        // Failures are answered as `ok:true, result.ok:false`: the server turns them into a desk alert, not a blind retry.
        done(true, await this.outbound.run(CommandPayloadSchemas['outbound.post'].parse(payload), commandId));
      } else if (command === 'branch.check_merged') {
        // "Not merged" and "no clone here" are answers (ok:true); the server asks again later.
        const p = CommandPayloadSchemas['branch.check_merged'].parse(payload);
        const repo = await this.findRepo(p.remoteUrlNormalized);
        done(
          true,
          repo
            ? await checkBranchMerged({
                repoPath: repo.localPath,
                payload: p,
                // without a plan: git's own credentials, exactly as before
                ...(p.postAs ? { auth: (url: string) => this.scopeFor(p.postAs).auth(url) } : {}),
              })
            : { merged: false, reason: `no local clone for ${p.remoteUrlNormalized}` },
        );
      } else if (command === 'integration.run') {
        // A failed poll is an answer (ok:true, result.ok:false): the server shows it in the schedule's history.
        done(true, await this.poller.run(CommandPayloadSchemas['integration.run'].parse(payload)));
      } else if (command === 'delivery.send') {
        // A failed send is an answer (ok:true, result.ok:false, retryable): the schedule's history shows the reason.
        done(true, await this.outboundDelivery.run(CommandPayloadSchemas['delivery.send'].parse(payload)));
      } else if (command === 'journey.webhook.call') {
        // A failed call is an answer (ok:true, result.ok:false, retryable): the server retries with backoff.
        done(
          true,
          await this.journeyWebhook.run(CommandPayloadSchemas['journey.webhook.call'].parse(payload)),
        );
      } else if (command === 'repo.create') {
        // Failures are answered as `ok:true, result.ok:false`: the server puts them on the desk.
        done(true, await this.repoCreator.run(CommandPayloadSchemas['repo.create'].parse(payload)));
      } else if (command === 'repo.create_local') {
        done(
          true,
          await this.localRepoCreator.run(CommandPayloadSchemas['repo.create_local'].parse(payload)),
        );
      } else if (command === 'repo.move_to_host') {
        done(true, await this.repoMover.run(CommandPayloadSchemas['repo.move_to_host'].parse(payload)));
      } else if (command === 'bootstrap.step') {
        // Every refusal is an answer (ok:true, result.ok:false) with a code: the server never sees a free-text error.
        done(true, await this.bootstrap.run(CommandPayloadSchemas['bootstrap.step'].parse(payload)));
      } else if (command === 'repo.clone') {
        // A clone that cannot be done is an answer (ok:true, result.ok:false): the Repositories tab shows why.
        const p = CommandPayloadSchemas['repo.clone'].parse(payload);
        this.readiness.cloneStart(p.remoteUrl, p.name);
        let r: Awaited<ReturnType<RepoCloner['run']>>;
        try {
          r = await this.repoCloner.run(p);
        } catch (err) {
          this.readiness.cloneEnd(p.remoteUrl, p.name, {
            ok: false,
            state: 'failed',
            error: err instanceof Error ? err.message : String(err),
          });
          throw err;
        }
        this.readiness.cloneEnd(p.remoteUrl, p.name, r);
        done(true, r);
      } else if (command === 'env.ensure') {
        const approved = this.approvedEnv.get(commandId);
        this.approvedEnv.delete(commandId);
        const p = CommandPayloadSchemas['env.ensure'].parse(payload);
        const names = p.repos.map((x) => x.name);
        this.readiness.ensureStart(p.projectId, names);
        if (!approved) {
          let r: Awaited<ReturnType<Runner['ensureEnv']>>;
          try {
            r = await this.ensureEnv(p);
          } catch (err) {
            this.readiness.ensureFailed(p.projectId, names, err instanceof Error ? err.message : String(err));
            throw err;
          }
          this.readiness.ensureEnd(p.projectId, names, r);
          done(true, r);
        } else {
          const policy = this.authority.policy();
          const depsRepos = depsAllowedFor(policy, p.repos);
          const report = await this.ensureEnv(p, {
            approvedActions: approved,
            toolDownloadsOk: toolDownloadsAllowed(policy),
            ...(depsRepos.length ? { depsAllowed: (remote: string) => depsRepos.includes(remote) } : {}),
          });
          const changed = report.tools.filter((t) => t.detail === CHANGED_SINCE_APPROVAL);
          const again = changed.length ? heldEnvEnsure(policy, payload, []) : null;
          if (again?.action === 'hold') {
            // what changed after the yes is not covered: planned and held again (the same command waits for it)
            this.log.info(
              `env.ensure ${p.projectId}: ${changed.length} step(s) changed since your yes; they wait for a new one`,
            );
            this.holdEnvPlanned(commandId, payload, again, { afterApprovedRun: true });
          } else {
            this.readiness.ensureEnd(p.projectId, names, report);
            done(true, report);
          }
        }
      } else if (command === 'repo.initial_commit') {
        // A refusal is an answer (ok:true, result.ok:false): the desk item says why.
        done(true, await this.initialCommit(CommandPayloadSchemas['repo.initial_commit'].parse(payload)));
      } else if (command === 'rights.verify') {
        const p = CommandPayloadSchemas['rights.verify'].parse(payload);
        done(true, await verifyRights(p.access, { exec: this.exec, platform: this.platform() }));
      } else if (command === 'git.status') {
        await this.reportGit(true);
        done(true, { reported: true });
      } else if (command === 'repo.access') {
        // The origin of the clone follows the repository's access method; a failure is an answer, not a command error.
        done(true, await this.repoAccess.run(CommandPayloadSchemas['repo.access'].parse(payload)));
      } else if (command === 'github.access') {
        // GWP-247: where the team may work on GitHub and the default owner, kept on this computer
        const p = CommandPayloadSchemas['github.access'].parse(payload);
        const host = p.host ?? 'github.com';
        const r = applyAccessChange(fileAccessStore(this.paths.root), host, {
          ...(p.limit ? { limit: p.limit } : {}),
          ...(p.defaultOwner ? { defaultOwner: p.defaultOwner } : {}),
        });
        if (!r.ok) throw new Error(r.error);
        if (r.widened) this.log.info(`GitHub limit on ${host} widened to "${r.entry.limit.mode}"`);
        this.lastGit = '';
        await this.reportGit(true);
        this.preflight.recheck('git-host');
        done(true, { ok: true });
      } else if (command === 'git.ssh') {
        const p = CommandPayloadSchemas['git.ssh'].parse(payload);
        const ssh = this.forgeEnv.ssh;
        if (!ssh) throw new Error('ssh is not available on this computer');
        let result: Awaited<ReturnType<typeof runSshAction>>;
        try {
          result = await runSshAction(this.exec, ssh, {
            provider: p.provider,
            host: p.host ?? defaultHost(p.provider),
            action: p.action,
            defaultMethod: p.defaultMethod,
            key: p.key,
            keyPath: p.keyPath,
            repoUrl: p.repoUrl,
          });
        } catch (err) {
          await this.reportGit(true);
          this.preflight.recheck('git-host');
          throw err;
        }
        await this.reportGit(true);
        this.preflight.recheck('git-host');
        done(true, result);
      } else if (command === 'repo.inspect') {
        // A repository that cannot be read is an answer (ok:true, result.ok:false): the new-project page says why.
        done(true, await this.repoInspector.run(CommandPayloadSchemas['repo.inspect'].parse(payload)));
      } else if (command === 'forge.repos') {
        done(true, await this.listForgeRepos(CommandPayloadSchemas['forge.repos'].parse(payload)));
      } else if (command === 'org.folder') {
        done(true, await this.applyOrgFolder(CommandPayloadSchemas['org.folder'].parse(payload)));
      } else if (command === 'tool.install' || command === 'tool.decline') {
        const { requestId } = CommandPayloadSchemas[command].parse(payload);
        done(true, this.toolAnswer(command, requestId));
      } else if (command === 'tool.retry') {
        const { toolId, projectId } = CommandPayloadSchemas['tool.retry'].parse(payload);
        const tm = this.toolManager(createUserInstaller(), this.opts.toolchainsRoot ?? toolchainsRoot());
        done(true, { ok: tm.retry(toolId, projectId) });
      } else if (command === 'toolchain.remove') {
        const { name } = CommandPayloadSchemas['toolchain.remove'].parse(payload);
        const removed = this.toolchains.remove(name);
        this.reportToolchains(false);
        done(true, { removed });
      } else if (
        command === 'integration.connect' ||
        command === 'integration.begin' ||
        command === 'integration.input' ||
        command === 'integration.cancel' ||
        command === 'integration.test' ||
        command === 'integration.remove' ||
        command === 'integration.install'
      ) {
        // Refusals (web turned off, wrong envelope, machine-wide login) are answers: ok:true with a sentence, never a retry.
        done(true, await this.integrations.handle(command, payload));
      } else if (command === 'app.access_check') {
        // Which project repositories the app's installation reaches: states and value-free reasons only.
        done(true, await checkAppAccess(this.appBroker(), payload, globalThis.fetch));
      } else if (command.startsWith('app.')) {
        // Automated apps (Settings > Automated apps): typed refusals are answers, never a retry; never a key or token.
        done(true, await this.integrations.handleApp(command, payload));
      } else if (command.startsWith('storage.')) {
        // Typed errors are answers (ok:true with `error`), never a retry; no secret is ever in an answer.
        done(true, await this.storage.handle(command, payload));
      } else if (command === 'env.secret.set') {
        // Ciphertext in, a fact out: the value is never in an answer, a log line or an event.
        done(true, this.targetSecrets.set(CommandPayloadSchemas['env.secret.set'].parse(payload)));
      } else if (command === 'packs.sync') {
        // Clone/fetch, pin, index and enforce the packs the server wants here; the answers are `packs.report` messages.
        const sync = CommandPayloadSchemas['packs.sync'].parse(payload);
        // The owner's blocked project-repository capabilities (additive: an older server sends none).
        this.capabilities.setBlocked(sync.blocked);
        // R3c (Q52): an unreviewed or changed project-repository capability is unusable (additive: an older server sends none).
        this.capabilities.setReviewed(sync.reviewed);
        await this.packs.sync(sync.packs);
        done(true, { packs: this.packs.summary().length });
      } else if (command === 'pack.check') {
        const p = CommandPayloadSchemas['pack.check'].parse(payload);
        await this.packs.check(p.packId, p.ref);
        done(true, {});
      } else if (command === 'pack.credential.set') {
        // Ciphertext in, a fact out: the deploy key or token is never in an answer, a log line or an event.
        const p = CommandPayloadSchemas['pack.credential.set'].parse(payload);
        done(true, await this.packCredentials.set(p));
      } else if (command === 'pack.credential.clear') {
        this.packCredentials.clear(CommandPayloadSchemas['pack.credential.clear'].parse(payload).packId);
        done(true, { cleared: true });
      } else if (command === 'pack.author.save') {
        done(
          true,
          await this.packs.saveAuthoredFiles(CommandPayloadSchemas['pack.author.save'].parse(payload)),
        );
      } else if (command === 'pack.read') {
        done(true, await this.packs.readFiles(CommandPayloadSchemas['pack.read'].parse(payload)));
      } else if (command === 'pack.persona.read') {
        const p = CommandPayloadSchemas['pack.persona.read'].parse(payload);
        done(true, this.packs.readPersona(p.packId, p.key));
      } else if (command === 'pack.bundle.request') {
        done(
          true,
          await this.packs.bundleRequest(CommandPayloadSchemas['pack.bundle.request'].parse(payload)),
        );
      } else if (command === 'pack.bundle.put') {
        done(true, await this.packs.bundlePut(CommandPayloadSchemas['pack.bundle.put'].parse(payload)));
      } else if (command === 'provider.key.set') {
        // Ciphertext in, a fact out (like env.secret.set): the key is never in an answer, a log line or an event.
        const r = this.providers.set(CommandPayloadSchemas['provider.key.set'].parse(payload));
        void this.reportRuntimes();
        done(true, r);
      } else if (command === 'provider.key.clear') {
        this.providers.clearPayload(CommandPayloadSchemas['provider.key.clear'].parse(payload));
        void this.reportRuntimes();
        done(true, { cleared: true });
      } else if (command === 'safety.request') {
        // A6: approved with the passkey of this computer (or in the terminal): applied through the same code as setup
        const p = CommandPayloadSchemas['safety.request'].parse(payload);
        const store = new PolicyStore(this.opts.policyDir ?? policyDir());
        if (store.read().error) {
          done(true, { ok: false, state: 'failed', reason: 'The local policy file is not valid.' });
        } else {
          try {
            // compare-and-set: the base is checked against the file update() reads, in the same call that writes it
            store.update((cur) => {
              if (p.base !== safetyHash(cur)) throw new SafetyChangeStale();
              return applySafetyChange(cur, p.change, this.safetyInputs('all', store.file));
            });
            this.log.info(`audit safety.change ${JSON.stringify({ change: p.change, via: 'approval' })}`);
            done(true, { ok: true, state: 'applied' });
            this.reportSafetyState();
          } catch (err) {
            if (err instanceof SafetyChangeStale) {
              done(true, {
                ok: false,
                state: 'stale',
                reason: 'The settings changed after this was asked. Nothing changed.',
              });
            } else {
              const reason =
                err instanceof SafetyChangeRefused
                  ? `${err.message}. Nothing changed.`
                  : 'The computer could not write its settings. Nothing changed.';
              done(true, { ok: false, state: 'failed', reason: reason.slice(0, 300) });
              this.reportSafetyState();
            }
          }
        }
      } else if (command === 'provider.endpoints.set') {
        // Exact host:port entries of private endpoints this workstation may reach (not secret); reported back with the runtimes.
        const r = this.providers.setEndpoints(
          CommandPayloadSchemas['provider.endpoints.set'].parse(payload).endpoints,
        );
        void this.reportRuntimes();
        done(true, r);
      } else if (command === 'provider.key.reseal') {
        // An Owner or Admin approved sharing the organization key with another workstation: seal it to that runner's key. The
        // answer carries the ciphertext for the server to relay; the plain key never leaves this function.
        const p = CommandPayloadSchemas['provider.key.reseal'].parse(payload);
        const r = await this.providers.reseal({
          provider: p.provider,
          orgId: p.orgId,
          targetKeyId: p.targetKeyId,
          targetPublicKey: p.targetPublicKey,
          ...(p.approval ? { approval: p.approval } : {}),
          ...(p.generation ? { generation: p.generation } : {}),
        });
        done(r.ok, r, r.ok ? undefined : r.error);
      } else if (command === 'env.secret.clear') {
        const p = CommandPayloadSchemas['env.secret.clear'].parse(payload);
        this.targetSecrets.clear(p.targetId, p.name);
        done(true, { cleared: true });
      } else {
        done(false, undefined, `command ${command} is not supported by this Guildwise app version`);
      }
    } catch (err) {
      done(false, undefined, err instanceof Error ? err.message : String(err));
    }
  }
}

/**
 * Office work only: the reason a shift may not start on this computer, or null. Only business shifts with no worktree on the
 * model-only runtime run here; code, DevOps and any other runtime are refused with the office explanation.
 */
export function officeShiftRefusal(
  mode: 'full' | 'office',
  msg: {
    kind: string;
    worktree: unknown;
    agent: { runtime: string; isDevops: boolean };
  },
): string | null {
  if (mode !== 'office') return null;
  if (msg.worktree || msg.kind === 'devops' || msg.agent.isDevops || msg.agent.runtime !== 'direct-model')
    return `${OFFICE_ONLY_ERROR}: ${officeRefusal('code_role').body}`;
  return null;
}

/**
 * The commands an office-only computer never runs: everything that needs git, a repository, a vault clone, files, a run
 * environment, a toolchain or a shell. Provider keys, packs, integrations, storage, limits and runner updates still run.
 */
export const OFFICE_REFUSED_COMMANDS: readonly string[] = [
  'repo.',
  'repos.',
  'vault.',
  'run.',
  'env.',
  'worktree.',
  'worktrees.',
  'finalize.',
  'branch.',
  'git.',
  'forge.',
  'pr_review.',
  'release.',
  'toolchain.',
  // the tool manager's answers and retries (`tool.install`, `tool.decline`, `tool.retry`): no toolchains here
  'tool.',
  'deploy.',
  'recipe.',
  'ci.',
  'postmerge.',
  'testrun.',
  'suite.',
  'graph.',
  'rights.',
  'org.folder',
];

/** Office work only: the reason a server command may not run on this computer, or null. */
export function officeCommandRefusal(mode: 'full' | 'office', command: string): string | null {
  if (mode !== 'office') return null;
  if (!OFFICE_REFUSED_COMMANDS.some((p) => (p.endsWith('.') ? command.startsWith(p) : command === p)))
    return null;
  return `${OFFICE_ONLY_ERROR}: ${officeRefusal(command.startsWith('repo') ? 'repository' : 'code_project').body}`;
}

/**
 * Office work only: the start-up work this computer skips. It has no repositories, vault clones, sandbox, toolchains,
 * Docker, run environments or DevOps engineer, so none of their scans, sweeps, probes or reports run.
 */
export function officeSkips(mode: 'full' | 'office'): boolean {
  return mode === 'office';
}
