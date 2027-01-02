import { z } from 'zod';
import { ProviderAccountPromotePayloadSchema } from '../accounts/provider-accounts.ts';
import { MaintenanceActionSchema } from '../api/least-privilege.ts';
import {
  AppAdoptPayloadSchema,
  AppConnectPayloadSchema,
  AppRemovePayloadSchema,
  AppSyncPayloadSchema,
  AppTestPayloadSchema,
} from '../apps/index.ts';
import { BriefAttachmentSchema } from '../attachments/index.ts';
import { BootstrapStepPayloadSchema } from '../bootstrap/protocol.ts';
import { PackAgentBriefSchema } from '../capabilities/pack-team.ts';
import {
  PackAuthorSavePayloadSchema,
  PackBundlePutPayloadSchema,
  PackBundleRequestPayloadSchema,
  PackCheckPayloadSchema,
  PackCredentialClearPayloadSchema,
  PackCredentialSetPayloadSchema,
  PackPersonaReadPayloadSchema,
  PackReadPayloadSchema,
  PacksReportSchema,
  PacksSyncPayloadSchema,
  ProjectCapabilitiesReportSchema,
} from '../capabilities/pack-wire.ts';
import { CapabilityMetaSchema } from '../capabilities/parse.ts';
import { DesignReviewBriefSchema } from '../cards/design-approval.ts';
import {
  E2E_CHANGES_PER_CARD_MAX,
  E2eChangeEntrySchema,
  RoutedE2eChangesSchema,
} from '../cards/e2e-changes.ts';
import {
  CHANGED_PATHS_MAX,
  CHECK_EVIDENCE_MAX,
  CheckEvidenceSchema,
  DiffUploadSchema,
  E2eAreaMapSchema,
} from '../cards/lean-v6.ts';
import { PriorityScaleSchema } from '../cards/priority.ts';
import { DiffStats, StoredCompletionAction } from '../cards/types.ts';
import { RunnerDiagnosticsRequestSchema } from '../ceo/diagnostics.ts';
import { InvolvementKind, InvolvementLevel, SwitchValue } from '../ceo/involvement-schema.ts';
import { CeoShiftSchema } from '../ceo/ipc.ts';
import { CeoOrderSpecSchema, CeoTurnProfile, ToolCountsSchema } from '../ceo/turns.ts';
import {
  AccountKeySchema,
  ClaudeAccountEnsurePayloadSchema,
  ClaudeAccountInfoSchema,
} from '../claude/accounts.ts';
import { ConsultationPart, ConsultShiftSchema } from '../consultations/index.ts';
import { DelegationSpecSchema } from '../delegate/grants.ts';
import { CI_LOG_FETCH_MAX_BYTES, CiRunPayloadSchema } from '../delivery/ci-run.ts';
import {
  DeployConnectPayloadSchema,
  DeployKeyPayloadSchema,
  DeployPreparePayloadSchema,
  DeployRevokePayloadSchema,
  HostKeyScanPayloadSchema,
} from '../delivery/connect.ts';
import { DeployMovePayloadSchema } from '../delivery/move.ts';
import { DeployProbePayloadSchema } from '../delivery/probe.ts';
import {
  CiInspectPayloadSchema,
  CiWritePayloadSchema,
  DeployExecPayloadSchema,
  DeployScriptsPayloadSchema,
  DeploySecretSetPayloadSchema,
  RecipeFilesPayloadSchema,
  RecipeInspectPayloadSchema,
  RecipeWritePayloadSchema,
} from '../delivery/protocol.ts';
import {
  EnvEnsurePayloadSchema,
  RepoClonePayloadSchema,
  RepoInitialCommitPayloadSchema,
  RightsVerifyPayloadSchema,
  SudoKeySchema,
} from '../devops/environment.ts';
import { DevopsShiftSchema } from '../devops/index.ts';
import { RepairAuditSchema } from '../devops/repair.ts';
import { Usage } from '../events/define.ts';
import { DevOpsAccessSchema } from '../events/devops.ts';
import { GuardViolation, ShiftKind } from '../events/shift.ts';
import { BUILDER_TEST_GAP_REASONS, TestEnvProblem } from '../events/testing.ts';
import { VaultEventKind } from '../events/vault.ts';
import { OutboundPostPayloadSchema } from '../external/index.ts';
import { FeedItemInputSchema } from '../feed/index.ts';
import {
  ForgeKindSchema,
  ForgeReposPayloadSchema,
  GitConnectionsSchema,
  GitHubAccessPayloadSchema,
  GitSshPayloadSchema,
  RepoAccessPayloadSchema,
} from '../forge/index.ts';
import {
  GraphIndexPayloadSchema,
  GraphOrgPayloadSchema,
  OrgGraphScopeSchema,
  ShiftContextMetricsSchema,
} from '../graph/index.ts';
import { HygieneSpecSchema, SWEEP_QUERY_MAX_PATHS, WorktreesSweepPayloadSchema } from '../hygiene/index.ts';
import { PROTOCOL_VERSION, uuidv7 } from '../ids.ts';
import { IntakeContextSchema, QuestionShiftSchema } from '../intake/index.ts';
import {
  IntegrationBeginPayloadSchema,
  IntegrationCancelPayloadSchema,
  IntegrationConnectPayloadSchema,
  IntegrationInputPayloadSchema,
  IntegrationInstallPayloadSchema,
  IntegrationRequestPayloadSchema,
  IntegrationSessionMsgSchema,
  IntegrationStatusSchema,
  IntegrationsPolicySchema,
  MAX_INTEGRATION_STATUSES,
} from '../integrations/schema.ts';
import { MAX_MCP_SERVERS, McpServerInfoSchema } from '../mcp/index.ts';
import {
  ProviderKeyResealPayloadSchema,
  ReportedBackendSchema,
  ReportedKeySchema,
  ReportedModelSchema,
} from '../models/credentials.ts';
import {
  ProviderKeyClearPayloadSchema,
  ProviderKeySetPayloadSchema,
  ReportedProviderSchema,
} from '../models/direct.ts';
import { ReportedEndpointSchema } from '../models/local-endpoints.ts';
import { PrivateEndpointsSetSchema } from '../models/private-endpoints.ts';
import { WorkstationModelOverrideSchema } from '../models/workstation-override.ts';
import { BaTaskShiftSchema, BranchCheckMergedPayloadSchema } from '../phases/index.ts';
import { PreflightReportSchema } from '../preflight/index.ts';
import { RepoInspectPayloadSchema } from '../projects/repo-inspection.ts';
import { LocalTestServiceSchema } from '../projects/test-services.ts';
import { RELAY_BODY_HARD_MAX_BYTES, RELAY_RESPONSE_MAX_BYTES, RelayKindSchema } from '../relay/index.ts';
import { ReleaseDocsPrepPayloadSchema } from '../release/docs-prep-dto.ts';
import { ReleasePrepShiftSchema } from '../release/docs-prep-task.ts';
import { BumpLevelSchema, ComponentBumpSchema } from '../release/dto.ts';
import { ReleaseProjectRepoSchema, ReleaseSubmodulesSchema } from '../release/submodules.ts';
import { RELEASE_TAG_RE } from '../release/tags.ts';
import {
  CommitAsSchema,
  ComponentRuleSchema,
  ComponentRulesSchema,
  RepoCreateLocalPayloadSchema,
  RepoCreatePayloadSchema,
  RepoIdentityFactSchema,
  RepoMoveToHostPayloadSchema,
} from '../repo/index.ts';
import { AppAccessCheckPayloadSchema, PostAsPlanSchema, TrackerAppSchema } from '../repo/post-as.ts';
import { RebaseErrorInfoSchema } from '../repo/rebase-error.ts';
import {
  PrReviewCancelPayloadSchema,
  PrReviewNoticePayloadSchema,
  PrReviewPostPayloadSchema,
  PrReviewRunPayloadSchema,
} from '../review/pr-review.ts';
import { ReviewerTokenFactSchema } from '../review/reviewer-run.ts';
import { Seniority } from '../roles/schema.ts';
import { AgentTestRunPayloadSchema } from '../runs/agent-test-run.ts';
import {
  CHECKS_MAX,
  EnvSecretClearPayloadSchema,
  EnvSecretSetPayloadSchema,
  HANDOFF_BUDGET_CAP_MAX_MIN,
  IntegrationSuiteSchema,
  ShiftEnvironmentSchema,
  UNIT_SUITES_MAX,
} from '../runs/integration.ts';
import {
  MergeCheckCancelPayloadSchema,
  MergeCheckLandPayloadSchema,
  MergeCheckProgressPayloadSchema,
  MergeCheckRunPayloadSchema,
} from '../runs/merge-check-commands.ts';
import { PostMergeRunPayloadSchema } from '../runs/post-merge.ts';
import {
  RunExtendPayloadSchema,
  RunLogLinesSchema,
  RunPlanSavedMsgSchema,
  RunReplayFailedMsgSchema,
  RunRestartPayloadSchema,
  RunStartPayloadSchema,
  RunStatusSchema,
  RunStopPayloadSchema,
} from '../runs/types.ts';
import { VaultFolderSchema } from '../safe.ts';
import { SafetyRequestPayloadSchema, SafetyStateSchema as SafetyStatePayloadSchema } from '../safety.ts';
import { SignedReleaseProofSchema } from '../security/index.ts';
import { localCommandOk } from '../security/local-steps.ts';
import { SessionTurnSpecSchema } from '../sessions/index.ts';
import {
  DIRECT_UNAVAILABLE_REASONS,
  STORAGE_CHUNK_BYTES,
  STORAGE_READ_PURPOSES,
  StorageAuthBeginPayloadSchema,
  StorageAuthCancelPayloadSchema,
  StorageConnectPayloadSchema,
  StorageDevicePromptSchema,
  StorageDiscardPayloadSchema,
  StorageHealthReportSchema,
  StorageReferenceSchema,
  StorageRemovePayloadSchema,
  StorageSyncPayloadSchema,
  StorageTestPayloadSchema,
  StorageWriteErrorSchema,
} from '../storage/index.ts';
import { FinalizeExecutePayloadSchema } from '../testing/index.ts';
import {
  SuiteBatchStatusSchema,
  SuiteCountsSchema,
  SuiteJobPayloadSchema,
  SuiteJobProgressPayloadSchema,
  SuiteJobVerdictSchema,
  SuiteNotRunSchema,
} from '../testing/suite-job.ts';
import {
  VaultConfigureCommandSchema,
  VaultIdSchema,
  VaultMergeCommandSchema,
  VaultMoveCommandSchema,
  VaultReadFileCommandSchema,
  VaultRemoveCommandSchema,
  VaultWriteCommandSchema,
  VaultWriteFileCommandSchema,
} from '../vaults/index.ts';
import { type AgentRuntimeSpec, AgentRuntimeSpecSchema } from './agent-runtime.ts';
import { DiskLimitsWireSchema, DiskStatusPayloadSchema } from './disk.ts';
import { LedgerMatchSchema, RpcMethodSchema, ShiftReportSchema } from './ipc.ts';
import {
  ApprovalDenyPayloadSchema,
  ApprovalPasskeyPayloadSchema,
  ApprovalsHeldPayloadSchema,
  HelloLocalSchema,
  OrgFactsWireSchema,
  PasskeyOfferPayloadSchema,
  PasskeyWithdrawPayloadSchema,
  ReleaseArtefactPreparedPayloadSchema,
  ReleasePreparePayloadSchema,
  ReleaseSignPayloadSchema,
  SetupOffersWireSchema,
} from './security.ts';

/**
 * Runner WebSocket protocol (docs/ARCHITECTURE.md section 11.2).
 * Endpoint `wss://<host>/api/runner/ws`, header `Authorization: Bearer aomr_...`, subprotocol `aom.runner.v1`.
 * Every frame is a JSON text envelope `{ v:1, id, type, ts, ...payload }` with the payload fields inline.
 */

export const RUNNER_SUBPROTOCOL = 'aom.runner.v1';
export const RUNNER_TOKEN_PREFIX = 'aomr_';
export const WS_CLOSE = { unauthorized: 4401, forbidden: 4403, superseded: 4409 } as const;
/** The close reason of a 4403 sent because the workstation was unpaired in the web app: the runner then stops cleanly. */
export const UNPAIRED_CLOSE_REASON = 'workstation unpaired';
/**
 * The chat error a Guildwise app sends when it drops a turn because its connection or the app itself went away; the
 * server retries such a turn. `offline` is a prefix (a reason may follow after a colon). Older apps send
 * `TURN_DROPPED_BEFORE`, which the server still accepts.
 */
export const TURN_DROPPED = { offline: 'computer offline', stopped: 'the Guildwise app stopped' } as const;
export const TURN_DROPPED_BEFORE = { offline: 'workstation offline', stopped: 'runner stopped' } as const;
export const HEARTBEAT_SEC = 15;
/**
 * Path of the one-shot leave socket: the runner says its computer leaves (on uninstall) and the server unlinks it. Same
 * subprotocol and Authorization header as `/api/runner/ws`; the socket is never registered and never given work.
 */
export const RUNNER_LEAVE_PATH = '/api/runner/leave';

const msg = <T extends string, S extends z.ZodRawShape>(type: T, shape: S) =>
  z.object({
    v: z.literal(PROTOCOL_VERSION),
    id: z.string().min(1),
    type: z.literal(type),
    ts: z.iso.datetime(),
    ...shape,
  });

// ---------------------------------------------------------------- shared shapes

/**
 * Is an OS-level boundary around the agent's shell in force? `enforced`: yes. `unsandboxed`: no, and the owner opted
 * in (config `off`, or `best_effort` + `allowUnsandboxed`). `unavailable`: no, and the runtime refuses to run agents.
 */
export const SandboxStateSchema = z.enum(['enforced', 'unsandboxed', 'unavailable']);
export type SandboxState = z.infer<typeof SandboxStateSchema>;

export const RuntimeInfoSchema = z.object({
  id: z.string(),
  version: z.string(),
  available: z.boolean(),
  capabilities: z.array(z.string()),
  /** Absent from older runners and from runtimes without a sandbox concept: no warning is shown then. */
  sandbox: SandboxStateSchema.optional(),
  sandboxReason: z.string().optional(),
  /**
   * Path-limited edit (the architect, the writer): whether the runner's own write limit was proven to start on this computer
   * for this runtime, by the same check a shift start makes. `not_working` comes with the refusal text in `writeLimitReason`.
   * Absent from older runners and from runtimes without the check (direct-model, mock): read as `unknown`.
   */
  writeLimit: z.enum(['proven', 'not_working', 'unknown']).optional(),
  writeLimitReason: z.string().max(500).optional(),
  /**
   * The runtime's login: `expired` when its sign-in no longer works (Claude Code: "OAuth session expired"); such a
   * runtime is also reported `available: false` so nothing is dispatched to it. Absent from older runners.
   */
  auth: z.enum(['ok', 'expired']).optional(),
  /**
   * The runtime's model usage limit (Claude subscription session/weekly limit): `limited` until `limitedUntil`; such a
   * runtime is also reported `available: false`. `limitedLabel` is that time in the workstation's own zone ("18:00
   * (Africa/Johannesburg)") for notices. Absent from older runners and while no limit is in force.
   */
  usage: z.enum(['ok', 'limited']).optional(),
  limitedUntil: z.iso.datetime().optional(),
  limitedLabel: z.string().max(100).optional(),
  /**
   * Claude Code only: every account on the workstation (main and additional). When present the top-level `auth`,
   * `usage` and `limitedUntil` describe main, and `available` is false only when no account is usable.
   */
  accounts: z.array(ClaudeAccountInfoSchema).max(20).optional(),
  /**
   * Direct-model only: the providers whose key (or endpoint) is stored on this workstation, with the models each offers.
   * Names only, never a key. Absent from older runners and from other runtimes: no direct models are offered then.
   */
  providers: z.array(ReportedProviderSchema).max(10).optional(),
  /**
   * Direct-model runtime: every provider key or credential stored here and whose it is (workstation key over organization key).
   * Facts for the server's key resolution and spend caps; never a key. Absent from older runners.
   */
  keys: z.array(ReportedKeySchema).max(20).optional(),
  /**
   * Direct-model runtime: the workstation's private-endpoint allow-list (exact `host:port` entries, set by its owner). Not secret.
   * Absent from older runners.
   */
  privateEndpoints: z.array(z.string().max(120)).max(20).optional(),
  /**
   * Direct-model runtime: the LOCAL model endpoints (this machine or a private network) the stored gateway and OpenAI-compatible
   * credentials point at, with what uses each and the context window the server reports. Cloud endpoints are never listed. Absent
   * from older runners.
   */
  endpoints: z.array(ReportedEndpointSchema).max(20).optional(),
  /** Claude Code: the backends (Bedrock, Vertex, a gateway) that have a credential on this workstation, with their models. */
  backends: z.array(ReportedBackendSchema).max(5).optional(),
  /** Gemini CLI and opencode: the models this workstation offers (the Gemini built-ins plus the owner's extras; opencode's own list). */
  models: z.array(ReportedModelSchema).max(400).optional(),
  /** Gemini CLI: whether the runtime signs in with the owner's Google login or spends the stored `google` key. */
  authVia: z.enum(['login', 'key']).optional(),
});
export type RuntimeInfo = z.infer<typeof RuntimeInfoSchema>;

export const RepoReportSchema = z.object({
  remoteUrl: z.string(),
  localPath: z.string(),
  headBranch: z.string().nullable(),
  /** The git identity commits get in this clone without a project setting (repository, global or system git config); absent: none set. Additive. */
  identity: RepoIdentityFactSchema.nullable().optional(),
  /** Whether this workstation holds a comment-only reviewer token for the repository (never the token). Additive. */
  reviewerToken: ReviewerTokenFactSchema.optional(),
  /** The clone asks for a DCO sign-off (for example a DCO workflow); only the hint in project settings uses it. Additive. */
  signOffRequired: z
    .object({ reason: z.string().max(200) })
    .nullable()
    .optional(),
});
export type RepoReport = z.infer<typeof RepoReportSchema>;

/** Max length of a broken clone's git error on the wire (the runner trims to this; longer is cut, never refused). */
export const BROKEN_REPO_ERROR_MAX = 300;

/**
 * A clone under the repoRoots where git fails (for example an empty `.git/commondir`): never a holder of the repository.
 * `remoteUrlNormalized` is read from `.git/config` without git (null: unreadable or no origin). `error` is git's first
 * line, trimmed, with the clone's own path removed and credentials redacted.
 */
export const BrokenRepoReportSchema = z.object({
  remoteUrlNormalized: z.string().max(500).nullable(),
  localPath: z.string().max(1000),
  error: z.string().max(BROKEN_REPO_ERROR_MAX),
});
export type BrokenRepoReport = z.infer<typeof BrokenRepoReportSchema>;

/**
 * A repository found on the workstation under a repoRoot, for the "reference repositories" picker: any clone, with or
 * without a remote. Never an absolute path: `localKey` is the path relative to the repoRoot it was found under (forward
 * slashes), the stable identifier of a repository without a remote.
 */
export const CatalogRepoSchema = z.object({
  name: z.string().max(200),
  localKey: z.string().max(500),
  remoteUrlNormalized: z.string().max(500).nullable(),
});
export type CatalogRepo = z.infer<typeof CatalogRepoSchema>;

export type { AgentRuntimeSpec };
export { AgentRuntimeSpecSchema };

export const WorktreeSpecSchema = z.object({
  /**
   * `readonly`: no card branch exists yet (the card's dependencies have not landed); the runner opens a detached,
   * read-only checkout of `baseBranch` for the architect to read and removes it after the shift.
   */
  mode: z.enum(['create', 'reuse', 'readonly']),
  repoId: z.uuid(),
  remoteUrlNormalized: z.string(),
  baseBranch: z.string(),
  branchName: z.string(),
  /** Set for `reuse`. */
  path: z.string().optional(),
  /** The repository's main branch: a missing working branch is created from it (absent: the default branch). */
  mainBranch: z.string().optional(),
  /**
   * Build ahead: the card is built on another card's branch (its base card), which passed review but has not landed.
   * `create` cuts the card branch at `baseSha`; every shift checks that the card branch contains it.
   */
  stack: z
    .object({
      baseCardRef: z.string(),
      baseBranch: z.string(),
      baseSha: z.string().min(7).max(64),
      /** The base card landed: the branch must contain origin's working tip instead (the conflict build). */
      landed: z.boolean().optional(),
      /**
       * The conflict build of a stacked card: the base card's recorded head the builder merges (its content is trusted
       * for the builder end-to-end rule). Absent: not a conflict build, its target is the working branch, or an older
       * server.
       */
      mergeOnto: z
        .string()
        .regex(/^[0-9a-f]{40,64}$/)
        .optional(),
    })
    .optional(),
});
export type WorktreeSpec = z.infer<typeof WorktreeSpecSchema>;

export const ShiftBriefSchema = z.object({
  shift: z.object({
    id: z.uuid(),
    kind: ShiftKind,
    stage: z.string(),
    stageLabel: z.string(),
    doneCriteria: z.string(),
    outcomes: z.array(
      z.object({
        id: z.string(),
        label: z.string(),
        kind: z.enum(['success', 'failure']),
        data: z.string(),
        /**
         * Which verdict this outcome is (the server's `verdictKindOf`): a review or test verdict is bound to the card
         * branch head. `null`: not a verdict. Absent: an older server (the runner decides by the stage id).
         */
        verdict: z.enum(['review', 'test']).nullable().optional(),
      }),
    ),
    maxShiftMinutes: z.number().int().positive(),
    /**
     * The server takes `aom continue` at this stage (a build stage): an unfinished shift ends without a question.
     * Absent: an older server or another stage; the command is not offered.
     */
    continueAllowed: z.boolean().optional(),
  }),
  /** Contract addition: who is being briefed (the instructions open with this). */
  agent: z.object({
    id: z.uuid(),
    name: z.string(),
    seniority: Seniority,
    packAgent: PackAgentBriefSchema.optional(),
  }),
  card: z.object({
    id: z.uuid(),
    ref: z.string(),
    /**
     * The card's work reference (workReference): its intake ticket key (`ABC-1`) when it came from a client ticket,
     * otherwise `ref`. Absent: older servers.
     */
    workRef: z.string().optional(),
    /** `workRef` is the client's ticket, not the internal card ref. Absent: older servers. */
    isClientRef: z.boolean().optional(),
    title: z.string(),
    cardType: z.string(),
    fields: z.record(z.string(), z.unknown()),
    riskTier: z.enum(['small', 'large']).nullable(),
    reworkRound: z.number().int().nonnegative(),
    completionAction: StoredCompletionAction.nullable(),
    /** Business card types: the label of each custom field (key to label), shown as a Details section. Absent: none. */
    fieldLabels: z.record(z.string(), z.string()).optional(),
    docsNeeded: z.boolean(),
    /** Run the Investigate & design stage before build (absent: older servers). */
    designNeeded: z.boolean().optional(),
    /** The card only investigates: investigate -> finalize, no build. */
    investigationOnly: z.boolean().optional(),
    dependencies: z.array(
      z.object({
        ref: z.string(),
        title: z.string(),
        status: z.string(),
        /** The dependency's work is in the working branch (merged at Finalize, or done): it counts as satisfied. */
        landed: z.boolean().optional(),
        /** 'code' (needs the code) or 'order' (only the order: the card is built now and merges after it). */
        kind: z.enum(['code', 'order']).optional(),
      }),
    ),
    /** Files attached to the card: the runner copies them into a read-only folder next to the shift. */
    attachments: z.array(BriefAttachmentSchema).optional(),
    parent: z.object({ ref: z.string(), title: z.string() }).optional(),
    /** The card was made by a filled-in public form; its answers are never in the brief. */
    fromForm: z.literal(true).optional(),
    /**
     * The step may read the form submission that started its journey run (docs/investigations/APP-5, 4.6): the runner
     * fetches a read-only copy for this shift only. Ids, labels, types, sizes and scan status: never a name or an answer.
     */
    formSubmission: z
      .object({
        files: z
          .array(
            z.object({
              fileId: z.string().regex(/^[0-9a-f]{32}$/),
              label: z.string().max(500),
              contentType: z.string().max(200),
              size: z.number().int().nonnegative(),
              scan: z.enum(['clean', 'not_scanned']),
            }),
          )
          .max(100),
      })
      .optional(),
    /**
     * The card was made from an inbound e-mail (docs/design/workflow-builder.md D9): these fields (and the title) hold
     * text from an outside sender and are rendered inside an untrusted block, never as instructions.
     */
    untrusted: z
      .object({
        source: z.literal('email'),
        /** `webhook`: the text came from an incoming webhook, not an e-mail (older runners still say "e-mail"). */
        kind: z.enum(['email', 'webhook']).optional(),
        /** What the untrusted block is labelled with (`API key "<name>"`); absent: derived from `kind`. */
        label: z.string().max(120).optional(),
        fields: z.array(z.string()),
        title: z.boolean().default(true),
        from: z.string().optional(),
      })
      .optional(),
  }),
  project: z.object({
    id: z.uuid(),
    key: z.string(),
    name: z.string(),
    /** Legacy (ignored): the server no longer sends it. */
    domain: z.enum(['work', 'personal']).optional(),
    workingBranch: z.string(),
    /** The project's card branch prefix (`aom/`): branches under it are card branches. Absent: older servers. */
    branchPrefix: z.string().optional(),
    e2eGlobs: z.array(z.string()),
    architecturalGlobs: z.array(z.string()),
    vaultFolder: z.string().optional(),
    /** The project works without a repository (business card types): no branch, worktree or build text. */
    repoless: z.boolean().optional(),
    /** The sub directory of the card's repository the project lives in; absent: the repository root. */
    projectPath: z.string().optional(),
    /** The project runs the full unit suites after each merge; absent: older servers (said nothing about a later run). */
    postMergeUnits: z.boolean().optional(),
    /** M3: `PROJECT.md` from the card's vault, filled in by the runner (the site holds no vault content). */
    projectDoc: z.string().optional(),
  }),
  /**
   * Consultations about this card (asked from its shifts or by Ada): pending advice never blocks the card; the agent works
   * on what does not depend on it. Each part keeps its kind (org text or untrusted).
   */
  consultations: z
    .array(
      z.object({
        id: z.string(),
        status: z.string(),
        question: z.array(ConsultationPart).max(50),
        outcome: z.string().optional(),
        reason: z.string().optional(),
        answer: z.array(ConsultationPart).max(50).optional(),
        answeredBy: z.string().optional(),
        /** An agreed file order: whether it was applied, and why not (GWP-649). */
        order: z.object({ applied: z.boolean(), reason: z.string().max(500).optional() }).optional(),
      }),
    )
    .max(20)
    .optional(),
  /** Builder test runs not run without an environment (`BuilderTestsNotRun`): the reviewer and the tester must know. */
  testGaps: z
    .array(
      z.object({
        /**
         * The DevOps request asked to run the tests; `''`: no DevOps engineer was on the workstation, nobody was asked.
         * Stays a required string: older runners drop a `shift.start` frame that fails their schema.
         */
        requestId: z.string(),
        /** Absent: older servers (always `test_without_environment`). */
        reason: z.enum(BUILDER_TEST_GAP_REASONS).optional(),
        stage: z.string(),
        agentName: z.string(),
        at: z.string(),
        detail: z.string(),
        result: z
          .object({ status: z.enum(['done', 'failed']), summary: z.string(), at: z.string() })
          .optional(),
      }),
    )
    .optional(),
  /** The builder may ask for environment-dependent tests with `aom question --topic tests` without parking the card. */
  builderTestsNonBlocking: z.boolean().optional(),
  role: z.object({
    key: z.string(),
    name: z.string(),
    instructions: z.string(),
    coreRules: z.array(z.string()),
    extensions: z.string().optional(),
    skills: z.array(z.string()),
  }),
  /**
   * Investigate & design (docs/design/architect-and-workflows.md): where the architect writes its report and, once it
   * was recorded, what the next stages read. Absent on cards that never investigate.
   */
  investigation: z
    .object({
      /** `repo`: a path inside the worktree; `vault`: a file name (the runner writes it into the project vault). */
      reportPath: z.string(),
      location: z.enum(['repo', 'vault']),
      /** The folder the architect may write documents in (`repo`); the runner adds it to the writable globs. */
      folder: z.string().optional(),
      investigationOnly: z.boolean(),
      /** Set when the vault was asked for but the project has none: the report goes in the repository (one line for the prompt). */
      note: z.string().optional(),
      /** Merge the latest main branch first applies to this card (the architect resolves a conflict). */
      mergeMainFirst: z.boolean().default(false),
      /**
       * Designing before the card's dependencies have landed: the shift has no card branch, only a read-only checkout of
       * the working branch. The report is written in the scratch directory; the runner saves it in the vault, or hands
       * its text to the server (`deferred`), and the builder commits it on the card branch.
       */
      readOnly: z.boolean().optional(),
      /**
       * The assumption-review shift (the dependencies landed since the design was made): check each recorded assumption
       * against the landed code, then `aom design confirm` or `aom design revise`.
       */
      review: z
        .object({
          assumptions: z.array(
            z.object({ assumption: z.string(), dependency: z.string(), ifWrong: z.string() }),
          ),
          dependencies: z.array(z.string()),
        })
        .optional(),
      /** With `readOnly`: the dependencies that are not in the working branch yet, with what is known of their design. */
      unlandedDependencies: z
        .array(
          z.object({
            ref: z.string(),
            title: z.string(),
            status: z.string(),
            spec: z.string().optional(),
            report: z
              .object({
                reportPath: z.string(),
                location: z.enum(['repo', 'vault']),
                summary: z.string(),
                body: z.string().optional(),
              })
              .optional(),
          }),
        )
        .optional(),
      /** The project's size settings for the design-time size estimate (absent from older servers). */
      sizing: z
        .object({
          unit: z.string().nullable(),
          budget: z.number().nullable(),
          riskMapSet: z.boolean(),
          /** Why the size verdict is inactive (no budget or unit), else null. */
          sizeStatus: z.string().nullable(),
          /** Why the risk class is inactive (no path-to-risk map), else null. */
          riskStatus: z.string().nullable(),
        })
        .optional(),
      /** The report that was recorded by the investigate stage (later stages read it). */
      report: z
        .object({
          reportPath: z.string(),
          location: z.enum(['repo', 'vault']),
          summary: z.string(),
          commit: z.string().optional(),
          /** A repository report written before the card branch existed: the builder commits this text at `reportPath`. */
          body: z.string().optional(),
        })
        .optional(),
    })
    .optional(),
  /**
   * The reviewer's risk call on this card (backlog #70): given to the stages that test it (test, qa_steps) so they
   * look at the risky areas first.
   */
  reviewRisk: z
    .object({
      level: z.enum(['low', 'medium', 'high', 'unknown']),
      analysis: z.string(),
      qaFocus: z.string(),
    })
    .optional(),
  /** All handoffs, oldest first. */
  handoffs: z.array(
    z.object({
      stage: z.string(),
      agentName: z.string(),
      outcome: z.string(),
      note: z.string(),
      at: z.iso.datetime(),
    }),
  ),
  /** Latest rework round. */
  reviewComments: z.array(
    z.object({
      reviewerName: z.string(),
      reasons: z.array(z.string()),
      criteriaMissed: z.array(z.string()),
      comments: z.string(),
      at: z.iso.datetime(),
    }),
  ),
  /** A design review shift (code v9 `design_review`): what the reviewing architect checks. */
  designReview: DesignReviewBriefSchema.optional(),
  /** Last 30 thread messages. */
  thread: z.array(
    z.object({
      authorName: z.string(),
      kind: z.string(),
      body: z.string(),
      at: z.iso.datetime(),
      /** The message is e-mail text from an outside sender (rendered as untrusted content). */
      untrusted: z.boolean().optional(),
      /** Where untrusted text came from: an e-mail (the default) or a public API key. */
      untrustedSource: z.enum(['email', 'api_key']).optional(),
      /** The body was shortened to fit the thread window. */
      cut: z.boolean().optional(),
    }),
  ),
  /** Notes from the owner (project owner, organisation Owner/Admin) and Ada since this stage last ran. */
  ownerNotes: z
    .object({
      notes: z.array(
        z.object({
          authorName: z.string(),
          role: z.enum(['owner', 'ada']),
          body: z.string(),
          at: z.iso.datetime(),
          /** The body was cut at the per-note limit. */
          cut: z.boolean().optional(),
        }),
      ),
      /** Older notes left out by the section limit. */
      omitted: z.number().int().nonnegative(),
    })
    .optional(),
  /** How many messages the whole card thread holds (the prompt says when it shows fewer). */
  threadTotal: z.number().int().nonnegative().optional(),
  /** Ledger standing orders (M2), org + project. */
  standingOrders: z.array(z.object({ title: z.string(), body: z.string() })).default([]),
  /** Ledger entries linked to the card. */
  ledger: z
    .array(
      z.object({
        id: z.string(),
        scope: z.string(),
        title: z.string(),
        body: z.string(),
        /** Written through a public API key: outside content, rendered inside an untrusted block. */
        untrusted: z.boolean().optional(),
      }),
    )
    .default([]),
  /** How many entries the card has in all when `ledger` holds only the newest few (the prompt points at `aom ledger search`). */
  ledgerTotal: z.number().int().optional(),
  /**
   * M5: feed context for scouts and curators. `candidates` are the items the scout handed off (curator only),
   * `seenUrls` the project's seen-list (normalized), `taste` the project's `taste.md` (filled in by the runner from
   * the vault).
   */
  feed: z
    .object({
      candidates: z.array(FeedItemInputSchema).default([]),
      seenUrls: z.array(z.string()).default([]),
      taste: z.string().optional(),
      /** Explicit taste rules the manager set on the Interests page (project-wide plus this card's interest). */
      tasteSeed: z.array(z.string()).default([]),
    })
    .optional(),
  /**
   * The environment this shift tests against (a `test`-like stage with `environment: 'project'` and integration tests on
   * for the project). Absent: the shift has none (the tester follows the card's test plan as before).
   */
  environment: ShiftEnvironmentSchema.optional(),
  /**
   * The project's setting "test without an environment" is on and this is a tester shift: the runner does not require a
   * ready environment, and the tester records that none was used when there is none.
   */
  testWithoutEnvironment: z.boolean().optional(),
  /**
   * lean team, the Card Brief and the group: the short summary the planner or architect wrote for the builder, and the other
   * cards of the group (one builder works them in order, in one resumed session).
   */
  cardBrief: z.string().optional(),
  /** "E2E change required" entries of the card, oldest first (the open ones are the tester's numbered tasks). */
  e2eChanges: z.array(E2eChangeEntrySchema).max(E2E_CHANGES_PER_CARD_MAX).optional(),
  group: z
    .object({
      id: z.string(),
      cards: z.array(z.object({ ref: z.string(), title: z.string(), stage: z.string(), status: z.string() })),
    })
    .optional(),
  /** lean team, the planning shift: the other open cards of the project (to group and to order), newest first. */
  openCards: z
    .array(
      z.object({
        ref: z.string(),
        title: z.string(),
        stage: z.string(),
        groupId: z.string().optional(),
        affectedAreas: z.string().optional(),
      }),
    )
    .optional(),
  /**
   * The handoff checks of a builder, tester or writer shift on a card with a worktree: the project's confirmed checks of the
   * card's repository (the runner runs them over the whole repository at the role's success handoff), whether it should
   * propose checks (`detect`) or unit suites (`detectUnits`) from the repository first, and, for a builder only, the
   * confirmed unit suites (`units`: the tests of the changed files run at the handoff). Absent: an older server.
   */
  checks: z
    .object({
      suites: z.array(IntegrationSuiteSchema).max(CHECKS_MAX).default([]),
      detect: z.boolean().default(false),
      units: z.array(IntegrationSuiteSchema).max(UNIT_SUITES_MAX).optional(),
      detectUnits: z.boolean().optional(),
      /**
       * A tester only: the repository's confirmed unit suites, used only to run the handoff guard tests (`HANDOFF_GUARDS`)
       * in them, never a related run. Absent: an older server (the tester's guards are then skipped, no unit suite).
       */
      guardSuites: z.array(IntegrationSuiteSchema).max(UNIT_SUITES_MAX).optional(),
      /** The handoff guard tests present in the card's repository (names), filled by the runner at shift start. */
      guards: z.array(z.string().max(50)).max(10).optional(),
      /** The project's handoff budget cap in minutes (absent: an older server; the runner uses the default of 20). */
      handoffBudgetCapMin: z.number().int().min(1).max(HANDOFF_BUDGET_CAP_MAX_MIN).optional(),
    })
    .optional(),
  /**
   * A suite card's tester shift (full suite, regression): every confirmed unit suite of the repository. The runner runs
   * each whole, in the background, and reports the results itself (`test.suite` with `measured`). Absent: none.
   */
  regressionUnits: z.array(IntegrationSuiteSchema).max(UNIT_SUITES_MAX).optional(),
  /**
   * A suite card's tester shift after the runner's suite job finished: the job's result. The suite has already run; the
   * tester reads the results (`AOM_SUITE_RESULTS`) and does not rerun it. Absent: no job (the old flow).
   */
  suiteJob: z
    .object({
      jobId: z.uuid(),
      status: z.string().max(30),
      verdict: SuiteJobVerdictSchema,
      commit: z.string().max(64).nullable(),
      counts: SuiteCountsSchema,
      batches: z
        .array(
          z.object({
            seq: z.number().int().min(0),
            targets: z.array(z.string().max(120)).max(200),
            runsIn: z.enum(['sandbox', 'docker']),
            status: SuiteBatchStatusSchema,
            reason: z.string().max(500).nullable(),
            counts: SuiteCountsSchema,
          }),
        )
        .max(400),
      notRun: z.array(SuiteNotRunSchema).max(200),
      resultsSha256: z.string().max(64).nullable().optional(),
      /** The "Excluded" section of the regression report (What the regression runs), one line per entry. */
      excluded: z.array(z.string().max(500)).max(200).optional(),
    })
    .optional(),
  /** A suite card without a job: the parts the setting leaves out (the server's rows), for the note. */
  suiteScopeExcluded: z.array(z.string().max(500)).max(200).optional(),
  /**
   * A card whose builder handoff ended with unit suites that did not finish (no failures), in its Test stage: the note for
   * the tester and the suites (also in `regressionUnits`, which the runner runs whole with each suite's own timeout).
   */
  handoffUnfinished: z
    .object({
      note: z.string().max(1000),
      suites: z.array(z.string().max(60)).max(UNIT_SUITES_MAX),
    })
    .optional(),
  /** lean team: the build and unit test evidence of the card's handoff, bound to a commit (reviewers read it instead of building). */
  buildEvidence: z
    .object({
      sha: z.string(),
      commands: z.array(
        z.object({
          kind: z.string(),
          command: z.string(),
          status: z.string(),
          result: z.string(),
        }),
      ),
      /** The runner's check results at the handoff (absent: an older runner or a project without checks). */
      checks: z.array(CheckEvidenceSchema).max(CHECK_EVIDENCE_MAX).optional(),
      waived: z.string().optional(),
      at: z.string(),
    })
    .optional(),
  /** lean team: the paths of the diff that make the change high risk (computed by the server, never lowered by an agent). */
  highRisk: z.object({ paths: z.array(z.string()), labels: z.array(z.string()) }).optional(),
  /** lean team, a merge review: the commit that was reviewed and the one DevOps resolved the conflict to. */
  mergeReview: z
    .object({
      oldHead: z.string().optional(),
      newHead: z.string().optional(),
      touched: z.array(z.string()).default([]),
    })
    .optional(),
  /**
   * Checks that could not run before the runner applied a DevOps conflict resolution to this branch (review and test
   * stages): the agent runs each one again in its worktree.
   */
  conflictChecksNotRun: z
    .array(z.object({ name: z.string(), command: z.string(), reason: z.string() }))
    .optional(),
  /**
   * lean team, a tester shift: the paths of the card diff and the project's E2E area mapping (absent: the default derived from
   * the E2E folders); the runner picks the specs that belong to the card.
   */
  e2e: z
    .object({
      changedPaths: z.array(z.string()),
      mapping: E2eAreaMapSchema.nullable(),
      hint: z.string().default(''),
    })
    .optional(),
});
export type ShiftBrief = z.infer<typeof ShiftBriefSchema>;

/**
 * A repository an agent may read (read-only) on this workstation, named by its remote: the runner resolves it to the
 * local clone. `project`: a repository of the chat's own project; `reference`: one of the project's reference repositories;
 * `org`: a repository of another project of the organization (agents whose role has `readOrgRepos`, the architect).
 */
export const ReadRepoSchema = z.object({
  repoId: z.uuid(),
  name: z.string(),
  remoteUrlNormalized: z.string(),
  kind: z.enum(['project', 'reference', 'org']),
});
export type ReadRepo = z.infer<typeof ReadRepoSchema>;

/**
 * A reference repository picked from a workstation's clones (not a project repository): `localKey` (present only when
 * sent to the workstation it was picked on) names the clone in that runner's catalog; `remoteUrlNormalized` (when the
 * repository has a remote) lets any workstation that has a clone of the same remote open it. A separate field from
 * `readRepos` so older runners ignore it.
 */
export const LocalReadRepoSchema = z.object({
  name: z.string(),
  localKey: z.string().optional(),
  remoteUrlNormalized: z.string().optional(),
});
export type LocalReadRepo = z.infer<typeof LocalReadRepoSchema>;

/** The one vault a card shift may read (docs/ARCHITECTURE.md section 16.1): its project vault, or the organization vault. */
export const ShiftVaultSchema = z.object({
  vaultId: VaultIdSchema,
  kind: VaultEventKind,
  /** `projects/<name>` inside the vault. */
  folder: VaultFolderSchema,
});
export type ShiftVault = z.infer<typeof ShiftVaultSchema>;

/**
 * The one vault a chat may read (read-only): the project's vault, or the organization vault. `folder` is absent for a chat
 * with no project (the organization vault as a whole). Knowledge never crosses organizations.
 */
export const ChatVaultSchema = ShiftVaultSchema.extend({ folder: VaultFolderSchema.optional() });
export type ChatVault = z.infer<typeof ChatVaultSchema>;

/**
 * Where the project's code graph is (docs/design/project-graphs.md section 7): the vault and folder the runner reads it
 * from, and the measurement arm. `off` is the holdout (section 11): no "Graph context" section and no `aom graph` verbs.
 */
export const GraphScopeSchema = z.object({
  vaultId: VaultIdSchema,
  /** `projects/<name>` inside the vault; the graph is in `<folder>/graph/`. */
  folder: VaultFolderSchema,
  arm: z.enum(['on', 'off']),
});
export type GraphScope = z.infer<typeof GraphScopeSchema>;

export const ChatContextSchema = z.object({
  /** The organization of the chat (the runner resolves the organization source folder with it). */
  orgId: z.uuid().optional(),
  projectId: z.uuid().optional(),
  cardId: z.uuid().optional(),
  projectKey: z.string().optional(),
  cardRef: z.string().optional(),
  /** The ticket key the card in context was made from (`fields.externalRef`): the Jira attachments the chat may download. */
  cardExternalRef: z.string().optional(),
  /** Where the card's worktree lives on its home workstation (read-only context for the chat). */
  cardWorktreePath: z.string().optional(),
  /** Repositories the chat may read here: the project's own and its reference repositories (absent: none). */
  readRepos: z.array(ReadRepoSchema).optional(),
  /** Reference repositories picked from workstation clones (see `LocalReadRepoSchema`). */
  localReadRepos: z.array(LocalReadRepoSchema).optional(),
  /** M7: set for the BA's intake chat (project list, mapping state, cards created so far). */
  intake: IntakeContextSchema.optional(),
  /** The board's priority scale, for a BA chat that drafts cards (absent from an older server: no scale is shown). */
  priorityScale: PriorityScaleSchema.optional(),
  /** Plugin MCP servers the project's Owner granted (names only; the runner holds the configuration). */
  mcpServers: z.array(z.string()).optional(),
  /** The knowledge vault this chat may read (read-only; absent: none for this workstation). */
  vault: ChatVaultSchema.optional(),
  /**
   * Every knowledge vault this chat may read (read-only): for a project, the set a card shift of the project reads (its
   * own vault and, on an Owner's or Admin's workstation, the organization vault). `vault` stays the first and the one
   * writes go to. Absent (an older server): the runner reads `[vault]`.
   */
  vaults: z.array(ChatVaultSchema).max(4).optional(),
  /** The project's code graph for this conversation (read-only `aom graph` verbs). Absent: none. */
  graph: GraphScopeSchema.optional(),
  /** Set for the owner's chat with the CEO: persona, standing instructions, rules and the policy in words. */
  ceo: z.object({ brief: z.string() }).optional(),
  /** The owner's chat with the CEO: where the organization graph is (`aom ceo route`). Absent: none. */
  orgGraph: OrgGraphScopeSchema.optional(),
  /**
   * The standing orders that bind this conversation's agent: the organization's plus those of the project in
   * context (DevOps: every project of the organization). Additive; an older server sends none.
   */
  standingOrders: z.array(z.object({ title: z.string(), body: z.string() })).optional(),
});
export type ChatContext = z.infer<typeof ChatContextSchema>;

/**
 * `integration.run`: poll GitHub or Jira on the owner's workstation (the credentials never leave it). The answer is the
 * issues that match; the server takes the new ones into intake (docs/ARCHITECTURE.md section 10.4).
 */
export const IntegrationRunPayloadSchema = z.object({
  scheduleId: z.uuid(),
  /** The run waiting for the answer (an `issues_poll` action); absent for a labelled-issue trigger. */
  runId: z.uuid().optional(),
  integration: z.enum(['github', 'jira']),
  /** GitHub: `owner/repo`. Jira: a JQL filter. */
  query: z.string().min(1).max(500),
  /** Only issues with this label (a labelled-issue trigger). */
  label: z.string().max(100).optional(),
  limit: z.number().int().min(1).max(100).default(30),
  /** GitHub only: the project's GitHub App to poll as; absent = the workstation's own `gh` login. */
  trackerApp: TrackerAppSchema.optional(),
});
export type IntegrationRunPayload = z.infer<typeof IntegrationRunPayloadSchema>;

/**
 * `delivery.send`: send the output of an automation by WhatsApp or into a Google Sheet with the credential kept on the
 * owner's workstation. Terminal (never re-sent blindly): the retries come from the schedule's own backoff. The server
 * empties the payload when the answer arrives or the command expires; it holds the message text.
 */
export const DeliverySendPayloadSchema = z.object({
  runId: z.uuid(),
  attempt: z.number().int().positive(),
  test: z.boolean().default(false),
  channel: z.enum(['whatsapp', 'google_sheet']),
  /** The connected integration instance: the phone number ID, or the service account e-mail. */
  instance: z.string().max(200),
  whatsapp: z
    .object({
      to: z.array(z.string().max(30)).min(1).max(5),
      template: z.object({ name: z.string().max(512), language: z.string().max(15) }).optional(),
      text: z.string().max(1200),
    })
    .optional(),
  sheet: z
    .object({
      spreadsheetId: z.string().max(100),
      sheet: z.string().max(100),
      row: z.array(z.string().max(50_000)).length(5),
    })
    .optional(),
});
export type DeliverySendPayload = z.infer<typeof DeliverySendPayloadSchema>;

export const DeliverySendResultSchema = z.object({
  ok: z.boolean(),
  httpStatus: z.number().int().optional(),
  error: z.string().max(500).optional(),
  retryable: z.boolean(),
});
export type DeliverySendResult = z.infer<typeof DeliverySendResultSchema>;

/**
 * `journey.webhook.call`: the workstation calls a firm's URL for a journey step, adding the credential headers and the
 * optional signature from its own sealed store. Terminal (never re-sent blindly): the server retries with backoff. The
 * server empties the payload when the answer arrives or the command expires; it holds the rendered body.
 */
export const JourneyWebhookCallPayloadSchema = z.object({
  callId: z.uuid(),
  attempt: z.number().int().positive(),
  url: z.string().max(2000),
  method: z.enum(['POST', 'PUT', 'PATCH', 'GET', 'DELETE']),
  headers: z.array(z.object({ name: z.string().max(60), value: z.string().max(1000) })).max(20),
  credentialHeaders: z.array(z.object({ name: z.string().max(60), credential: z.string().max(60) })).max(5),
  signWith: z.string().max(60).optional(),
  contentType: z.string().max(100),
  body: z.string().max(20_000),
});
export type JourneyWebhookCallPayload = z.infer<typeof JourneyWebhookCallPayloadSchema>;

export const PolledIssueSchema = z.object({
  key: z.string().min(1).max(300),
  title: z.string().max(500),
  url: z.string().max(2000).optional(),
  body: z.string().max(20000).default(''),
  labels: z.array(z.string()).default([]),
});
export type PolledIssue = z.infer<typeof PolledIssueSchema>;

export const IntegrationRunResultSchema = z.object({
  ok: z.boolean(),
  error: z.string().max(2000).optional(),
  issues: z.array(PolledIssueSchema).default([]),
});
export type IntegrationRunResult = z.infer<typeof IntegrationRunResultSchema>;

/**
 * `repo.open_pr`: open a pull request from a repository's working branch to its main branch (the project settings
 * button). `base` is the main branch the owner named; absent: the repository's default branch.
 */
export const RepoOpenPrPayloadSchema = z.object({
  requestId: z.uuid(),
  projectId: z.uuid(),
  repoId: z.uuid(),
  remoteUrlNormalized: z.string(),
  /** The working branch (the head of the pull request). */
  head: z.string().min(1),
  base: z.string().min(1).optional(),
  title: z.string().max(300),
  body: z.string().max(5000),
  forge: ForgeKindSchema.optional(),
  /** The project's "post as" plan (absent: no app selected, today's credentials). */
  postAs: PostAsPlanSchema.optional(),
});
export type RepoOpenPrPayload = z.infer<typeof RepoOpenPrPayloadSchema>;

export const RepoOpenPrResultSchema = z.object({
  ok: z.boolean(),
  /** The main branch the pull request goes to, as resolved on the workstation. */
  base: z.string().optional(),
  url: z.string().optional(),
  /** `ok` and no pull request: the working branch has nothing the main branch lacks, or it is the main branch. */
  nothingToDo: z.boolean().optional(),
  notice: z.string().optional(),
  error: z.string().optional(),
});
export type RepoOpenPrResult = z.infer<typeof RepoOpenPrResultSchema>;

/**
 * `repo.release_facts`: read-only. The last release tag, the commits and changed files since it, CHANGELOG.md and the
 * component version files at the head of the working branch. Only fetches; never pushes, tags or checks out.
 */
export const RepoReleaseFactsPayloadSchema = z.object({
  requestId: z.uuid(),
  projectId: z.uuid(),
  repoId: z.uuid(),
  remoteUrlNormalized: z.string(),
  head: z.string().min(1),
  base: z.string().min(1).optional(),
  forge: ForgeKindSchema.optional(),
  components: ComponentRulesSchema.default([]),
  /** The project's "post as" plan (absent: no app selected, today's credentials). */
  postAs: PostAsPlanSchema.optional(),
  /** The other repositories of the project, for the submodule pointer check (absent: older server, not checked). */
  projectRepos: z.array(ReleaseProjectRepoSchema).max(200).optional(),
});
export type RepoReleaseFactsPayload = z.infer<typeof RepoReleaseFactsPayloadSchema>;

export const RepoReleaseFactsResultSchema = z.object({
  ok: z.boolean(),
  error: z.string().max(600).optional(),
  base: z.string().optional(),
  headSha: z.string().optional(),
  baseSha: z.string().optional(),
  ahead: z.number().int().nonnegative().optional(),
  lastTag: z.object({ name: z.string(), sha: z.string() }).nullable().optional(),
  existingTags: z.array(z.string()).max(500).default([]),
  commits: z
    .array(z.object({ sha: z.string().max(40), subject: z.string().max(300), breakingFooter: z.boolean() }))
    .max(1000)
    .default([]),
  commitsTruncated: z.boolean().default(false),
  changedTotal: z.number().int().nonnegative().default(0),
  components: z
    .array(
      z.object({
        name: z.string(),
        changedCount: z.number().int().nonnegative(),
        contentAtHead: z.string().max(262_144).nullable(),
        contentAtTag: z.string().max(262_144).nullable(),
      }),
    )
    .default([]),
  changelog: z.string().max(1_048_576).nullable().optional(),
  /** Submodules at headSha (absent: no .gitmodules, or an older runner). */
  submodules: ReleaseSubmodulesSchema.optional(),
});
export type RepoReleaseFactsResult = z.infer<typeof RepoReleaseFactsResultSchema>;

/** Announced by a runner that understands `repo.release_facts`. */
export const RELEASE_FACTS_CAPABILITY = 'release-facts:1';

/**
 * `repo.list_prs`: read-only. The open pull requests of a repository on its git host, listed with the workstation's own
 * login. The answer is a `RepoListPrsResult`.
 */
export const RepoListPrsPayloadSchema = z.object({
  requestId: z.uuid(),
  repoId: z.uuid(),
  remoteUrlNormalized: z.string(),
  forge: ForgeKindSchema.optional(),
  /** The project's "post as" plan (absent: no app selected, today's credentials). */
  postAs: PostAsPlanSchema.optional(),
  /** Also read the heads of these branches (the PR review merge trigger and schedule; `pr-list:2` runners). */
  branches: z.array(z.string().min(1).max(200)).max(10).optional(),
});
export type RepoListPrsPayload = z.infer<typeof RepoListPrsPayloadSchema>;

/** Announced by a runner that understands `repo.list_prs`. */
export const PR_LIST_CAPABILITY = 'pr-list:1';
/** Announced by a runner that also answers the branch heads asked for in `repo.list_prs`. */
export const PR_LIST_CAPABILITY_2 = 'pr-list:2';

/**
 * `repo.commit_status`: sets a commit status (for example the hard size check, context `size-budget`) on a commit of the
 * repository's git host, with the workstation's size check status token. The answer is a `RepoCommitStatusResult`.
 */
export const RepoCommitStatusPayloadSchema = z.object({
  statusId: z.uuid(),
  repoId: z.uuid(),
  remoteUrlNormalized: z.string(),
  forge: ForgeKindSchema.optional(),
  sha: z.string().regex(/^[0-9a-f]{40}$/),
  state: z.enum(['success', 'failure', 'pending']),
  context: z.string().min(1).max(100),
  description: z.string().max(140),
  targetUrl: z.string().url().max(500).optional(),
  /** The project's "post as" plan: with an app the status is posted with its token, never the status token. */
  postAs: PostAsPlanSchema.optional(),
});
export type RepoCommitStatusPayload = z.infer<typeof RepoCommitStatusPayloadSchema>;
export const RepoCommitStatusResultSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true) }),
  z.object({
    ok: z.literal(false),
    code: z.enum([
      'no_clone',
      'no_token',
      'forbidden',
      'not_found',
      'invalid_sha',
      'unsupported',
      'app_identity_failed',
      'error',
    ]),
    error: z.string().max(400),
  }),
]);
export type RepoCommitStatusResult = z.infer<typeof RepoCommitStatusResultSchema>;

/**
 * `repo.list_merged_prs`: read-only. The most recently merged pull requests of a repository (20-PR replay). The answer
 * is a `RepoListMergedPrsResult`.
 */
export const RepoListMergedPrsPayloadSchema = z.object({
  requestId: z.uuid(),
  replayId: z.uuid(),
  repoId: z.uuid(),
  remoteUrlNormalized: z.string(),
  forge: ForgeKindSchema.optional(),
  limit: z.number().int().positive().max(100),
  /** The project's "post as" plan (absent: no app selected, today's credentials). */
  postAs: PostAsPlanSchema.optional(),
});
export type RepoListMergedPrsPayload = z.infer<typeof RepoListMergedPrsPayloadSchema>;

/** Announced by a runner that understands `repo.list_merged_prs` and offline replay runs. */
export const REPLAY_CAPABILITY = 'pr-replay:1';

/**
 * `release.ship`: the release commit on the working branch (CHANGELOG.md moved to the version, component versions
 * bumped), pushed without force. Idempotent: a branch that already has the version section answers `alreadyDone`.
 */
export const RELEASE_SHIP_CAPABILITY = 'release-ship:1';

/** The runner runs the project's confirmed `check` suites (lint, format, typecheck) at `aom handoff` and refuses on failures. */
export const CHECKS_CAPABILITY = 'checks:1';
/**
 * The runner judges the handoff checks by policy 2 (whole repository; error and timeout refuse), runs them for testers and
 * writers and at a builder's handoff the unit tests, and parses the check statuses `deferred` and `regression_only`. A
 * runner without it gets those statuses as `preexisting` in a brief (its schema would refuse the shift otherwise).
 */
export const CHECKS_POLICY_CAPABILITY = 'checks:2';
export const ReleaseShipStepSchema = z.enum(['prepare', 'components', 'changelog', 'commit', 'push']);
export type ReleaseShipStep = z.infer<typeof ReleaseShipStepSchema>;
export const ReleaseShipPayloadSchema = z.object({
  /** The proposal id: one ship per approved proposal. */
  shipId: z.uuid(),
  projectId: z.uuid(),
  repoId: z.uuid(),
  remoteUrlNormalized: z.string().min(1).max(500),
  projectName: z.string().max(200),
  workingBranch: z.string().min(1).max(200),
  /** The release version without the leading "v". */
  version: z
    .string()
    .min(1)
    .max(60)
    .refine((v) => RELEASE_TAG_RE.test(`v${v}`), 'not a release version'),
  tag: z.string().min(1).max(100),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  lastTag: z.string().max(100).nullable(),
  components: z
    .array(ComponentRuleSchema.extend({ level: BumpLevelSchema, approvedTo: z.string().nullable() }))
    .max(20)
    .default([]),
  /** Only used when the repository has no CHANGELOG.md. */
  notes: z.string().max(50_000).optional(),
  commitAs: CommitAsSchema.nullable().optional(),
  /** The project's post-as plan per repository; absent when the project has no app selected. */
  postAs: PostAsPlanSchema.optional(),
  /** Absent: the runner detects whether the repository asks for a DCO sign-off. */
  signOff: z.boolean().optional(),
  forge: ForgeKindSchema.optional(),
});
export type ReleaseShipPayload = z.infer<typeof ReleaseShipPayloadSchema>;

export const ReleaseShipResultSchema = z.object({
  ok: z.boolean(),
  step: ReleaseShipStepSchema.optional(),
  commit: z.string().optional(),
  alreadyDone: z.boolean().optional(),
  resumed: z.boolean().optional(),
  signedOff: z.boolean().optional(),
  signOffReason: z.string().max(300).optional(),
  components: z
    .array(ComponentBumpSchema.pick({ name: true, state: true, from: true, to: true, changedCount: true }))
    .default([]),
  /** The version's changelog section, for the release notes of the next step. */
  section: z.string().max(50_000).optional(),
  notices: z.array(z.string().max(500)).default([]),
  error: z.string().max(4000).optional(),
});
export type ReleaseShipResult = z.infer<typeof ReleaseShipResultSchema>;

/**
 * `release.ref_cleanup`: deletes the kept ref refs/guildwise/release/<version> that a stopped release left behind, when
 * the owner dismisses it. The payload names the version only: the runner builds and checks the ref itself.
 */
export const RELEASE_REF_CLEANUP_CAPABILITY = 'release-ref-cleanup:1';
/** Where a release commit that is made but not yet pushed is kept, so a Retry pushes the same commit. */
export const KEPT_RELEASE_REF_PREFIX = 'refs/guildwise/release/';
export const keptReleaseRef = (version: string): string => `${KEPT_RELEASE_REF_PREFIX}${version}`;
export const ReleaseRefCleanupPayloadSchema = z.object({
  shipId: z.uuid(),
  repoId: z.uuid(),
  remoteUrlNormalized: z.string().min(1).max(500),
  version: ReleaseShipPayloadSchema.shape.version,
});
export type ReleaseRefCleanupPayload = z.infer<typeof ReleaseRefCleanupPayloadSchema>;
export const ReleaseRefCleanupResultSchema = z.object({
  ok: z.boolean(),
  deleted: z.boolean().default(false),
  error: z.string().max(500).optional(),
});
export type ReleaseRefCleanupResult = z.infer<typeof ReleaseRefCleanupResultSchema>;

/**
 * `release.publish`: after the release commit, bring it to the main branch (found when the release PR was merged, or
 * merged by Guildwise), tag the merge commit `vX.Y.Z` (annotated, never moved) and create the forge release. The runner
 * works every step out again from git and the forge, so a repeat or a Retry never duplicates anything.
 */
export const RELEASE_PUBLISH_CAPABILITY = 'release-publish:1';
export const ReleasePublishStepSchema = z.enum(['land', 'tag', 'publish']);
export const ReleasePublishPayloadSchema = z.object({
  shipId: z.uuid(),
  projectId: z.uuid(),
  repoId: z.uuid(),
  remoteUrlNormalized: z.string().min(1).max(500),
  forge: ForgeKindSchema.optional(),
  version: z
    .string()
    .min(1)
    .max(60)
    .refine((v) => RELEASE_TAG_RE.test(`v${v}`), 'not a release version'),
  tag: z.string().min(1).max(100),
  /** Tag message and release title: "<release name> <version>". */
  title: z.string().min(1).max(200),
  workingBranch: z.string().min(1).max(200),
  /** Absent: the repository's default branch. */
  mainBranch: z.string().min(1).max(200).optional(),
  /** The release commit on the working branch (`release.ship`). */
  releaseCommitSha: z.string().regex(/^[0-9a-f]{40}$/),
  land: z.discriminatedUnion('mode', [
    z.object({ mode: z.literal('pr'), prUrl: z.string().max(500).optional() }),
    z.object({ mode: z.literal('merge'), signoff: z.boolean().optional() }),
  ]),
  notesSource: z.enum(['changelog', 'commits']),
  /** Only for `commits`: the approved notes. */
  notes: z.string().max(50_000).optional(),
  commitAs: CommitAsSchema.nullable().optional(),
  /** The project's post-as plan per repository; absent when the project has no app selected. */
  postAs: PostAsPlanSchema.optional(),
});
export type ReleasePublishPayload = z.infer<typeof ReleasePublishPayloadSchema>;

export const ReleasePublishResultSchema = z.object({
  ok: z.boolean(),
  stage: z.enum(['waiting', 'done', 'failed']),
  failedStep: ReleasePublishStepSchema.optional(),
  /** Git's or the forge's message. */
  error: z.string().max(4000).optional(),
  waiting: z
    .object({
      reason: z.string().max(300),
      prState: z.enum(['open', 'closed', 'merged']).nullable(),
    })
    .optional(),
  land: z
    .object({
      mode: z.enum(['pr', 'merge']),
      mergeSha: z.string(),
      by: z.enum(['forge', 'guildwise', 'found']),
      prUrl: z.string().optional(),
      signedOff: z.boolean().optional(),
    })
    .optional(),
  tag: z
    .object({
      name: z.string(),
      target: z.string(),
      state: z.enum(['created', 'existed']),
      url: z.string().nullable(),
    })
    .optional(),
  release: z
    .object({
      state: z.enum(['created', 'existed', 'none']),
      url: z.string().nullable(),
      latest: z.boolean().optional(),
      message: z.string().max(500).optional(),
    })
    .optional(),
  /** The main branch merged back into the working branch after tagging; absent when the working branch is the main branch. */
  mergeBack: z
    .object({
      branch: z.string(),
      state: z.enum(['fast-forward', 'merged', 'already', 'failed']),
      sha: z.string().optional(),
      signedOff: z.boolean().optional(),
      reason: z.string().max(2000).optional(),
    })
    .optional(),
});
export type ReleasePublishResult = z.infer<typeof ReleasePublishResultSchema>;

/**
 * `repo.bump_submodule`: a card merged into repository X (the submodule); repository D (the deploy repository) holds X as a
 * git submodule. The runner moves D's pin of X to `commit` on D's working branch (a commit and a push, never a force push)
 * and answers D's new head, which the server then deploys. The runner finds the submodule by URL in D's `.gitmodules`
 * (`submoduleRemoteUrlNormalized` against each submodule url, normalized the same way), so the owner sets nothing up.
 * Needs runner 0.1.64.
 */
export const RepoBumpSubmodulePayloadSchema = z.object({
  projectId: z.uuid(),
  /** D, the repository that holds the pin. */
  repoId: z.uuid(),
  remoteUrlNormalized: z.string(),
  /** D's working branch: the branch the pin is committed to and pushed. */
  workingBranch: z.string().min(1),
  /** X, the repository that was merged into (as it appears in D's `.gitmodules`, normalized). */
  sourceRepoId: z.uuid().optional(),
  submoduleRemoteUrlNormalized: z.string().min(1),
  /** X's newest merge commit. */
  commit: z.string().regex(/^[0-9a-f]{7,64}$/),
  commitAs: CommitAsSchema.nullable().optional(),
  /** The project's post-as plan per repository; absent when the project has no app selected. */
  postAs: PostAsPlanSchema.optional(),
  forge: ForgeKindSchema.optional(),
  /** What the server does with the answer (echoed back by the command row, ignored by the runner). */
  envs: z.array(z.string()).optional(),
  trigger: z.string().optional(),
});
export type RepoBumpSubmodulePayload = z.infer<typeof RepoBumpSubmodulePayloadSchema>;

/**
 * Ada runs a repair herself (owner's Card 71): only when the server measured that DevOps is stuck, offline or the problem.
 * The card is built by the server from its card row, never from Ada's params. At most once: never run twice on a retry.
 */
export const RepairRunPayloadSchema = z.object({
  repairRef: z.uuid(),
  orgId: z.uuid(),
  requestId: z.uuid().optional(),
  action: z.string().min(1).max(60),
  params: z.record(z.string(), z.unknown()),
  card: z.object({
    ref: z.string().min(1).max(60),
    projectKey: z.string().min(1).max(40),
    branch: z.string().min(1).max(250),
    worktreePath: z.string().min(1).max(1000),
    remoteUrlNormalized: z.string().min(1).max(1000),
    workingBranch: z.string().max(250).optional(),
  }),
  by: z.object({ kind: z.literal('ceo'), agentId: z.uuid(), name: z.string().max(200) }),
  ground: z.enum(['stuck', 'offline', 'devops_problem']),
  why: z.string().max(500),
});
export type RepairRunPayload = z.infer<typeof RepairRunPayloadSchema>;

export const RepoBumpSubmoduleResultSchema = z.object({
  ok: z.boolean(),
  /** D's head after the bump (the new pin commit, or the current head when nothing had to change). */
  commit: z.string().optional(),
  /** The pin already named `commit`: no commit was made. */
  unchanged: z.boolean().optional(),
  /** D's `.gitmodules` has no submodule for this repository (not an error of the deploy: D is deployed as it is). */
  notSubmodule: z.boolean().optional(),
  /** The working branch refused the push (branch protection): nobody opened a pull request. */
  protectedBranch: z.boolean().optional(),
  /** The submodule path in D. */
  path: z.string().optional(),
  error: z.string().optional(),
});
export type RepoBumpSubmoduleResult = z.infer<typeof RepoBumpSubmoduleResultSchema>;

/**
 * Organisation source folder (docs/RUNNER.md): the folder inside a repo root whose repositories the architect of one
 * organisation may read. `org.folder` sets (`path`) or clears (`path: null`) it; the runner validates exactly like
 * `aom-runner org-folder set` and answers `{ ok, error? }`. The state is reported in `org.folders`.
 */
export const OrgFolderCommandSchema = z.object({
  orgId: z.uuid(),
  path: z.string().trim().min(1).max(1000).nullable(),
});
export type OrgFolderCommand = z.infer<typeof OrgFolderCommandSchema>;
export const OrgFolderResultSchema = z.object({ ok: z.boolean(), error: z.string().max(600).optional() });
export type OrgFolderResult = z.infer<typeof OrgFolderResultSchema>;
/** One organisation's folder on one workstation, as the runner sees it now. */
export const OrgFolderStateSchema = z.object({
  orgId: z.uuid(),
  folder: z.string().max(1000),
  valid: z.boolean(),
  /** Why the folder cannot be opened (when `valid` is false). */
  reason: z.string().max(600).nullable(),
  /** Repositories the architect can read in it (0 when invalid). */
  repoCount: z.number().int().nonnegative(),
});
export type OrgFolderState = z.infer<typeof OrgFolderStateSchema>;
/** Upper bound of the folders the runner offers in the picker. */
export const MAX_ORG_FOLDER_CANDIDATES = 200;

/**
 * `housekeeping.run`: the runner's routine housekeeping (working branch sync, removal of finished cards' branches and
 * worktrees) without a DevOps agent shift. Only sent to a runner that announced `HOUSEKEEPING_CAPABILITY`.
 */
export const HousekeepingRunPayloadSchema = z.object({
  runId: z.uuid(),
  trigger: z.enum(['schedule', 'card_finalized', 'manual']),
  cardId: z.uuid().optional(),
  spec: HygieneSpecSchema,
  /** The workstation's app identity for the pushes and deletes on origin; null: origin of app repositories is left alone. */
  postAs: PostAsPlanSchema.nullable().default(null),
});
export type HousekeepingRunPayload = z.infer<typeof HousekeepingRunPayloadSchema>;

/**
 * `repo.sync` ("Sync now"): fetch the repository's working branch and fast-forward it when that is safe (nothing is
 * forced and uncommitted work is never touched). The answer is a `RepoSyncStatus`; the runner also sends the same
 * facts as `repo.sync_status` after its periodic checks.
 */
export const RepoSyncPayloadSchema = z.object({
  repoId: z.uuid(),
  remoteUrlNormalized: z.string().min(1).max(500),
  workingBranch: z.string().min(1).max(200),
  /** The project's "post as" plan (absent: no app selected, today's credentials). */
  postAs: PostAsPlanSchema.optional(),
});
export type RepoSyncPayload = z.infer<typeof RepoSyncPayloadSchema>;

/** `repo.access` as sent to a runner: the access change plus the project's "post as" plan, when the project has one. */
export const RepoAccessCommandPayloadSchema = RepoAccessPayloadSchema.extend({
  postAs: PostAsPlanSchema.optional(),
});
export type RepoAccessCommandPayload = z.infer<typeof RepoAccessCommandPayloadSchema>;
export const RepoSyncStateSchema = z.enum([
  'synced',
  'updated',
  'behind',
  'ahead',
  'diverged',
  'dirty',
  'busy',
  'no_remote',
  'missing_branch',
  'error',
]);
export type RepoSyncState = z.infer<typeof RepoSyncStateSchema>;
/** Why a working-branch sync left the branch unchanged. A fixed set, so the web can map each code. */
export const RepoSyncReasonSchema = z.enum([
  'unsafe-branch', // the branch name is not a safe git ref
  'no-clone', // no git clone at the path, or none on this workstation
  'no-remote', // the clone has no origin
  'origin-missing-branch', // origin has no such branch
  'fetch-failed', // the fetch failed and nothing more specific applies
  'no-local-branch', // no local branch of that name
  'up-to-date', // quiet: already the same as origin
  'local-ahead', // quiet: only local commits
  'diverged',
  'read-only', // measured only
  'shift-running', // a card shift works in this clone
  'local-changes', // a fast-forward would overwrite uncommitted changes
  'fast-forward-failed',
  'checked-out-elsewhere', // the branch is checked out in another worktree
  'ref-update-failed',
  'sync-failed', // an unexpected error
]);
export type RepoSyncReason = z.infer<typeof RepoSyncReasonSchema>;
/** Reasons the state already says by itself: not logged and not shown as a separate message. */
export const QUIET_REPO_SYNC_REASONS: readonly RepoSyncReason[] = ['up-to-date', 'local-ahead'];
export const isQuietRepoSyncReason = (r: RepoSyncReason | null | undefined): boolean =>
  !!r && QUIET_REPO_SYNC_REASONS.includes(r);
/** Max length of `reasonMessage` and `detail` (a longer one would make the whole status invalid). */
export const REPO_SYNC_REASON_MESSAGE_MAX = 400;
/** Fallback text for a reason that arrives without a message. */
export const REPO_SYNC_REASON_TEXT: Record<RepoSyncReason, string> = {
  'unsafe-branch': 'the working branch name is not a safe git branch name',
  'no-clone': 'there is no git clone of this repository on the workstation',
  'no-remote': 'the clone has no origin remote, so there is nothing to sync from',
  'origin-missing-branch': 'origin has no such branch',
  'fetch-failed': 'could not fetch the branch from origin',
  'no-local-branch': 'there is no local branch of that name',
  'up-to-date': 'already up to date with origin',
  'local-ahead': 'has commits origin does not have; a sync never pushes',
  diverged: 'local and origin have diverged; the branch is never forced',
  'read-only': 'measured only; nothing was changed',
  'shift-running': 'a card shift is running in this repository; it catches up after it ends',
  'local-changes': 'uncommitted changes would be overwritten',
  'fast-forward-failed': 'the fast-forward failed',
  'checked-out-elsewhere': 'checked out in another worktree, so it was left alone',
  'ref-update-failed': 'the branch could not be updated',
  'sync-failed': 'the sync failed',
};
export const RepoSyncStatusSchema = z.object({
  /** The project repository (the server knows the workstation from the connection). */
  repoId: z.uuid(),
  workingBranch: z.string().max(200),
  state: RepoSyncStateSchema,
  ahead: z.number().int().nonnegative(),
  behind: z.number().int().nonnegative(),
  dirty: z.boolean(),
  onBranch: z.boolean(),
  checkedOutBranch: z.string().max(200).nullable(),
  detail: z.string().max(400).optional(),
  /** Why the branch was left unchanged (absent: it was updated, or an older runner). An unknown code is dropped. */
  reason: RepoSyncReasonSchema.optional().catch(undefined),
  /** Short human-readable reason, with the home folder shown as `~`. */
  reasonMessage: z.string().max(REPO_SYNC_REASON_MESSAGE_MAX).optional().catch(undefined),
  checkedAt: z.iso.datetime(),
});
export type RepoSyncStatus = z.infer<typeof RepoSyncStatusSchema>;

/**
 * What the workstation's owner chose for the shifts it runs at once (backlog #76): a number, `unlimited`, or null (none
 * chosen: the runner's own `maxConcurrentShifts` applies).
 */
export const ShiftLimitSettingSchema = z.union([
  z.number().int().min(1).max(10_000),
  z.literal('unlimited'),
  z.null(),
]);
export type ShiftLimitSetting = z.infer<typeof ShiftLimitSettingSchema>;
/** What the wire carries for "no limit": a count nobody reaches. UIs show a value at or above it as unlimited. */
export const UNLIMITED_SHIFTS = 100_000;
/** Announced in `hello.capabilities` by a runner that keeps a shift going after `shift.report.result{continueShift}`. */
export const QUESTION_CONTINUE_CAPABILITY = 'question-continue:1';
/** Announced by a runner that knows the consultation routing flags, the group stances and `aom consult reply` (GWP-615). */
export const CONSULT_CHAIN_CAPABILITY = 'consult-chain:1';
/** Announced in `hello.capabilities` by a runner that applies `limits.shiftLimit` and the `shifts.limit` command. */
export const SHIFT_LIMIT_CAPABILITY = 'shift-limit:1';
/** Announced by a runner that names the capacity limit with every refusal caused by one (`shift.rejected.atLimit`). */
export const REJECT_LIMIT_CAPABILITY = 'reject-limit:1';
/** The capacity limits a runner names in `shift.rejected.atLimit`: the shift limit (also the CEO and consultation slots) and the disk-space hold. */
export const SHIFT_REJECT_LIMITS = ['shifts', 'disk'] as const;
export type ShiftRejectLimit = (typeof SHIFT_REJECT_LIMITS)[number];
/** Announced by a runner that executes `approval.deny` (refuse a held item relayed from the web). */
export const HELD_DENY_CAPABILITY = 'approvals.deny';
/**
 * Announced by a runner that reports the shift limit it enforces (`heartbeat.load.maxShifts` and `limitSource`),
 * ignores the retired `pairings.json` `maxConcurrentShifts` and sends `capacity` with a `busy` rejection.
 */
export const SHIFT_LIMIT_REPORT_CAPABILITY = 'shift-limit:2';
/**
 * Where the shift limit in force comes from: the owner's workstation setting, the platform cap (over the setting or
 * Unlimited), the runner's `config.json` (owner chose "Runner's own value"), the runner's local fallback (before the
 * server has answered since the runner started) or the budget the pairings on one machine share.
 */
export const SHIFT_LIMIT_SOURCES = [
  'workstation_setting',
  'platform_cap',
  'runner_config',
  'local_fallback',
  'pairing_budget',
] as const;
export const ShiftLimitSourceSchema = z.enum(SHIFT_LIMIT_SOURCES);
export type ShiftLimitSource = z.infer<typeof ShiftLimitSourceSchema>;
/** On the wire a source travels as a string, so a source a reader does not know never breaks the message. */
export const WireShiftLimitSourceSchema = z.string().max(40);
/** Narrows a wire source to a known one (undefined when absent or unknown). */
export function shiftLimitSourceOf(value: unknown): ShiftLimitSource | undefined {
  const p = ShiftLimitSourceSchema.safeParse(value);
  return p.success ? p.data : undefined;
}
/** Plain words for a source, for messages and the Computers page. */
export const SHIFT_LIMIT_SOURCE_LABEL: Record<ShiftLimitSource, string> = {
  workstation_setting: 'computer setting',
  platform_cap: 'platform cap',
  runner_config: 'Guildwise app setting',
  local_fallback: 'Guildwise app fallback',
  pairing_budget: 'shared with other pairings',
};
/**
 * Shift kinds that take no slot of the workstation's shift limit: chat turns (owner chat, CEO owner/order turns and
 * @mention work), the CEO shift (it has its own slot, one at a time) and consult shifts (a small reserved capacity of
 * their own, `slotsPerWorkstation`, capped by CONSULT_SLOTS_HARD_MAX). The runner, the dispatcher and the Workstations
 * page all count with this one rule.
 */
export const SHIFT_KINDS_OUTSIDE_LIMIT = ['chat', 'ceo', 'consult'] as const;
export function takesShiftSlot(kind: string): boolean {
  return !(SHIFT_KINDS_OUTSIDE_LIMIT as readonly string[]).includes(kind);
}
/** Who holds a slot, in a `busy` rejection and on the Workstations page: identifiers only. */
export const ShiftSlotHolderSchema = z.object({
  shiftId: z.uuid(),
  kind: z.string().max(20),
  cardRef: z.string().max(40).optional(),
  agentName: z.string().max(80).optional(),
});
export type ShiftSlotHolder = z.infer<typeof ShiftSlotHolderSchema>;
/** With a `busy` rejection: the limit that applied, its source and the shifts holding the slots. */
export const ShiftCapacitySchema = z.object({
  limit: z.number().int().nonnegative(),
  source: WireShiftLimitSourceSchema,
  running: z.number().int().nonnegative(),
  holders: z.array(ShiftSlotHolderSchema).max(50),
});
export type ShiftCapacity = z.infer<typeof ShiftCapacitySchema>;
/**
 * Announced by a runner that can run the architect's design shift without a card branch (`worktree.mode: 'readonly'`:
 * a detached, read-only checkout of the working branch). The server offers an unlanded-dependency design only to these.
 */
export const READONLY_DESIGN_CAPABILITY = 'design-ro:1';
/** A runner that builds a card on another card's branch (build ahead on 'needs the code'). */
export const STACK_CAPABILITY = 'stack:1';

/**
 * `card.restack` (build ahead): the runner updates the branch of a card built on another card's branch. `from` is the
 * base commit the card branch was built on; only the commits after it (the card's own) are replayed. `onto` is the base
 * card's new head (still stacked; the runner trusts it only when it recorded that card's branch at or after it) or the
 * working branch (the base card landed; origin's tip is used). The base card's branch is never written.
 */
export const CardRestackPayloadSchema = z.object({
  cardId: z.uuid(),
  ref: z.string(),
  projectKey: z.string(),
  projectId: z.uuid().optional(),
  repoId: z.uuid(),
  remoteUrlNormalized: z.string(),
  branchName: z.string(),
  workingBranch: z.string(),
  from: z.string().min(7).max(64),
  onto: z.discriminatedUnion('kind', [
    z.object({
      kind: z.literal('card'),
      ref: z.string(),
      branch: z.string(),
      sha: z.string().min(7).max(64),
    }),
    z.object({ kind: z.literal('working') }),
  ]),
  commitAs: CommitAsSchema.nullable().optional(),
  postAs: PostAsPlanSchema.optional(),
  signOff: z.boolean().optional(),
});
export type CardRestackPayload = z.infer<typeof CardRestackPayloadSchema>;

/** `command.result.result` of `card.restack`. */
export const CardRestackResultSchema = z.union([
  z.object({
    ok: z.literal(true),
    outcome: z.enum(['up_to_date', 'rebased', 'merged']),
    headFrom: z.string(),
    headTo: z.string(),
    /** The commit the card branch now sits on: the base card's head, or origin's working tip. */
    onto: z.string(),
    treeSame: z.boolean(),
  }),
  z.object({ ok: z.literal(false), conflict: z.literal(true), conflictedFiles: z.array(z.string()) }),
  z.object({ ok: z.literal(false), busy: z.literal(true) }),
  z.object({
    ok: z.literal(false),
    error: z.string(),
    rebaseError: RebaseErrorInfoSchema.optional(),
  }),
]);
export type CardRestackResult = z.infer<typeof CardRestackResultSchema>;

/**
 * `card.rebuild` (a cancelled dependency): the runner rebuilds the branch of a card built on the cancelled card's branch on
 * origin's working branch without that card's commit `withoutSha` (only the card's own commits after it are replayed). On
 * a conflict the branch starts again from the working branch and the old head is kept under a local backup ref; the card's
 * own commits are listed as `kept`. The branch never keeps `withoutSha`: the runner verifies it.
 */
export const CardRebuildPayloadSchema = CardRestackPayloadSchema.omit({ onto: true }).extend({
  decisionId: z.uuid(),
  withoutSha: z.string().regex(/^[0-9a-f]{7,64}$/),
});
export type CardRebuildPayload = z.infer<typeof CardRebuildPayloadSchema>;

/** `command.result.result` of `card.rebuild`. */
export const CardRebuildResultSchema = z.union([
  z.object({
    ok: z.literal(true),
    outcome: z.enum(['rebased', 'reset']),
    headFrom: z.string(),
    headTo: z.string(),
    /** The card's own commits (subjects) to redo after a reset. */
    kept: z.array(z.string()),
  }),
  z.object({ ok: z.literal(false), busy: z.literal(true) }),
  z.object({ ok: z.literal(false), error: z.string() }),
]);
export type CardRebuildResult = z.infer<typeof CardRebuildResultSchema>;

export const RunnerCommandNameSchema = z.enum([
  'agent.wipe',
  'worktree.remove',
  'repos.rescan',
  'vault.configure',
  'vault.write',
  'vault.write_file',
  'vault.move',
  'vault.read_file',
  'vault.remove',
  'vault.merge',
  'finalize.execute',
  'outbound.post',
  'repo.create',
  'repo.create_local',
  'repo.move_to_host',
  'branch.check_merged',
  'worktrees.sweep',
  'housekeeping.run',
  'integration.run',
  'delivery.send',
  'journey.webhook.call',
  'repo.clone',
  'bootstrap.step',
  'env.ensure',
  'repo.initial_commit',
  'rights.verify',
  'env.secret.set',
  'env.secret.clear',
  'git.status',
  'forge.repos',
  'repo.inspect',
  'git.ssh',
  'github.access',
  'repo.access',
  'repo.open_pr',
  'repo.release_facts',
  'repo.list_prs',
  'repo.commit_status',
  'repo.list_merged_prs',
  'pr_review.run',
  /** Build ahead: update a card built on another card's branch onto that card's new head, or onto the working branch. */
  'card.restack',
  /** A cancelled dependency: rebuild a card's branch on the working branch without the cancelled card's commit. */
  'card.rebuild',
  /** Draft a project plan with Ada's model; payloads in projects/plan-run.ts (kept apart: no import cycle). */
  'project.plan',
  'project.plan.cancel',
  /** Draft an app (a form and a journey) with Ada's model; payloads in app-draft/run.ts. */
  'app.draft',
  'app.draft.cancel',
  'pr_review.cancel',
  'devops.cancel',
  /** A DevOps request reached a terminal status: stop and remove the containers it started. */
  'devops.closed',
  'pr_review.post',
  'pr_review.notice',
  'release.ship',
  'release.ref_cleanup',
  'release.docs_prep',
  'release.publish',
  'repo.bump_submodule',
  /** Ada runs a named repair of a card branch or worktree (owner's Card 71). */
  'repair.run',
  'org.folder',
  'toolchain.remove',
  'tool.install',
  'tool.decline',
  'tool.retry',
  'repo.sync',
  'run.start',
  'run.stop',
  'run.extend',
  'run.restart',
  'integration.connect',
  'integration.begin',
  'integration.input',
  'integration.cancel',
  'integration.test',
  'integration.remove',
  'integration.install',
  'storage.connect',
  'storage.auth.begin',
  'storage.auth.cancel',
  'storage.test',
  'storage.remove',
  'storage.sync',
  'storage.discard',
  'app.connect',
  'app.test',
  'app.adopt',
  'app.remove',
  'app.sync',
  'app.access_check',
  'shifts.limit',
  /** The owner changed the disk limits (`disk-guard:1`): apply them at once. */
  'disk.limits',
  /** The hello values of the organisations changed (`org-facts:1`): refresh the stored names and level. Informative only. */
  'org.facts',
  'runner.pin',
  'runner.update.check',
  /** Run the preflight checks now and send a `preflight.report` ("Check again" on Settings). */
  'preflight.check',
  'runner.diagnostics',
  'graph.index',
  'graph.update',
  'graph.org',
  'recipe.inspect',
  'deploy.scripts',
  'recipe.files',
  'deploy.exec',
  'deploy.secret.set',
  'deploy.probe',
  'recipe.write',
  'ci.inspect',
  'ci.write',
  'ci.run',
  'postmerge.run',
  'testrun.request',
  'testrun.cancel',
  'mergecheck.run',
  'mergecheck.cancel',
  'mergecheck.land',
  'suite.run',
  'suite.cancel',
  'deploy.hostkey',
  'deploy.key',
  'deploy.connect',
  'deploy.revoke',
  'deploy.prepare',
  'deploy.move',
  'claude.account.ensure',
  'provider.account.promote',
  'provider.key.set',
  'provider.key.clear',
  'provider.key.reseal',
  'provider.endpoints.set',
  'packs.sync',
  'pack.check',
  'pack.credential.set',
  'pack.credential.clear',
  'pack.author.save',
  'pack.read',
  'pack.persona.read',
  'pack.bundle.request',
  'pack.bundle.put',
  // 1.10.0 hardening (R22, R30): passkey offers and relayed assertions, release signing on the key holder's workstation
  'passkey.offer',
  'passkey.withdraw',
  'approval.passkey',
  // A24: refuse a held item from the web (never approves)
  'approval.deny',
  // A6: a proposed change of the safety settings; the runner holds it for the approval passkey of that computer
  'safety.request',
  'release.sign',
  // W14 (R30): package the runner for a deploy target with its public key before it is signed
  'release.prepare',
]);
export type RunnerCommandName = z.infer<typeof RunnerCommandNameSchema>;

/** Typed payloads for the commands; `command.payload` is the loose record on the wire. */
export const CommandPayloadSchemas = {
  /** The full list of capability packs this workstation should hold (git, pinned commit, trust, scripts); see section 38.4. */
  'packs.sync': PacksSyncPayloadSchema,
  'pack.check': PackCheckPayloadSchema,
  /** R3a: a private pack's deploy key or token (sealed), an authored pack's files (sealed), reads for the editor and for hiring, the relay of an authored org pack. */
  'pack.credential.set': PackCredentialSetPayloadSchema,
  'pack.credential.clear': PackCredentialClearPayloadSchema,
  'pack.author.save': PackAuthorSavePayloadSchema,
  'pack.read': PackReadPayloadSchema,
  'pack.persona.read': PackPersonaReadPayloadSchema,
  'pack.bundle.request': PackBundleRequestPayloadSchema,
  'pack.bundle.put': PackBundlePutPayloadSchema,
  'provider.key.set': ProviderKeySetPayloadSchema,
  'provider.key.clear': ProviderKeyClearPayloadSchema,
  'provider.key.reseal': ProviderKeyResealPayloadSchema,
  'provider.endpoints.set': PrivateEndpointsSetSchema,
  'claude.account.ensure': ClaudeAccountEnsurePayloadSchema,
  'provider.account.promote': ProviderAccountPromotePayloadSchema,
  'vault.configure': VaultConfigureCommandSchema,
  'vault.write': VaultWriteCommandSchema,
  'vault.write_file': VaultWriteFileCommandSchema,
  'vault.move': VaultMoveCommandSchema,
  'vault.read_file': VaultReadFileCommandSchema,
  'vault.remove': VaultRemoveCommandSchema,
  'vault.merge': VaultMergeCommandSchema,
  'agent.wipe': z.object({ agentId: z.uuid() }),
  'worktree.remove': z.object({
    repoId: z.uuid().optional(),
    path: z.string(),
    branchName: z.string().optional(),
    deleteBranch: z.boolean().default(false),
  }),
  'repos.rescan': z.object({}),
  'finalize.execute': FinalizeExecutePayloadSchema,
  'outbound.post': OutboundPostPayloadSchema,
  'repo.create': RepoCreatePayloadSchema,
  'repo.create_local': RepoCreateLocalPayloadSchema,
  'repo.move_to_host': RepoMoveToHostPayloadSchema,
  'branch.check_merged': BranchCheckMergedPayloadSchema,
  'worktrees.sweep': WorktreesSweepPayloadSchema,
  'housekeeping.run': HousekeepingRunPayloadSchema,
  'integration.run': IntegrationRunPayloadSchema,
  'delivery.send': DeliverySendPayloadSchema,
  'journey.webhook.call': JourneyWebhookCallPayloadSchema,
  'repo.clone': RepoClonePayloadSchema,
  'bootstrap.step': BootstrapStepPayloadSchema,
  'env.ensure': EnvEnsurePayloadSchema,
  'repo.initial_commit': RepoInitialCommitPayloadSchema,
  'rights.verify': RightsVerifyPayloadSchema,
  'env.secret.set': EnvSecretSetPayloadSchema,
  'env.secret.clear': EnvSecretClearPayloadSchema,
  'git.status': z.object({}),
  'forge.repos': ForgeReposPayloadSchema,
  'repo.inspect': RepoInspectPayloadSchema,
  'git.ssh': GitSshPayloadSchema,
  'github.access': GitHubAccessPayloadSchema,
  'repo.access': RepoAccessCommandPayloadSchema,
  'repo.open_pr': RepoOpenPrPayloadSchema,
  'repo.release_facts': RepoReleaseFactsPayloadSchema,
  'repo.list_prs': RepoListPrsPayloadSchema,
  'repo.commit_status': RepoCommitStatusPayloadSchema,
  'repo.list_merged_prs': RepoListMergedPrsPayloadSchema,
  'pr_review.run': PrReviewRunPayloadSchema,
  'card.restack': CardRestackPayloadSchema,
  'card.rebuild': CardRebuildPayloadSchema,
  'pr_review.cancel': PrReviewCancelPayloadSchema,
  'devops.closed': z.object({
    requestId: z.uuid(),
    attempt: z.number().int().min(1),
    status: z.enum(['done', 'failed', 'cancelled']),
  }),
  /** A DevOps request was cancelled (web app or terminal deny): drop its hold, stop its shift, refuse later starts of that attempt. */
  'devops.cancel': z.object({
    requestId: z.uuid(),
    attempt: z.number().int().min(1),
    by: z.string().max(200),
    shiftId: z.uuid().optional(),
    /** Closed as no longer needed (by the DevOps shift itself) rather than cancelled by a person. */
    reason: z.enum(['no_longer_needed']).optional(),
    /** The shift that closed the request itself: it ends on its own, do not stop it. */
    keepShiftId: z.uuid().optional(),
  }),
  'pr_review.post': PrReviewPostPayloadSchema,
  'pr_review.notice': PrReviewNoticePayloadSchema,
  'release.ship': ReleaseShipPayloadSchema,
  'release.ref_cleanup': ReleaseRefCleanupPayloadSchema,
  'release.docs_prep': ReleaseDocsPrepPayloadSchema,
  'release.publish': ReleasePublishPayloadSchema,
  'repo.bump_submodule': RepoBumpSubmodulePayloadSchema,
  'repair.run': RepairRunPayloadSchema,
  'org.folder': OrgFolderCommandSchema,
  'toolchain.remove': z.object({ name: z.string().min(1).max(80) }),
  'tool.install': z.object({ requestId: z.uuid() }),
  'tool.decline': z.object({ requestId: z.uuid() }),
  'tool.retry': z.object({ toolId: z.string().min(1).max(80), projectId: z.uuid() }),
  'repo.sync': RepoSyncPayloadSchema,
  'run.start': RunStartPayloadSchema,
  'run.stop': RunStopPayloadSchema,
  'run.extend': RunExtendPayloadSchema,
  'run.restart': RunRestartPayloadSchema,
  'integration.connect': IntegrationConnectPayloadSchema,
  'integration.begin': IntegrationBeginPayloadSchema,
  'integration.input': IntegrationInputPayloadSchema,
  'integration.cancel': IntegrationCancelPayloadSchema,
  'integration.test': IntegrationRequestPayloadSchema,
  'integration.remove': IntegrationRequestPayloadSchema,
  'integration.install': IntegrationInstallPayloadSchema,
  'storage.connect': StorageConnectPayloadSchema,
  'storage.auth.begin': StorageAuthBeginPayloadSchema,
  'storage.auth.cancel': StorageAuthCancelPayloadSchema,
  'storage.test': StorageTestPayloadSchema,
  'storage.remove': StorageRemovePayloadSchema,
  'storage.sync': StorageSyncPayloadSchema,
  'storage.discard': StorageDiscardPayloadSchema,
  'app.connect': AppConnectPayloadSchema,
  'app.test': AppTestPayloadSchema,
  'app.adopt': AppAdoptPayloadSchema,
  'app.remove': AppRemovePayloadSchema,
  'app.sync': AppSyncPayloadSchema,
  'app.access_check': AppAccessCheckPayloadSchema,
  /** The owner changed the shift limit: apply `maxConcurrentShifts` live and remember it (see `WelcomeSchema`). */
  'shifts.limit': z.object({
    shiftLimit: ShiftLimitSettingSchema,
    maxConcurrentShifts: z.number().int().positive(),
    /** Additive: where `maxConcurrentShifts` comes from (`ShiftLimitSource`, a string on the wire). */
    source: WireShiftLimitSourceSchema.optional(),
  }),
  /** The owner's disk limits in bytes (null: not chosen); see `DiskLimitsWireSchema`. */
  'disk.limits': DiskLimitsWireSchema,
  /** The names and level of the organisations this computer serves; see `OrgFactsWireSchema`. */
  'org.facts': OrgFactsWireSchema,
  /**
   * Safe mode (platform team): run exactly this runner version (an older one too: a rollback), or null to follow the
   * latest release again. The same value rides on `welcome.runnerPin`; a runner without the `runner-pin:1` capability
   * ignores both.
   */
  'runner.pin': z.object({ version: z.string().max(40).nullable() }),
  /** "Check for updates" on the Workstations page: run the updater's check now instead of at the next timer. */
  'runner.update.check': z.object({}),
  /** `requestId` only goes to a runner that announced `PREFLIGHT_REQUEST_CAPABILITY` (older runners parse this strictly). */
  'preflight.check': z.object({ requestId: z.uuid().optional() }).strict(),
  /** The CEO's full-power owner turn reads this runner's logs and status (read-only, masked; runner 0.1.65+). */
  'runner.diagnostics': RunnerDiagnosticsRequestSchema,
  /** Project graphs: index a repository into the project vault / bring the graph up to a merge commit (docs/design/project-graphs.md). */
  'graph.index': GraphIndexPayloadSchema,
  'graph.update': GraphIndexPayloadSchema,
  /** Build the organization graph into `org/graph/` of the organization vault (docs/design/project-graphs.md section 8). */
  'graph.org': GraphOrgPayloadSchema,
  /** Delivery recipes (docs/design/ceo-front-door.md section 9): inspect `delivery/` of a project vault, run an approved deploy, keep a sealed secret. */
  'recipe.inspect': RecipeInspectPayloadSchema,
  /** The project's own deploy script: list the vault's script files, or read one (read-only). */
  'deploy.scripts': DeployScriptsPayloadSchema,
  /** The text of `delivery/` for review on the Environments page (read-only). */
  'recipe.files': RecipeFilesPayloadSchema,
  'deploy.exec': DeployExecPayloadSchema,
  'deploy.secret.set': DeploySecretSetPayloadSchema,
  /** Guided deploy setup (docs/design/deploy-run-ux-design.md): a read-only probe of Docker / a server, and writing the generated `delivery/` files. */
  'deploy.probe': DeployProbePayloadSchema,
  'recipe.write': RecipeWritePayloadSchema,
  /** CI checks per repository (`delivery/ci/<slug>.yml`): read them, write one file. */
  'ci.inspect': CiInspectPayloadSchema,
  'ci.write': CiWritePayloadSchema,
  'ci.run': CiRunPayloadSchema,
  /** The full unit suites of one repository after a merge (`post-merge-units:1`). */
  'postmerge.run': PostMergeRunPayloadSchema,
  /** Named test files of a card, asked for by an agent in a shift, through the merge-check service (`agent-test-run:1`). */
  'testrun.request': AgentTestRunPayloadSchema,
  'testrun.cancel': z.object({ runId: z.uuid() }),
  /** The merge-check queue (`merge-check:1`, `merge-check-land:1`): run a job in the service, cancel it, land the tested chain. */
  'mergecheck.run': MergeCheckRunPayloadSchema,
  'mergecheck.cancel': MergeCheckCancelPayloadSchema,
  'mergecheck.land': MergeCheckLandPayloadSchema,
  /** The whole end-to-end suite of a regression, in batches, in a test copy (`suite-job:1`). */
  'suite.run': SuiteJobPayloadSchema,
  'suite.cancel': z.object({ jobId: z.uuid() }),
  /** Guided connect, dedicated deploy keys and server preparation (docs/design/deploy-run-ux-design.md v2). */
  'deploy.hostkey': HostKeyScanPayloadSchema,
  'deploy.key': DeployKeyPayloadSchema,
  'deploy.connect': DeployConnectPayloadSchema,
  'deploy.revoke': DeployRevokePayloadSchema,
  'deploy.prepare': DeployPreparePayloadSchema,
  /** Moving to a new server (design v3): one step of the move per command. */
  'deploy.move': DeployMovePayloadSchema,
  /** Passkey approvals (R22): an offer the runner trusts only after `guildwise-runner passkey trust`; its withdrawal; a relayed assertion. */
  'passkey.offer': PasskeyOfferPayloadSchema,
  'passkey.withdraw': PasskeyWithdrawPayloadSchema,
  'approval.passkey': ApprovalPasskeyPayloadSchema,
  /** A24: refuse a held item from the web. The runner only ever sets it to denied; the server cannot approve. */
  'approval.deny': ApprovalDenyPayloadSchema,
  'safety.request': SafetyRequestPayloadSchema,
  /** Release signing per deploy target (R30): held until a local approval unless the key has `autoSign`. */
  'release.sign': ReleaseSignPayloadSchema,
  /** Packaging the runner for one target with that target's public key (R30, W14); answered by `release.artefact.prepared`. */
  'release.prepare': ReleasePreparePayloadSchema,
} as const;

/** Announced in `hello.capabilities`-style lists by runners that apply a version pin (`runner.pin`, `welcome.runnerPin`). */
export const RUNNER_PIN_CAPABILITY = 'runner-pin:1';

/** Announced by runners that answer the `runner.update.check` command ("Check for updates" on the Workstations page). */
export const RUNNER_UPDATE_CHECK_CAPABILITY = 'update-check:1';

/**
 * The outcome of a `runner.update.check` (the command's result): `up_to_date`, `update_found` (`version` is downloaded or
 * downloading and installs when the runner is idle), `paused` (the platform kill switch), `disabled` (`AOM_RUNNER_AUTO_UPDATE=0`
 * or not an installer-managed install), `failed` (`detail` says why).
 */
export const RUNNER_UPDATE_CHECK_OUTCOMES = [
  'up_to_date',
  'update_found',
  'paused',
  'disabled',
  'failed',
] as const;
export const RunnerUpdateCheckResultSchema = z.object({
  outcome: z.enum(RUNNER_UPDATE_CHECK_OUTCOMES),
  version: z.string().max(40).nullable(),
  detail: z.string().max(300).nullable(),
});
export type RunnerUpdateCheckResult = z.infer<typeof RunnerUpdateCheckResultSchema>;

/** The commands that carry a sealed envelope: their payload is emptied once answered, and they expire. */
export const ENVELOPE_COMMANDS: ReadonlySet<string> = new Set([
  'integration.connect',
  'integration.input',
  'storage.connect',
  'env.secret.set',
  'deploy.secret.set',
  'deploy.connect',
  'provider.key.set',
]);

export const ShiftRejectReasonSchema = z.enum([
  'busy',
  'runtime_unavailable',
  'repo_missing',
  'worktree_failed',
  'rebase_conflict',
  /** M4: a tester shift found the app not deployed or Docker missing (see `environment`). */
  'environment_not_ready',
  /** The runtime's login expired (Claude Code: "OAuth session expired"): the card goes back to the queue, no penalty. */
  'auth_expired',
  /** The model usage limit was hit (`limitedUntil` says when it resets): the card goes back to the queue, no penalty. */
  'usage_limited',
  /**
   * A DevOps shift was refused because the DevOps grant (or the box setup) is missing on this workstation. Sent only
   * when `welcome.features` has `devops-park:1`; `devopsBlocked` says what is missing and where to fix it.
   */
  'devops_blocked',
  'internal',
]);
export const ShiftStopReasonSchema = z.enum([
  'timeout',
  'claim_lost',
  'agent_retired',
  'manager',
  'card_cancelled',
]);
export const ProgressItemSchema = z.object({
  at: z.iso.datetime(),
  kind: z.enum(['text', 'tool', 'status']),
  text: z.string().max(500),
});
export type ProgressItem = z.infer<typeof ProgressItemSchema>;
export const RunnerShiftOutcomeSchema = z.enum(['reported', 'no_report', 'stopped', 'crashed', 'timeout']);

// ----------------------------------------------------------------- runner -> server

/**
 * Upper bound of `hello.capabilities`. Runners announce one entry per feature and the list only grows, so the bound sits
 * well above today's count: a runner whose hello fails this check gets no welcome and never connects.
 */
export const MAX_HELLO_CAPABILITIES = 200;

export const HelloSchema = msg('hello', {
  runnerVersion: z.string(),
  /**
   * 1.10.3: the build this runner runs (first 8 hex of its tgz sha256, and the manifest's buildStamp when known). Absent:
   * an older runner, or one outside the installer layout. A malformed value is dropped, not fatal.
   */
  build: z
    .object({
      sha8: z.string().regex(/^[0-9a-f]{8}$/),
      stamp: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
    })
    .optional()
    .catch(undefined),
  protocol: z.literal(PROTOCOL_VERSION),
  platform: z.string(),
  hostname: z.string(),
  runtimes: z.array(RuntimeInfoSchema),
  repos: z.array(RepoReportSchema),
  /** Clones where git fails. Absent from older runners; never part of `repos`. A malformed list is dropped, not fatal. */
  brokenRepos: z.array(BrokenRepoReportSchema).max(200).optional().catch(undefined),
  /** Every repository under the repoRoots (with or without a remote), for the reference repositories picker. Absent from older runners. */
  repoCatalog: z.array(CatalogRepoSchema).max(2000).optional(),
  vaults: z.array(z.object({ vaultId: z.string(), localPath: z.string(), clean: z.boolean() })).default([]),
  activeShifts: z.array(
    z.object({
      shiftId: z.uuid(),
      cardId: z.uuid().optional(),
      agentId: z.uuid(),
      startedAt: z.iso.datetime(),
    }),
  ),
  /** DevOps shift starts held for a local yes; the server keeps them open across a reconnect. Absent from older runners. */
  heldShifts: z.array(z.uuid()).max(200).optional(),
  /** Chats (CEO owner and order turns among them) the runner is running right now: the server fails the turns it holds as running but are not listed. Absent from older runners. */
  activeChats: z.array(z.string()).optional(),
  outboxPending: z.number().int().nonnegative(),
  /** The runner's configured `maxConcurrentShifts` (shown on the Workstations page; the server caps it). */
  maxConcurrentShifts: z.number().int().positive().optional(),
  /** The key the manager's browser encrypts the sudo password with (the private half never leaves the runner). */
  sudoKey: SudoKeySchema.optional(),
  /** Features this runner has (additive): `runs:1` = it can run a branch (`run.start`); the web app hides the buttons otherwise. */
  capabilities: z.array(z.string().max(40)).max(MAX_HELLO_CAPABILITIES).optional(),
  /** The runner's cap on run environments held at once (default 2 when absent). */
  maxRunEnvironments: z.number().int().positive().optional(),
  /** The runner supports connecting integrations from the web (docs/design/integrations-page.md). Absent from older runners. */
  integrationsVersion: z.number().int().positive().optional(),
  /** 1.10.0 (R18-U, R27): the installer-kept `manifest.json` and `manifest.json.minisig`. Absent: an unsigned (dev) or older runner. */
  release: SignedReleaseProofSchema.optional(),
  /** 1.10.0 (R21): the runner refused to start (root-equivalent or unsafe files) and connected only to say why; it runs nothing. */
  startupRefused: z.string().min(1).max(300).optional(),
  /** 1.10.0 (R20): no local `guildwise-runner setup` yet, so unsandboxed steps are held ("setup pending"). */
  setupPending: z.boolean().optional(),
  /** easy-runner-setup: the CLI prefix of this runner's copy-paste commands and its approvals page (or why it did not start). */
  local: HelloLocalSchema.optional().catch(undefined),
  /**
   * This connection only says the computer leaves (sent on `RUNNER_LEAVE_PATH` only); it runs nothing. The runner socket
   * refuses a hello that carries it.
   */
  purpose: z.literal('leave').optional(),
});
/** Runner -> server, leave socket only: unlink this workstation (after a signed hello with purpose 'leave'). */
export const WorkstationLeaveSchema = msg('workstation.leave', {});
/** Why the leave socket refused (a string on the wire, so a newer reason never fails an older runner's parse). */
export const LEAVE_REFUSALS = [
  'hello_first',
  'not_leave_hello',
  'not_signed',
  'not_a_runner',
  'server_error',
] as const;
export type LeaveRefusal = (typeof LEAVE_REFUSALS)[number];
/** Server -> runner, leave socket only: the answer to `workstation.leave`; the server closes the socket after it. */
export const WorkstationLeftSchema = msg('workstation.left', {
  ok: z.boolean(),
  /** ok: the workstation was already unlinked before this request. */
  alreadyUnlinked: z.boolean().optional(),
  /** Not ok: why (`LEAVE_REFUSALS`). */
  reason: z.string().max(80).optional(),
});
/** What the leave socket accepts from the runner. Never part of `RunnerToServerSchema`. */
export const LeaveRunnerToServerSchema = z.discriminatedUnion('type', [HelloSchema, WorkstationLeaveSchema]);
export type WorkstationLeft = z.infer<typeof WorkstationLeftSchema>;
export const OutboxFlushedSchema = msg('outbox.flushed', {});
export const HeartbeatSchema = msg('heartbeat', {
  activeShifts: z.array(z.string()),
  load: z.object({
    /** Shifts that take a slot of the shift limit (`takesShiftSlot`). */
    runningShifts: z.number().int().nonnegative(),
    /** Additive (`shift-limit:2`): the limit the runner enforces now (`UNLIMITED_SHIFTS` or more: none). */
    maxShifts: z.number().int().nonnegative().optional(),
    /** Additive (`shift-limit:2`): where `maxShifts` comes from (`ShiftLimitSource`, a string on the wire). */
    limitSource: WireShiftLimitSourceSchema.optional(),
  }),
});
/** The runtimes' probe result changed (sandbox state, availability): sent after a re-probe, not only in `hello`. */
export const RuntimesReportSchema = msg('runtimes.report', { runtimes: z.array(RuntimeInfoSchema) });
/**
 * Which git providers this workstation is connected to (facts only, never a token). Sent after `hello`, after
 * `aom-runner git-connect` and on the `git.status` command.
 */
export const GitReportSchema = msg('git.report', {
  connections: GitConnectionsSchema,
  /** Keys (`github@github.com`) of the size check status tokens this workstation holds; never a token. */
  statusTokens: z.array(z.string().max(200)).max(50).optional(),
});
/**
 * Jira on this workstation (docs/RUNNER.md "Jira on the runner"): facts only, never the token. `connected`: the saved
 * credentials were accepted; `refused`: Jira said no (wrong or expired token); `not_connected`: none saved.
 */
export const JiraStatusSchema = z.object({
  state: z.enum(['connected', 'not_connected', 'refused']),
  baseUrl: z.string().max(300).optional(),
  /** The Jira user the credentials belong to (display name), when connected. */
  account: z.string().max(200).optional(),
  detail: z.string().max(300).optional(),
});
export type JiraStatus = z.infer<typeof JiraStatusSchema>;
/** Sent after `welcome`, after `aom-runner jira-connect` and on the `git.status` command. */
export const JiraReportSchema = msg('jira.report', { status: JiraStatusSchema });
/**
 * Every integration of this workstation as one fact record each (docs/design/integrations-page.md). Sent after `welcome`,
 * after a connect, remove or test, after a recheck marker and on the re-scan when something changed. The legacy
 * `git.report`, `jira.report`, `mcp.servers` and `runtimes.report` continue unchanged.
 */
export const IntegrationsReportSchema = msg('integrations.report', {
  integrations: z.array(IntegrationStatusSchema).max(MAX_INTEGRATION_STATUSES),
  registryVersion: z.number().int().nonnegative(),
  policy: IntegrationsPolicySchema.optional(),
});
/** Progress of an interactive sign-in (URL, device code, paste step, result). Acked: a terminal state must not be lost. */
export const IntegrationSessionSchema = msg('integration.session', IntegrationSessionMsgSchema.shape);
/**
 * The organisation source folders set on this workstation and the folders it offers as candidates (absolute paths,
 * sub folders of the repo roots, bounded). Sent after `welcome`, after every re-scan and after `org.folder`.
 */
export const OrgFoldersReportSchema = msg('org.folders', {
  folders: z.array(OrgFolderStateSchema).max(100),
  candidates: z.array(z.string().max(1000)).max(MAX_ORG_FOLDER_CANDIDATES),
});
/**
 * The MCP servers of the installed, enabled Claude Code plugins of this workstation (names, plugin, transport; never an
 * environment value, header, token or argument). Sent after `welcome` and after every re-scan that changed them.
 */
export const McpServersReportSchema = msg('mcp.servers', {
  servers: z.array(McpServerInfoSchema).max(MAX_MCP_SERVERS),
});
/**
 * One agent toolchain of the workstation (docs/RUNNER.md "Agent toolchains"): a tool sandboxed agents may use. Detected
 * ones and the ones the DevOps engineer registered are listed; only registered ones can be removed. Folder paths and
 * the names of the variables it sets, never a value.
 */
export const ToolchainInfoSchema = z.object({
  name: z.string().min(1).max(80),
  source: z.enum(['detected', 'devops', 'config']),
  version: z.string().max(200).optional(),
  binDirs: z.array(z.string().max(1000)).max(8),
  readDirs: z.array(z.string().max(1000)).max(16),
  envKeys: z.array(z.string().max(80)).max(16),
  addedAt: z.string().max(40).optional(),
  addedBy: z.enum(['devops', 'owner']).optional(),
});
export type ToolchainInfo = z.infer<typeof ToolchainInfoSchema>;
export const MAX_TOOLCHAINS = 64;
/** Sent after `welcome`, after every re-scan that changed them and after `aom toolchain add|remove`. */
export const ToolchainsReportSchema = msg('toolchains.report', {
  toolchains: z.array(ToolchainInfoSchema).max(MAX_TOOLCHAINS),
});
/** Announced in `hello.capabilities` by runners that send `preflight.report` and answer `preflight.check`. */
export const PREFLIGHT_CAPABILITY = 'preflight:1';
/** Announced in `hello.capabilities` by a runner that takes `preflight.check {requestId}` and echoes it on the report. */
export const PREFLIGHT_REQUEST_CAPABILITY = 'preflight-request:1';
/** The checks a runner may run again alone, after a sign-in or access change. */
export const PREFLIGHT_RECHECK_IDS = ['ai-runtime-sign-in', 'git-host-sign-in'] as const;
/** The runner's first preflight report goes out this long after `welcome`, not during start-up. */
export const PREFLIGHT_FIRST_DELAY_MS = 60_000;
/** Then every six hours: some checks are heavy (the PDF renderer starts a browser, the SSH check opens a connection). */
export const PREFLIGHT_INTERVAL_MS = 6 * 60 * 60_000;
/**
 * The preflight check records (the same list as `guildwise-runner doctor --json`, details redacted), sent a minute after
 * `welcome`, every few hours and after a `preflight.check` command.
 */
export const PreflightReportMsgSchema = msg('preflight.report', {
  ...PreflightReportSchema.shape,
  /** When the runner finished the checks. */
  checkedAt: z.iso.datetime(),
  /** The "Check again" this full report answers (only after `preflight.check {requestId}`). */
  requestId: z.uuid().optional(),
  /** Which checks this report ran afresh; absent: all of them. The other records are the last full run's. */
  rechecked: z.array(z.enum(PREFLIGHT_RECHECK_IDS)).optional(),
});
export type PreflightReportMsg = z.infer<typeof PreflightReportMsgSchema>;
/**
 * Announced in `welcome.features` by a server that reads the `optional` and `warning` check states. A runner sends any
 * other server its report through `v1Report` (an older server rejects the whole report on an unknown state).
 */
export const PREFLIGHT_STATES_FEATURE = 'preflight-states:2';
/** Announced in `hello.capabilities` by a runner with the tool manager (trusted list, per-tool Desk requests). */
export const TOOL_MANAGER_CAPABILITY = 'tool-manager:1';
/** Announced in `welcome.features` by a server that sends the organization's tool policy with install requests. */
export const TOOL_POLICY_FEATURE = 'tool-policy:1';
/**
 * Announced in `welcome.features` by a server whose local-command grammar accepts the per-runner short command
 * (`guildwise-runner-uat approve <id>`). The runner puts the short prefix into held items and local steps only then.
 */
export const SHORT_CLI_FEATURE = 'short-cli:1';
/** Announced in `welcome.features` by a server that reads `tool.answered`. */
export const TOOL_ANSWER_FEATURE = 'tool-answer:1';
/**
 * `tool.answered` (acked): a tool request the runner held for a local answer was decided on this computer, with the
 * passkey or by a refusal relayed from the web. Sent once per request until acked; the server closes the Desk item.
 */
export const ToolAnsweredSchema = msg('tool.answered', {
  requestId: z.uuid(),
  decision: z.enum(['approved', 'refused']),
  how: z.enum(['local', 'passkey', 'web']),
}).strict();
export type ToolAnswered = z.infer<typeof ToolAnsweredSchema>;
/**
 * `tool.request` (acked): the runner asks on the Desk before installing a tool. No URL and no path: the server only
 * names the tool; the runner installs only a request it raised itself.
 */
export const ToolRequestSchema = msg('tool.request', {
  requestId: z.uuid(),
  projectId: z.uuid(),
  orgId: z.uuid(),
  cardId: z.uuid().optional(),
  agentId: z.uuid().optional(),
  shiftId: z.uuid().optional(),
  toolId: z.string().min(1).max(80),
  label: z.string().min(1).max(80),
  version: z.string().max(40),
  sizeBytes: z.number().int().min(0),
  onList: z.boolean(),
  needsPasskey: z.boolean(),
  why: z.string().max(300).optional(),
}).strict();
export const InstalledToolInfoSchema = z
  .object({
    toolId: z.string().min(1).max(80),
    label: z.string().min(1).max(80),
    version: z.string().max(40),
    source: z.enum(['trusted', 'approved', 'found']),
    projectIds: z.array(z.uuid()).max(50),
    state: z.enum(['installed', 'installing', 'failed']),
    failure: z
      .object({
        code: z.enum(['download_failed', 'checksum_failed', 'unsupported']),
        percent: z.number().int().min(0).max(100).optional(),
      })
      .optional(),
  })
  .strict();
export type InstalledToolInfo = z.infer<typeof InstalledToolInfoSchema>;
export const MAX_TOOLS_REPORTED = 100;
/** Sent after `welcome` and on change (not acked): what the tool manager has installed on this computer. */
export const ToolsReportSchema = msg('tools.report', {
  tools: z.array(InstalledToolInfoSchema).max(MAX_TOOLS_REPORTED),
});
/** Announced in `hello.capabilities` by runners that execute session turns (`chat.start.session`). */
export const SESSION_TURNS_CAPABILITY = 'session-turns:1';
/** Announced in `welcome.features` by servers that accept `capabilities.report`. */
export const CAPABILITY_REGISTRY_FEATURE = 'capability-registry:1';
export const MAX_CAPABILITY_ITEMS = 500;
/**
 * The organization vault's capabilities (`org/skills`, `org/personas`, `org/playbooks`) as this runner indexed them:
 * metadata only. A full snapshot, sent after a vault sync that changed them (and after `welcome`).
 */
export const CapabilitiesReportSchema = msg('capabilities.report', {
  vaultId: VaultIdSchema,
  items: z.array(CapabilityMetaSchema.extend({ source: z.literal('org-vault') })).max(MAX_CAPABILITY_ITEMS),
  issues: z
    .array(z.object({ path: z.string().max(300), message: z.string().max(500) }))
    .max(100)
    .default([]),
});
/** A pack's state on this workstation (cloned, indexed, update found, failed, or its files no longer match the approved hash). */
export const PacksReportMsgSchema = msg('packs.report', PacksReportSchema.shape);
/** The capabilities found in a project's checkout (`.agents/skills`, `.claude/skills`, `.claude/agents`). */
export const ProjectCapabilitiesReportMsgSchema = msg(
  'capabilities.project.report',
  ProjectCapabilitiesReportSchema.shape,
);
/** How a runner's self-update stands (docs/RUNNER.md "Updates"). */
export const RUNNER_UPDATE_STATES = [
  'up_to_date',
  'pending',
  'updating',
  'failed',
  'rolled_back',
  'paused',
  'unmanaged',
] as const;
export const RunnerUpdateStateSchema = z.enum(RUNNER_UPDATE_STATES);
export type RunnerUpdateState = z.infer<typeof RunnerUpdateStateSchema>;
/**
 * The runner's update state, sent after `welcome` and whenever it changes: `pending` a newer version is downloaded and
 * waits for the runner to be idle, `updating` it is switching and restarting, `failed` the last attempt failed,
 * `rolled_back` a new version did not connect and the previous one was restored, `paused` a super admin paused
 * auto-updates, `unmanaged` this install cannot update itself (started by hand, not from the installer's layout).
 */
export const RunnerUpdateReportSchema = msg('runner.update', {
  state: RunnerUpdateStateSchema,
  latestVersion: z.string().max(40).nullable(),
  lastCheckedAt: z.iso.datetime().nullable(),
  detail: z.string().max(300).nullable(),
});
export const ReposReportSchema = msg('repos.report', {
  repos: z.array(RepoReportSchema),
  /** Clones where git fails. Absent from older runners; never part of `repos`. A malformed list is dropped, not fatal. */
  brokenRepos: z.array(BrokenRepoReportSchema).max(200).optional().catch(undefined),
  repoCatalog: z.array(CatalogRepoSchema).max(2000).optional(),
});
/** Announced in `welcome.features` by a server that parks DevOps work on a `devops_blocked` rejection and reads `devops.state`. */
export const DEVOPS_PARK_FEATURE = 'devops-park:1';
/** A6: announced in `welcome.features` by a server that stores `safety.state` for Settings > Computers. */
export const SAFETY_STATE_FEATURE = 'safety-state:1';
/**
 * Announced in `welcome.features` by a server that stores `devops.audit` entries of kind `maintenance` (with `orgId`)
 * and the `maintenance` field of `safety.state`. A runner sends neither to a server without it.
 */
export const MAINTENANCE_FEATURE = 'maintenance:1';
/** Announced in `hello.capabilities` by a runner that sends `devops.state`. */
export const DEVOPS_STATE_CAPABILITY = 'devops-state:1';
/** The causes a runner reports today. The wire field is a plain string so a newer runner's cause does not fail parsing. */
export const DEVOPS_BLOCK_CAUSES = ['grant', 'box'] as const;
export type DevopsBlockCause = (typeof DEVOPS_BLOCK_CAUSES)[number];
export const DevopsBlockedSchema = z.object({
  cause: z.string().max(40),
  orgId: z.uuid(),
  agentId: z.uuid(),
  /** What is missing, in plain words. */
  missing: z.string().min(1).max(300),
  /** The exact local command that fixes it. */
  command: z.string().max(400).refine(localCommandOk).optional().catch(undefined),
});
export type DevopsBlocked = z.infer<typeof DevopsBlockedSchema>;
export const ShiftAcceptedSchema = msg('shift.accepted', { shiftId: z.uuid() });
export const ShiftRejectedSchema = msg('shift.rejected', {
  shiftId: z.uuid(),
  reason: ShiftRejectReasonSchema,
  detail: z.string().optional(),
  /**
   * Additive (`reject-limit:1`): the refusal is a capacity limit doing its work (the workstation is full), not a fault.
   * A string on the wire so a limit named later still parses on an older server; the known values are SHIFT_REJECT_LIMITS.
   */
  atLimit: z.string().min(1).max(40).optional(),
  /** With `reason: 'devops_blocked'` (or `internal` from a runner that does not know the server parks): what is missing. */
  devopsBlocked: DevopsBlockedSchema.optional(),
  /**
   * Rework 1 (REVIEW S1): the person at the workstation said no to this held DevOps shift, or did not answer within
   * 24 hours. The server ends the request instead of re-queueing it (a re-queue held it again every minute).
   */
  refusedLocally: z.boolean().optional(),
  /** With `refusedLocally`: the person denied it (not the 24 h expiry), so the request is cancelled, not failed. */
  cancelled: z.boolean().optional(),
  /** The DevOps request of the denied held shift (lets the server cancel it even when the shift was already ended). */
  requestId: z.uuid().optional(),
  /** Set with `reason: 'usage_limited'`: when the usage limit resets (ISO); `detail` is that time as the workstation reads it. */
  limitedUntil: z.iso.datetime().optional(),
  /** With reason usage_limited | auth_expired | runtime_unavailable (account_missing): the account concerned. */
  accountKey: AccountKeySchema.optional(),
  conflictedFiles: z.array(z.string()).optional(),
  /** Set with `reason: 'environment_not_ready'`. */
  environment: z.object({ problem: TestEnvProblem, detail: z.string().optional() }).optional(),
  /** Set with `reason: 'worktree_failed'` when the card's base (working) branch does not exist in the clone. */
  branchProblem: z
    .object({
      base: z.string(),
      /** `origin/HEAD` of the clone, or its only branch. */
      defaultBranch: z.string().optional(),
      branches: z.array(z.string()).max(200),
      /** Why creating the branch from the default branch did not work (the runner tries first). */
      createFailed: z.string().max(500).optional(),
      /**
       * uat-runner-fixes-3 finding 5: the repository has no commit at all (clone and origin). The server then holds the
       * project's cards on the environment gate and asks the owner once to create the first commit, instead of asking
       * which branch is the working branch.
       */
      emptyRepository: z.boolean().optional(),
    })
    .optional(),
  /** Additive, with `reason: 'busy'` (`shift-limit:2`): the limit that applied, its source and who holds the slots. */
  capacity: ShiftCapacitySchema.optional(),
  /**
   * Additive, with `reason: 'worktree_failed'`: the pre-stage rebase onto the base branch failed for a reason other than
   * a conflict (base ref, git command, exit code, git's message). Not a conflict: the card is not sent to Rework.
   */
  rebaseError: RebaseErrorInfoSchema.optional(),
  /**
   * Additive (runner-authority-fixes T9): a DevOps shift put back on a usage limit or an expired login still had its
   * card worktree changes reverted; what could not be reverted travels here, as with `shift.ended`, so the owners are told.
   */
  guardViolations: z.array(GuardViolation).max(50).optional(),
});
export const ApprovalDiffSchema = z.object({
  from: z.string().min(7).max(64),
  to: z.string().min(7).max(64),
  paths: z.array(z.string().max(500)).max(CHANGED_PATHS_MAX),
  truncated: z.boolean().optional(),
  error: z.string().max(500).optional(),
});
export type ApprovalDiffWire = z.infer<typeof ApprovalDiffSchema>;
/**
 * What bringing the card branch up to date with origin's working branch did before the shift: `merged` (`from` -> `to`,
 * `tip` merged), `up_to_date` (the branch already contains `tip`), `conflict` (the merge conflicts in `files`; the branch
 * stayed at `from`), `skipped` / `failed` (`reason`; the branch was not moved).
 */
export const BranchUpdateWireSchema = z.object({
  result: z.enum(['merged', 'up_to_date', 'conflict', 'skipped', 'failed']),
  from: z.string().min(7).max(64).optional(),
  to: z.string().min(7).max(64).optional(),
  tip: z.string().min(7).max(64).optional(),
  files: z.array(z.string().max(500)).max(200).optional(),
  reason: z.string().max(500).optional(),
});
export type BranchUpdateWire = z.infer<typeof BranchUpdateWireSchema>;

const GIT_SHA = z.string().regex(/^[0-9a-f]{40,64}$/);
const FILE_SHA256 = z.string().regex(/^[0-9a-f]{64}$/);
/** `ShiftStart.prepare.gameFiles`: the later upload a card brings in (docs/investigations/APP-19 §3.2). */
export const GameFilesPrepareSchema = z.object({
  versionId: z.uuid(),
  n: z.number().int().min(2),
  kind: z.enum(['replace', 'add']),
  /** The commit of the previous upload: the upload commit's only parent. */
  parentSha: GIT_SHA,
  /** Known after the first report: the runner re-uses it. */
  commitSha: GIT_SHA.optional(),
  /** The stored parts to fetch. */
  parts: z
    .array(
      z.object({
        n: z.number().int().min(1),
        path: z.string().max(1000),
        size: z.number().int().min(0),
        sha256: FILE_SHA256,
      }),
    )
    .max(2000),
  /** `from` = the path in the upload; `path` = the path in the project, under `game/`. */
  put: z
    .array(
      z.object({
        part: z.number().int().min(1),
        from: z.string().max(1000),
        path: z.string().max(1000),
        size: z.number().int().min(0),
        sha256: FILE_SHA256,
      }),
    )
    .max(2000),
  /** Paths under `game/` to take out; always empty for `add`. */
  remove: z.array(z.string().max(1000)).max(2000),
  /** The confirm time: author and committer date of the upload commit. */
  at: z.iso.datetime(),
});
export type GameFilesPrepare = z.infer<typeof GameFilesPrepareSchema>;
/**
 * `shift.started.gameFiles`: `merged` (clean merge into the card branch), `merging` (left for the builder; `files` are
 * the ones changed on both sides), `in_branch` (the card branch already holds the upload commit).
 */
export const GameFilesStartedSchema = z.object({
  versionId: z.uuid(),
  result: z.enum(['merged', 'merging', 'in_branch']),
  commitSha: GIT_SHA,
  files: z.array(z.string().max(1000)).max(200).optional(),
});
export type GameFilesStarted = z.infer<typeof GameFilesStartedSchema>;
export const ShiftStartedSchema = msg('shift.started', {
  shiftId: z.uuid(),
  runtimeSessionId: z.string().optional(),
  /** The paths changed between `prepare.approvalDiffFrom` and the shift's start commit (absent: not asked, or an older runner). */
  approvalDiff: ApprovalDiffSchema.optional(),
  /** The paths changed between each `prepare.verdictDiffFrom` commit and the shift's start commit. */
  verdictDiffs: z.array(ApprovalDiffSchema).max(3).optional(),
  worktree: z
    .object({
      path: z.string(),
      branchName: z.string(),
      baseBranch: z.string(),
      created: z.boolean(),
      headSha: z.string(),
      /** lean team: the runner rebased (or merged) the card branch onto its base before the shift; the commit moved with it. */
      rebased: z.boolean().optional(),
      /**
       * Build ahead: the runner verified that the card branch was cut from (or contains) its base card's commit
       * (`WorktreeSpec.stack`); absent on an unstacked card and from older runners.
       */
      stackedOn: z.object({ baseCardRef: z.string(), baseSha: z.string().min(7).max(64) }).optional(),
    })
    .optional(),
  /** The working branch did not exist: the runner created it from `from` (the default branch) and pushed it. */
  branchCreated: z
    .object({
      base: z.string(),
      from: z.string(),
      pushed: z.boolean(),
      /** The project's main branch was set explicitly (false: `from` is the host's default, which the runner looked up). */
      mainBranchSet: z.boolean().optional(),
    })
    .optional(),
  /** The branches origin has, as of the fetch for this shift (agent branches left out; absent: not known). */
  originBranches: z.array(z.string()).max(200).optional(),
  /** What the "merge latest main first" step did (absent: it did not run). */
  syncMain: z
    .object({
      result: z.enum(['merged_into_working', 'merged_into_card', 'conflict_in_card', 'skipped_conflict']),
      commit: z.string().optional(),
      files: z.array(z.string()).optional(),
    })
    .optional(),
  /** What the update of `prepare.updateBranch` did (absent: not asked, or an older runner). */
  branchUpdate: BranchUpdateWireSchema.optional(),
  /** What the upload step of `prepare.gameFiles` did (absent: not asked, or an older runner). */
  gameFiles: GameFilesStartedSchema.optional(),
  /**
   * Additive (1.7.0): the runner prepared the card worktree it just created (submodules at their pinned commits, the
   * project's dependencies installed in the run-step sandbox). Absent: nothing was prepared (a reused worktree, an older runner).
   */
  worktreePrep: z
    .object({
      ok: z.boolean(),
      steps: z
        .array(
          z.object({
            name: z.string().max(200),
            status: z.enum(['done', 'failed', 'skipped']),
            detail: z.string().max(1000).optional(),
            ms: z.number().int().nonnegative(),
          }),
        )
        .max(20),
    })
    .optional(),
});
/** What the runner did with the `resumeSessionId` of a `shift.start`. */
export const RESUME_STATES = [
  'resumed',
  'fresh_unknown_session',
  'fresh_too_large',
  'fresh_too_old',
  'fresh_other_agent',
  'fresh_transcript_missing',
  'fresh_other_account',
] as const;
export const ResumeStateSchema = z.enum(RESUME_STATES);
export type ResumeState = z.infer<typeof ResumeStateSchema>;
/**
 * Claude's session id arrives after `shift.started` (it is in the first stream line, after the process starts): sent as
 * a late update, again with the context size now and then. `resume` is set once, with the first update of a shift that
 * was asked to resume a session.
 */
export const ShiftSessionSchema = msg('shift.session', {
  shiftId: z.uuid(),
  runtimeSessionId: z.string().min(1).max(200),
  contextTokens: z.number().int().nonnegative().optional(),
  resume: z.object({ state: ResumeStateSchema, detail: z.string().max(300).optional() }).optional(),
});
/**
 * An unhandled error in the runner (`uncaughtException`, `unhandledRejection`, a failed self-check). Sanitised on the
 * runner: no prompts, card text or client code, only the error, a stack with paths shortened, the version and a short
 * context label. The server dedupes by `signature` and counts.
 */
export const RunnerErrorSchema = msg('runner.error', {
  signature: z.string().min(1).max(200),
  message: z.string().max(1000),
  stack: z.string().max(6000).optional(),
  version: z.string().max(40),
  context: z.string().max(200).optional(),
});
/** One DevOps shell command seen by the guard hook (allowed or refused); batched. */
export const DevopsAuditEntrySchema = z
  .object({
    at: z.iso.datetime(),
    /** The DevOps shift or chat the command ran in (`maintenance` for a switch of the maintenance permission). */
    sessionRef: z.string().max(100),
    /** `maintenance`: done under, or a switch of, the maintenance permission (only to a server with MAINTENANCE_FEATURE). */
    kind: z.enum(['shift', 'chat', 'maintenance', 'repair']),
    /** The organization of a `maintenance` entry (required there). */
    orgId: z.uuid().optional(),
    /** For a shift: which kind (a DevOps request or a release prep task). Absent for chats and older runners. */
    shiftKind: z.enum(['devops', 'release_prep']).optional(),
    decision: z.enum(['allowed', 'refused']),
    /** The rule that refused it, or the class an allowed command fell in. */
    rule: z.string().max(80),
    command: z.string().max(2000),
    /** runner-authority-fixes T10: for a `paths` refusal, the path the command writes (the runner's own check uses it). */
    target: z.string().max(4000).optional(),
    /** gate-fixes-5: the target is a folder the command creates (`mkdir`): its grant folder is the target itself. */
    targetIsDir: z.boolean().optional(),
    /** A `maintenance` entry of an action done under the permission (written by the runner itself, never by the hook). */
    maintenance: MaintenanceActionSchema.optional(),
    /** GWP-597: a `repair` entry of a named repair action (written by the runner itself, only to a server with REPAIR_FEATURE). */
    repair: RepairAuditSchema.optional(),
  })
  .refine((e) => e.kind !== 'maintenance' || !!e.orgId, {
    message: 'a maintenance entry names its organization',
  })
  .refine((e) => e.kind !== 'repair' || (!!e.orgId && !!e.repair), {
    message: 'a repair entry names its organization and carries its record',
  });
export type DevopsAuditEntry = z.infer<typeof DevopsAuditEntrySchema>;
export const DevopsAuditSchema = msg('devops.audit', { entries: z.array(DevopsAuditEntrySchema).max(200) });
/**
 * Result of the role smoke test (runner start and after an update): per enabled role, whether its handoff command path
 * works in its real sandbox. A failed role gets no work on this workstation until a later run passes.
 */
export const RoleSmokeSchema = msg('role.smoke', {
  runnerVersion: z.string().max(40),
  results: z
    .array(
      z.object({
        roleKey: z.string().max(80),
        ok: z.boolean(),
        detail: z.string().max(500).optional(),
      }),
    )
    .max(100),
});
export const ShiftProgressSchema = msg('shift.progress', {
  shiftId: z.uuid(),
  items: z.array(ProgressItemSchema),
});
/** `report` for a terminal outcome from a build stage also carries runner-attached `diffStats` and `riskTier`. */
export const ShiftReportMsgSchema = msg('shift.report', {
  shiftId: z.uuid(),
  reportId: z.uuid(),
  report: ShiftReportSchema,
  diffStats: DiffStats.optional(),
  riskTier: z.enum(['small', 'large']).optional(),
  /**
   * lean team, a build handoff: the commit the runner measured after the shift's autocommit (the build evidence is bound to
   * it), the paths of the card diff (the server computes the high-risk flag from them) and the diff itself, capped at 2 MB.
   * Additive: an older runner sends none.
   */
  headSha: z.string().min(7).max(64).optional(),
  changedPaths: z.array(z.string().max(500)).max(CHANGED_PATHS_MAX).optional(),
  diff: DiffUploadSchema.optional(),
  /**
   * What the handoff checks found (a builder, tester or writer success handoff, and the comment a refused handoff sends).
   * Additive: an older runner sends none and is never refused for it.
   */
  checks: z.array(CheckEvidenceSchema).max(CHECK_EVIDENCE_MAX).optional(),
  /** The judging the runner applied to `checks` (`CHECKS_POLICY`); absent: an older runner (only `failed` refuses). */
  checksPolicy: z.number().int().min(1).max(100).optional(),
  /**
   * A runner-composed comment only: "E2E change required" entries for builder spec edits the guard refused and the
   * runner left out of the branch (honoured on `comment` reports only; an agent controls `report`, never this field).
   */
  e2eChanges: RoutedE2eChangesSchema.optional(),
});
export const ShiftEndedSchema = msg('shift.ended', {
  shiftId: z.uuid(),
  outcome: RunnerShiftOutcomeSchema,
  exitCode: z.number().int().nullable().optional(),
  durationMs: z.number().int().nonnegative(),
  usage: Usage,
  /** Additive: the session's context size at the end (last call's input + cache read + cache write). */
  contextTokens: z.number().int().nonnegative().optional(),
  finalText: z.string().max(4000).optional(),
  guardViolations: z.array(GuardViolation).default([]),
  /** Additive: how the shift found its way in the code (docs/design/project-graphs.md section 11); numbers only. */
  context: ShiftContextMetricsSchema.optional(),
});
export const RpcRequestSchema = msg('rpc.request', {
  rpcId: z.string().min(1),
  shiftId: z.uuid(),
  method: RpcMethodSchema,
  params: z.record(z.string(), z.unknown()),
  /** R3c: the dispatch of the session turn this verb belongs to (echoed from `chat.start.attemptId`); a stale one is refused. */
  attemptId: z.string().max(80).optional(),
});
/**
 * The runner's sweep of stale worktrees (start-up and the hygiene job) asks which of the card worktrees it found are
 * still in use. Answered by `worktrees.live`; a runner that gets no answer sweeps nothing.
 */
export const WorktreesQuerySchema = msg('worktrees.query', {
  queryId: z.string().min(1),
  paths: z.array(z.string()).max(SWEEP_QUERY_MAX_PATHS),
});
/** A run environment changed (state, services, commit); also sent for every known environment after `welcome`. Not acked. */
export const RunStatusMsgSchema = msg('run.status', RunStatusSchema.shape);
/** Log lines of a run environment, only while a browser follows (`run.follow`). Not acked. */
export const RunLogMsgSchema = msg('run.log', RunLogLinesSchema.shape);
/** `aom run ready` saved the steps and services that worked as the project's run plan on this workstation. Acked. */
export const RunPlanSavedMsgSchemaWire = msg('run.plan.saved', RunPlanSavedMsgSchema.shape);
/** The saved plan failed or is out of date: the server files a DevOps `run` request to repair it. Acked. */
export const RunReplayFailedMsgSchemaWire = msg('run.replay.failed', RunReplayFailedMsgSchema.shape);
/** Max text of one `text` segment (characters). */
export const CHAT_SEGMENT_TEXT_MAX = 64_000;
/** Max segments of one turn; over it, `capChatSegments` keeps the first 50 and the last 249 with a `…` between. */
export const CHAT_SEGMENTS_MAX = 300;
/** Max text of a whole turn (characters, all text segments together); over it the middle is elided. */
export const CHAT_TURN_TEXT_MAX = 512_000;
/**
 * One step of an agent's turn, in order (docs/ARCHITECTURE.md, chat section): an assistant text block, a tool call
 * (`refused` = the permission mode denied it) or a thinking block (its content is never shown or sent).
 */
export const ChatSegmentSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('text'), text: z.string().max(CHAT_SEGMENT_TEXT_MAX) }),
  z.object({
    type: z.literal('tool'),
    id: z.string().max(200).optional(),
    name: z.string().max(200),
    summary: z.string().max(500).optional(),
    status: z.enum(['running', 'ok', 'error', 'refused']),
  }),
  z.object({ type: z.literal('thinking') }),
]);
export type ChatSegment = z.infer<typeof ChatSegmentSchema>;

/**
 * Bounds a turn's segments: text segments cut to the limit, over `CHAT_SEGMENTS_MAX` segments the middle is elided, and
 * over `CHAT_TURN_TEXT_MAX` characters of text in total the middle is elided too (the head and tail keep half each).
 */
export function capChatSegments(segments: readonly ChatSegment[]): ChatSegment[] {
  const clipped = segments.map((s) =>
    s.type === 'text' && s.text.length > CHAT_SEGMENT_TEXT_MAX
      ? { ...s, text: s.text.slice(0, CHAT_SEGMENT_TEXT_MAX) }
      : s,
  );
  const bounded: ChatSegment[] =
    clipped.length <= CHAT_SEGMENTS_MAX
      ? clipped
      : [...clipped.slice(0, 50), { type: 'text', text: '…' }, ...clipped.slice(-(CHAT_SEGMENTS_MAX - 51))];
  const size = (s: ChatSegment) => (s.type === 'text' ? s.text.length : 0);
  if (bounded.reduce((n, s) => n + size(s), 0) <= CHAT_TURN_TEXT_MAX) return bounded;
  const half = CHAT_TURN_TEXT_MAX / 2;
  let head = 0;
  let used = 0;
  while (head < bounded.length && used + size(bounded[head] as ChatSegment) <= half) {
    used += size(bounded[head] as ChatSegment);
    head++;
  }
  let tail = bounded.length;
  used = 0;
  while (tail > head && used + size(bounded[tail - 1] as ChatSegment) <= half) {
    used += size(bounded[tail - 1] as ChatSegment);
    tail--;
  }
  return [...bounded.slice(0, head), { type: 'text', text: '…' }, ...bounded.slice(tail)];
}

/** The text of a turn: its text segments joined with a blank line (empty ones skipped). */
export function chatSegmentsText(segments: readonly ChatSegment[]): string {
  return segments.flatMap((s) => (s.type === 'text' && s.text.trim() ? [s.text.trim()] : [])).join('\n\n');
}

/**
 * Tool activity of a running turn (best effort, not acked). Sent when a tool call starts (`running`), when its result
 * arrives (same `id`, `replace: true`), when a thinking block starts and when a new text block starts after a tool
 * (`{ type: 'text', text: '' }`). `seq` is the segment index within the turn; text itself streams in `chat.delta`.
 */
export const ChatActivitySchema = msg('chat.activity', {
  chatId: z.string(),
  threadId: z.uuid(),
  seq: z.number().int().nonnegative(),
  segment: ChatSegmentSchema,
  replace: z.boolean().optional(),
  /** R3c: the dispatch this frame answers (echoed from `chat.start.attemptId`); absent from an older runner. */
  attemptId: z.string().max(80).optional(),
});
/** Announced in `welcome.features` by servers that accept `chat.activity` (an older server would log and drop it). */
export const CHAT_ACTIVITY_FEATURE = 'chat-activity:1';
/**
 * Announced in `hello.capabilities` by runners that send a `chat.activity` tool segment for every tool call of a chat turn,
 * before its result (the server can then tell that a turn used no tool that changes the machine).
 */
export const CHAT_ACTIVITY_CAPABILITY = 'chat-activity-tools:1';
/**
 * The profile the runner runs a CEO owner turn in (GWP-729), sent once after it chose the profile and before the turn's
 * first tool can run. Best effort, not acked, never awaited: a report that is lost or arrives after the turn's first tool
 * leaves the profile unknown on the server (unknown counts as "may have used local tools").
 */
export const ChatProfileSchema = msg('chat.profile', {
  chatId: z.string(),
  threadId: z.uuid(),
  profile: CeoTurnProfile,
});
/** Announced in `welcome.features` by servers that accept `chat.profile`. A runner sends it to no other. */
export const CHAT_PROFILE_FEATURE = 'chat-profile:1';
/** Announced in `welcome.features` by servers that accept `run.usage` (live usage of a running shift or chat turn, for the provider caps). */
export const RUN_USAGE_FEATURE = 'run-usage:1';
/** Announced by servers that ack a final `run.status` (stopped/failed); the runner then sends final statuses through its outbox. */
export const RUN_STATUS_ACK_FEATURE = 'run-status-ack:1';
/** Announced by servers that understand explicit delegation (R3b): grants on the start messages, `run.usage` of a delegate, the target-based `delegate.begin`. */
export const DELEGATE_GRANTS_FEATURE = 'delegate-grants:1';
/**
 * What a running shift or chat/session turn has used so far (cumulative, replaces the earlier report). Best effort and not
 * stored: the server counts it toward a provider's monthly cap while the run is going and stops the run at the cap.
 */
export const RunUsageSchema = msg('run.usage', {
  kind: z.enum(['shift', 'chat', 'delegate']),
  /** The shift id, or the chat/session turn id, or the delegate id (R3b: a child run reports its own usage). */
  id: z.string(),
  usage: Usage,
});
export const ChatDeltaSchema = msg('chat.delta', {
  chatId: z.string(),
  threadId: z.uuid(),
  text: z.string(),
  /** R3c: the dispatch this frame answers (echoed from `chat.start.attemptId`); absent from an older runner. */
  attemptId: z.string().max(80).optional(),
});
export const ChatDoneSchema = msg('chat.done', {
  chatId: z.string(),
  threadId: z.uuid(),
  messageText: z.string(),
  usage: Usage,
  /** Runtime session to `--resume` on the next message of this conversation. */
  runtimeSessionId: z.string().optional(),
  /** The context size after the turn (what the next message resumes on top of); the server rotates a long session on it. */
  contextTokens: z.number().int().nonnegative().optional(),
  /** False: a resume was asked for but the session was not on this workstation, so a new one started from `history`. */
  resumed: z.boolean().optional(),
  /** CEO owner and order turns: what the session used (the server's off-board job backstop reads it). */
  toolCounts: ToolCountsSchema.optional(),
  /** The turn ran in the restricted profile although it asked for full power (`full_power_off`). */
  degraded: z.string().max(40).optional(),
  /** Order turns: the Bash commands the session ran (redacted), for the audit. */
  commands: z.array(z.string().max(500)).max(200).optional(),
  /** CEO owner turns: how the session was permitted (`bypass`: no prompts, the deny floor still applies; `auto`: the classifier plus the desk relay). */
  permissionMode: z.enum(['bypass', 'auto']).optional(),
  /** The model that answered, when the runtime says. */
  model: z.string().max(120).optional(),
  /** Additive: the full ordered turn (text, tool calls, thinking). `messageText` stays the final answer. */
  segments: z.array(ChatSegmentSchema).max(CHAT_SEGMENTS_MAX).optional(),
  /** R3c: the dispatch this frame answers (echoed from `chat.start.attemptId`); absent from an older runner. */
  attemptId: z.string().max(80).optional(),
});
export const ChatErrorSchema = msg('chat.error', {
  chatId: z.string(),
  threadId: z.uuid(),
  error: z.string(),
  /** R3c: the dispatch this frame answers (echoed from `chat.start.attemptId`); absent from an older runner. */
  attemptId: z.string().max(80).optional(),
});
export const CommandResultSchema = msg('command.result', {
  commandId: z.string(),
  ok: z.boolean(),
  result: z.unknown().optional(),
  error: z.string().optional(),
});
/** Asks the server for a new runner token (`aom-runner rotate-token`); the old one stays valid until the new one connects. */
export const TokenRotateSchema = msg('token.rotate', {});
export const MAX_VAULT_NOTE_COUNT = 1000;
export const VaultStatusSchema = msg('vault.status', {
  vaultId: z.string(),
  lastPullAt: z.iso.datetime().nullable(),
  lastPushAt: z.iso.datetime().nullable(),
  error: z.string().optional(),
  /** Additive: where the clone lives on the workstation (also reported by `hello.vaults`). */
  localPath: z.string().optional(),
  /** Additive: how many notes the vault holds (Markdown files the user wrote; generated files left out), counted up to MAX_VAULT_NOTE_COUNT. Absent from older runners. */
  noteCount: z.number().int().nonnegative().optional(),
});
/**
 * A deploy run reached a stage on the workstation (docs/design/ceo-front-door.md 9.5). Best effort and not acked: the
 * terminal answer is the durable `command.result` of `deploy.exec`.
 */
export const DeployProgressSchema = msg('deploy.progress', {
  runId: z.uuid(),
  phase: z.enum(['started', 'health', 'smoke']),
  detail: z.string().max(300).optional(),
});
/**
 * A CI run left the runner's CI queue and starts now (`ci-run-started:1`). Best effort and not acked: the terminal
 * answer is the durable `command.result` of `ci.run`.
 */
export const CiProgressSchema = msg('ci.progress', { runId: z.uuid(), phase: z.enum(['started']) });
/**
 * A post-merge unit run waited for an idle workstation and starts now (`started`), or, after it started, an idle wait
 * between steps begins (`waiting`) or ends (`resumed`; only to a server announcing `post-merge-progress:2`). Best effort,
 * not acked.
 */
export const PostMergeProgressSchema = msg('postmerge.progress', {
  runId: z.uuid(),
  phase: z.enum(['started', 'waiting', 'resumed']),
});
/** An agent's test run waits in the merge-check queue (place) or runs (best effort, not acked). */
export const TestRunProgressSchema = msg('testrun.progress', {
  runId: z.uuid(),
  state: z.enum(['queued', 'running']),
  position: z.number().int().min(0).nullable(),
});
/** The merge-check service started a queued job (best effort, not acked). */
export const MergeCheckProgressSchema = msg('mergecheck.progress', MergeCheckProgressPayloadSchema.shape);
/** A regression suite job started, planned its batches, or began or finished one (best effort, not acked). */
export const SuiteJobProgressSchema = msg('suite.progress', SuiteJobProgressPayloadSchema.shape);
export const VaultConflictSchema = msg('vault.conflict', { vaultId: z.string(), files: z.array(z.string()) });
/** 1.10.0 (R18-S, R22): the items held for a local approval right now (replaces the previous list; not acked). */
export const ApprovalsHeldSchema = msg('approvals.held', ApprovalsHeldPayloadSchema.shape);
/**
 * UAT 1.10.0 finding 3: the person at the workstation chose whether its DevOps helpers may install tools (the installer's
 * screen, `guildwise-runner devops install on|off`, or Approvals on this computer). The runner sends its local choice on
 * every welcome and whenever it changes; the server sets the workstation's "Install packages and tools" switch to it and
 * resumes DevOps requests that waited for it. Not acked: the next welcome sends it again.
 */
export const DevopsInstallLocalSchema = msg('devops.install.local', { on: z.boolean() });
/**
 * GWP-462: the person at the workstation chose a non-Claude backend in the installer (`guildwise-runner backend set
 * gateway --request-override`). The server turns the workstation's "run every agent on" switch on for it, only when no
 * switch is set yet; a request id it already applied is ignored. No secret: ids only. Not acked.
 */
export const WorkstationOverrideLocalSchema = msg('workstation.override.local', {
  override: WorkstationModelOverrideSchema,
  requestId: z.string().min(1).max(64),
});
/**
 * The Owner's first answer to "How involved do you want to be?", given at a computer (the desktop app or the terminal
 * installer) and relayed by its runner. The server applies it only while nobody has chosen, and only from an active
 * computer serving the organization whose user is the Owner; the answer is `involvement.choice.result`.
 */
export const InvolvementChoiceSchema = msg('involvement.choice', {
  choiceId: z.uuid(),
  orgId: z.uuid(),
  level: InvolvementLevel,
  kinds: z.partialRecord(InvolvementKind, SwitchValue).optional(),
  goWithRecommendations: z.boolean().optional(),
});
export const InvolvementChoiceResultSchema = msg('involvement.choice.result', {
  choiceId: z.uuid(),
  applied: z.boolean(),
  level: InvolvementLevel,
});
/** Announced in `welcome.features` by a server that accepts `involvement.choice`. A runner sends it to no other. */
export const INVOLVEMENT_CHOICE_FEATURE = 'involvement-choice:1';
/**
 * A20: the DevOps preconditions of this workstation as the runner reads them now: the (organisation, DevOps engineer)
 * pairs that hold the grant and, per runtime, why the DevOps box cannot start here (null: it can). Sent on welcome and
 * whenever it changes; the server resumes parked DevOps work from it. Not acked.
 */
export const DevopsStateSchema = msg('devops.state', {
  grants: z.array(z.object({ orgId: z.uuid(), agentId: z.uuid() })).max(500),
  boxes: z.array(z.object({ runtime: z.string().max(40), missing: z.string().max(300).nullable() })).max(20),
});
/** A6: the twelve safety settings and the preset of this computer, sent on welcome and when they change. Not acked. */
export const SafetyStateMsgSchema = msg('safety.state', SafetyStatePayloadSchema.shape);
/** Free space on the runner's drive and whether it holds new shifts (`disk-guard:1`; only to a server with the feature). */
export const DiskStatusSchema = msg('disk.status', DiskStatusPayloadSchema.shape);
/** 1.10.0 (R30): a deploy's package step produced the artefact to sign for a target (acked). */
export const ReleaseArtefactPreparedSchema = msg(
  'release.artefact.prepared',
  ReleaseArtefactPreparedPayloadSchema.shape,
);

// ----------------------------------------------------------------- server -> runner

export const WelcomeSchema = msg('welcome', {
  workstationId: z.uuid(),
  serverTime: z.iso.datetime(),
  heartbeatSec: z.number().int().positive().default(HEARTBEAT_SEC),
  limits: z.object({
    /** What the server enforces: the owner's setting (or the runner's own value) capped by the platform. */
    maxConcurrentShifts: z.number().int().positive(),
    /**
     * Additive: the owner's setting (null: none). When present (not undefined) a runner that announced
     * `shift-limit:1` uses `maxConcurrentShifts` as is, ignoring its own config value, and keeps it across restarts.
     */
    shiftLimit: ShiftLimitSettingSchema.optional(),
    /** Additive: where `maxConcurrentShifts` comes from (`ShiftLimitSource`, a string on the wire). */
    source: WireShiftLimitSourceSchema.optional(),
  }),
  /** Additive, safe mode: the runner version this workstation is pinned to (absent or null: none). */
  runnerPin: z
    .object({ version: z.string().max(40) })
    .nullable()
    .optional(),
  /** Additive: what this server understands beyond the base protocol (`CHAT_ACTIVITY_FEATURE`). */
  features: z.array(z.string()).optional(),
  /** Additive (`disk-guard:1`): the owner's disk limits for this workstation (absent: an older server). */
  diskLimits: DiskLimitsWireSchema.optional(),
  /**
   * 1.10.0 (R21, R27): "Only signed runners" is on here. The runner caches it and then refuses to start when its user is
   * root-equivalent, whatever its local `startupRefusal` says (the server may narrow, never widen).
   */
  requireSignedRunners: z.boolean().optional(),
  /** easy-runner-setup: names for the installer's one screen (organisations, DevOps helpers, repositories); never a grant. */
  setupOffers: SetupOffersWireSchema.optional().catch(undefined),
});
export const ShiftStartSchema = msg('shift.start', {
  shiftId: z.uuid(),
  claimId: z.uuid(),
  kind: z.enum(['card', 'question', 'devops', 'ba_task', 'ceo', 'release_prep', 'consult']),
  /** The Claude account this shift runs on; absent = 'main'. Only sent to runners with CLAUDE_ACCOUNTS_CAPABILITY. */
  account: z.object({ key: AccountKeySchema }).optional(),
  agent: AgentRuntimeSpecSchema,
  brief: ShiftBriefSchema,
  worktree: WorktreeSpecSchema.nullable(),
  prepare: z.object({
    rebase: z.boolean(),
    /**
     * Merge the latest main branch first: before the card's worktree is created the runner merges `origin/<main>` into the
     * working branch and pushes it (falling back to the card branch on a conflict or a protected working branch).
     */
    syncMain: z.object({ mainBranch: z.string().optional(), workingBranch: z.string() }).optional(),
    /**
     * Before a build shift the runner may bring the card branch up to date with origin's `workingBranch`: a merge, made
     * outside the box, only when the branch does not contain origin's tip. Ignored by older runners; a runner never moves
     * the branch this way without it. What it did is in `shift.started.branchUpdate`.
     */
    updateBranch: z.object({ workingBranch: z.string() }).optional(),
    /**
     * `aom git update-branch` in this shift: the builder may bring the card branch up to date with origin's
     * `workingBranch` during the shift (by the runner, outside the box). Absent (an older server): the command is not
     * available and the instructions do not name it. Ignored by older runners. `refused`: the command answers with the
     * reason (`stacked`, `reviewed`, `stage`; any other value is refused too, with a generic message).
     */
    updateBranchCommand: z
      .object({ workingBranch: z.string().max(250), refused: z.string().max(40).optional() })
      .optional(),
    /**
     * A later upload of game files this card brings in (docs/investigations/APP-19 §3.2): at a build shift the runner
     * builds the upload commit on `parentSha` and merges it into the card branch. Ignored by older runners.
     */
    gameFiles: GameFilesPrepareSchema.optional(),
    /** lean team: the commit the owner approved; the runner reports the paths changed since it in `shift.started.approvalDiff`. */
    approvalDiffFrom: z
      .string()
      .regex(/^[0-9a-f]{7,64}$/)
      .optional(),
    /** lean team: the reviewed and tested commits; the runner reports the paths changed since each in `shift.started.verdictDiffs`. */
    verdictDiffFrom: z
      .array(z.string().regex(/^[0-9a-f]{7,64}$/))
      .max(3)
      .optional(),
  }),
  /** The organization the shift belongs to (the runner resolves the organization source folder with it). */
  orgId: z.uuid().optional(),
  maxShiftMinutes: z.number().int().positive(),
  /** M3: for `kind: 'devops'` the request being worked (the brief then carries a placeholder card). */
  devops: DevopsShiftSchema.optional(),
  /** M7: for `kind: 'question'` the desk item to answer or escalate (the brief then carries the card in question). */
  question: QuestionShiftSchema.optional(),
  /** GWP-614: for `kind: 'consult'` the consultation to answer (read-only; the brief carries the subject or a placeholder card). */
  consultation: ConsultShiftSchema.optional(),
  /** Phases: for `kind: 'ba_task'` the background task (phase report, follow-up briefs, ...); the brief carries a placeholder card. */
  baTask: BaTaskShiftSchema.optional(),
  /** Release prep: for `kind: 'release_prep'` the prep task (a new video script, ...); the brief carries a placeholder card. */
  releasePrep: ReleasePrepShiftSchema.optional(),
  /** The CEO agent's wake or daily review (no card, no worktree); the brief carries a placeholder card. */
  ceo: CeoShiftSchema.optional(),
  /** A CEO shift: where the organization graph is (`aom ceo route`). Absent: none. */
  orgGraph: OrgGraphScopeSchema.optional(),
  /** M3: the card's vault (its project vault or the organization vault); the runner reads only this vault and passes only it as `--add-dir`. */
  vault: ShiftVaultSchema.nullable().optional(),
  /**
   * Card shifts: every vault the card may read, read-only (the organization vault and the project vault, each only when it
   * exists and this workstation's user receives it). `vault` stays the one vault writes go to. Absent (an older server):
   * the runner reads `[vault]`.
   */
  vaults: z.array(ShiftVaultSchema).max(4).optional(),
  /** The project's code graph (`arm: 'off'`: the measurement holdout, nothing is offered). Absent: none yet. */
  graph: GraphScopeSchema.optional(),
  /** The project's reference repositories: read-only for this shift when the workstation has a clone. */
  readRepos: z.array(ReadRepoSchema).optional(),
  localReadRepos: z.array(LocalReadRepoSchema).optional(),
  /** Plugin MCP servers the project's Owner granted (names only); a card shift gets the ones its role may call. */
  mcpServers: z.array(z.string()).optional(),
  /** The project's "Commit as" setting, used for every commit of this shift (absent: the clone's or the workstation's git identity). */
  commitAs: CommitAsSchema.nullable().optional(),
  /** The project's post-as plan per repository; absent when the project has no app selected. */
  postAs: PostAsPlanSchema.optional(),
  /** The project's GitHub App for GitHub issue reads in this shift (`aom source read`); absent when none is selected. */
  trackerApp: TrackerAppSchema.optional(),
  /**
   * Continue this Claude Code session (the agent's own earlier session on this card, group or question) instead of
   * starting cold. The runner refuses it and starts fresh when the stored session is over 120K context tokens, over
   * 4 hours old, belongs to another agent or is unknown here; `shift.session.resume` says which happened.
   */
  resumeSessionId: z.string().optional(),
  /** Lean Team v3: the first message of a resumed session (the answer to its question, or the review findings). */
  resumeMessage: z.string().max(40_000).optional(),
  /**
   * The project's local test services (loopback host:port), sent only for builder, reviewer and tester card shifts. The
   * runner opens exactly these ports in the sandbox. Absent: none (an older runner ignores the field and opens nothing).
   */
  testServices: z.array(LocalTestServiceSchema).optional(),
  /** R3b: the playbooks this agent was granted (`aom playbook run`); absent or empty: none. The server checks the grant again. */
  playbookGrants: z.array(z.string().max(130)).max(40).optional(),
  /** R3b: the delegation targets this agent was granted (absent or empty: it may not delegate). The server checks every call again. */
  delegation: DelegationSpecSchema.optional(),
});
export const ShiftStopSchema = msg('shift.stop', { shiftId: z.uuid(), reason: ShiftStopReasonSchema });
/** "Stop the running command": the runner kills the commands the agent runs (its tool process trees); the shift goes on. */
export const ShiftKillToolsSchema = msg('shift.kill_tools', { shiftId: z.uuid() });
export const ShiftReportResultSchema = msg('shift.report.result', {
  reportId: z.uuid(),
  accepted: z.boolean(),
  error: z.string().optional(),
  /** A stable reason code of a refusal (for example `verdict_head_missing`). */
  code: z.string().optional(),
  /** Shown to the agent on acceptance (e.g. what happened to its question). */
  message: z.string().optional(),
  /** Ledger entries that matched a question (duplicate check). */
  matches: z.array(LedgerMatchSchema).optional(),
  /** Accepted, but not terminal: the shift carries on (a builder's test question under "Test without an environment"). */
  continueShift: z.boolean().optional(),
});
export const RpcResponseSchema = msg('rpc.response', {
  rpcId: z.string(),
  ok: z.boolean(),
  result: z.unknown().optional(),
  error: z.string().optional(),
});
/** The subset of `worktrees.query.paths` that belongs to a live card (not finalized, cancelled or unknown). */
export const WorktreesLiveSchema = msg('worktrees.live', {
  queryId: z.string(),
  live: z.array(z.string()),
});
export const ChatStartSchema = msg('chat.start', {
  chatId: z.string(),
  threadId: z.uuid(),
  agent: AgentRuntimeSpecSchema,
  message: z.string(),
  resumeSessionId: z.string().optional(),
  context: ChatContextSchema,
  /**
   * The CEO's full-power profile (docs/design/ceo-front-door.md section 3.3): the SERVER sets it, only for a CEO chat turn the
   * Owner sent (`owner`) or an Owner-authorized standing order (`order`). The runner honours it only for `agent.roleKey ===
   * 'ceo'` and only with its local opt-in (`aom-runner ceo full-power on`); otherwise it runs the restricted profile and
   * reports `chat.done.degraded`.
   */
  ceoMode: z.enum(['owner', 'order']).optional(),
  /**
   * runner-authority-fixes T10: the workstation's DevOps access switches, sent with a DevOps engineer's chat so its guard
   * enforces them as in its shifts. Absent (an older server): every switch counts as off, so a blocked command asks.
   */
  devopsAccess: DevOpsAccessSchema.optional(),
  /** The fixed working directory of the CEO session (`--resume` keys sessions by it); absent: the Owner's home directory. */
  cwd: z.string().optional(),
  /** Extra working directories (`aom ceo dir add`). */
  addDirs: z.array(z.string()).optional(),
  /** The message waited in the queue since this time (the reply says how long). */
  queuedAt: z.iso.datetime().optional(),
  /**
   * Guildwise context put before the user's message (fenced): the first turn of a session carries the full dynamic context
   * (corrections first, rules, preferences, tasks), later turns a short delta. `handover` starts a new session with a summary.
   */
  briefDelta: z.string().optional(),
  /**
   * Sent with a turn that asks to resume (`resumeSessionId`): the full first-turn context (rules, corrections, open tasks,
   * Desk list, handover). The runner uses it instead of `briefDelta` when that session is not on this workstation, so a new
   * session never starts with only the short delta.
   */
  briefFresh: z.string().optional(),
  /**
   * The conversation so far (oldest first, without the message this turn answers), rendered by `renderConversationHistory`
   * with its trim rule. The runner puts it before the message only when it starts a new session (no `resumeSessionId`, or
   * that session is not on this workstation); a resumed session already has it.
   */
  history: z.string().max(200_000).optional(),
  /** Order turns: the authorization the runner checks again (mark and hash) before it starts. */
  order: CeoOrderSpecSchema.optional(),
  /**
   * A turn of a discovery or boardroom session (only sent to a runner that announced `SESSION_TURNS_CAPABILITY`): the
   * runner writes the persona's instructions, runs the headless call read-only and answers with the usual `chat.*`
   * frames (`chatId` is the turn id). An older runner would run it as a plain chat.
   */
  session: SessionTurnSpecSchema.optional(),
  /** R3b: the playbooks this agent was granted (`aom playbook run`); absent or empty: none. The server checks the grant again. */
  playbookGrants: z.array(z.string().max(130)).max(40).optional(),
  /** R3b: the delegation targets of this chat's agent (an agent chat); a session turn carries its own in `session.delegation`. */
  delegation: DelegationSpecSchema.optional(),
  /**
   * R3c: the id of this dispatch of a session turn. The runner echoes it in `chat.delta`, `chat.activity`, `chat.done`,
   * `chat.error` and in the verbs of the turn (`rpc.request`), so the server can tell a late frame of an earlier dispatch from
   * the current one. A dispatch of the same turn that finds it still running here only changes the id the frames carry.
   */
  attemptId: z.string().max(80).optional(),
  /** The account of the project this chat's card belongs to (absent: main). Only sent to a runner announcing `chat-accounts:1`. */
  account: z.object({ key: AccountKeySchema }).optional(),
  /**
   * An @mention that may work (docs: owner decision 2026-10-25): the agent's permissions are the ones the commenter may grant
   * (edit, shell), and the chat works in the card's working folder instead of only reading it. Only sent to a runner announcing
   * `mention-work:1`; the runner works only when the permissions also hold edit or shell.
   */
  mentionWork: z.boolean().optional(),
});
export const TokenRotatedSchema = msg('token.rotated', { token: z.string().min(1) });
/** A browser started (or stopped) following the logs of a run environment: the runner sends `run.log` only meanwhile. */
export const RunFollowSchema = msg('run.follow', { envId: z.uuid(), follow: z.boolean() });
/**
 * Owner-only copy addresses: the server asks the runner for one pipe to a copy's port. The runner checks that the
 * environment is live and the port is its own, then dials back `/api/runner/copy-dial/<dialId>` (not through the queue:
 * a dial that nobody answers in seconds is dropped, never sent again).
 */
export const CopyDialSchema = msg('copy.dial', {
  dialId: z.uuid(),
  envId: z.uuid(),
  port: z.number().int().min(1).max(65535),
});
/** The runner would not or could not open the pipe. */
export const CopyDialFailedSchema = msg('copy.dial.failed', {
  dialId: z.uuid(),
  reason: z.enum(['not_live', 'port_refused', 'connect_failed']),
});
export const ChatCancelSchema = msg('chat.cancel', { chatId: z.string() });
export const CommandSchema = msg('command', {
  commandId: z.string(),
  command: RunnerCommandNameSchema,
  payload: z.record(z.string(), z.unknown()),
});
/** Either direction. */
/** Where a repository's working branch stands against origin (periodic check, or after "Sync now"). */
export const RepoSyncStatusMsgSchema = msg('repo.sync_status', { status: RepoSyncStatusSchema });
export const AckSchema = msg('ack', { ackOf: z.string().min(1) });

// ---------------------------------------------------------------- inbound webhook relay
// None of these is acked: a relayed request that is not answered in time is worthless, and the provider retries.

/** Runner to server: the full set of relay integrations this runner serves (replaces the previous set). */
export const RelayServeSchema = msg('relay.serve', {
  integrations: z.array(z.object({ integrationId: z.uuid(), kind: RelayKindSchema })).max(100),
});
/** Server to runner: which of the announced integrations were accepted. */
export const RelayServeResultSchema = msg('relay.serve.result', {
  accepted: z.array(z.uuid()),
  refused: z.array(
    z.object({
      integrationId: z.uuid(),
      reason: z.enum(['unknown', 'revoked', 'kind_mismatch', 'not_allowed', 'not_business']),
    }),
  ),
});
/** Server to runner: one provider request, raw. `body` is the exact bytes as base64; `query` is never parsed. */
export const RelayRequestSchema = msg('relay.request', {
  requestId: z.uuid(),
  integrationId: z.uuid(),
  kind: RelayKindSchema,
  method: z.enum(['GET', 'POST']),
  query: z.string().max(8192),
  headers: z.array(z.tuple([z.string().max(200), z.string().max(8192)])).max(200),
  body: z.base64().max(Math.ceil(RELAY_BODY_HARD_MAX_BYTES / 3) * 4),
  /** Milliseconds the runner has left before the server answers 504. */
  deadlineMs: z.number().int().positive(),
});
/** Runner to server: what to answer the provider. */
export const RelayResponseSchema = msg('relay.response', {
  requestId: z.uuid(),
  status: z.number().int().min(200).max(599),
  headers: z.record(z.string().max(40), z.string().max(1000)).optional(),
  body: z
    .base64()
    .max(Math.ceil(RELAY_RESPONSE_MAX_BYTES / 3) * 4)
    .optional(),
});

/**
 * Runner to server: a git host delivery arrived at a `github_webhook` integration. Only a wake-up: the server maps the
 * repository name to its own configured repositories and lists their pull requests now; it never trusts the delivery's
 * content (no number, head or range is taken from it).
 */
export const RelayForgeHintSchema = msg('relay.forge_hint', {
  integrationId: z.uuid(),
  provider: z.literal('github'),
  event: z.enum(['pull_request', 'push', 'ping']),
  /** `owner/name` exactly as the delivery says. */
  repo: z.string().regex(/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/),
  /** push only: the branch (refs/heads/ stripped). */
  branch: z.string().min(1).max(255).optional(),
  deliveryId: z.string().max(80).optional(),
});

// ---------------------------------------------------------------- deploy commit probe
/**
 * Server to runner: read a commit of a deploy repository from the clone on this workstation. Live and in memory (nothing
 * is queued): the preview of a deploy must not enqueue a command.
 */
export const RepoCommitProbeSchema = msg('repo.commit.probe', {
  requestId: z.uuid(),
  remoteUrlNormalized: z.string().max(500),
  branch: z.string().max(250).nullable(),
  /** Absent: the tip of origin/<branch>. Given: this commit (full or abbreviated). */
  sha: z
    .string()
    .regex(/^[0-9a-f]{7,64}$/)
    .optional(),
  /** Also answer the submodule commits this commit pins (`deploy-commit-probe:2`). */
  submodules: z.boolean().optional(),
  deadlineMs: z.number().int().positive(),
});
export const RepoCommitProbeResultSchema = msg('repo.commit.probe.result', {
  requestId: z.uuid(),
  ok: z.boolean(),
  sha: z
    .string()
    .regex(/^[0-9a-f]{40,64}$/)
    .optional(),
  shortSha: z.string().max(64).optional(),
  subject: z.string().max(300).optional(),
  author: z.string().max(200).optional(),
  committedAt: z.string().max(40).optional(),
  /** With `submodules`: the gitlinks of the commit joined with its `.gitmodules` (the commit each submodule pins). */
  submodules: z
    .array(
      z.object({
        path: z.string().max(500),
        remoteUrlNormalized: z.string().max(500),
        commit: z.string().regex(/^[0-9a-f]{40,64}$/),
      }),
    )
    .max(50)
    .optional(),
  error: z.enum(['no_clone', 'no_branch', 'fetch_failed', 'not_found', 'ambiguous', 'timeout']).optional(),
  message: z.string().max(500).optional(),
});

// ---------------------------------------------------------------- CI source read (import of CI checks)
const CiRelPath = z
  .string()
  .min(1)
  .max(200)
  .refine((p) => !p.startsWith('/') && !p.includes('\0') && !p.split('/').includes('..'), {
    message: 'a path inside the repository',
  });
/**
 * Server to runner: read a repository's CI configuration files at the tip of origin/<branch>, read-only (fetch, ls-tree and
 * cat-file; never a checkout). Live and in memory: an import is a proposal and must not enqueue or store anything.
 */
export const RepoCiReadSchema = msg('repo.ci.read', {
  requestId: z.uuid(),
  remoteUrlNormalized: z.string().max(500),
  branch: z.string().max(250),
  dirs: z
    .array(
      z.object({
        path: CiRelPath,
        extensions: z
          .array(z.string().regex(/^\.[a-z0-9]{1,10}$/))
          .min(1)
          .max(5),
      }),
    )
    .max(5),
  files: z.array(CiRelPath).max(10),
  deadlineMs: z.number().int().positive(),
});
export const CI_READ_MAX_FILE_BYTES = 262_144;
export const CI_READ_MAX_FILES = 40;
export const CI_READ_MAX_TOTAL_BYTES = 2 * 1024 * 1024;
export const RepoCiReadResultSchema = msg('repo.ci.read.result', {
  requestId: z.uuid(),
  ok: z.boolean(),
  sha: z
    .string()
    .regex(/^[0-9a-f]{40,64}$/)
    .optional(),
  files: z
    .array(z.object({ path: z.string().max(300), text: z.string().max(CI_READ_MAX_FILE_BYTES) }))
    .max(CI_READ_MAX_FILES)
    .optional(),
  skipped: z
    .array(
      z.object({ path: z.string().max(300), reason: z.enum(['symlink', 'too_large', 'binary', 'limit']) }),
    )
    .max(100)
    .optional(),
  error: z.enum(['no_clone', 'no_branch', 'fetch_failed', 'timeout']).optional(),
  message: z.string().max(500).optional(),
});
export type RepoCiRead = z.infer<typeof RepoCiReadSchema>;
export type RepoCiReadResult = z.infer<typeof RepoCiReadResultSchema>;

// ---------------------------------------------------------------- CI log fetch (full log of one CI job)
/**
 * Server to runner: the full masked log of job `job` of CI run `runId`, read from this workstation's own CI log folder.
 * Live and in memory, never queued. It names the run and the job only: never a path.
 */
export const CiLogFetchSchema = msg('ci.log.fetch', {
  requestId: z.uuid(),
  runId: z.uuid(),
  /** The job's index in the run (CiRunResult.jobs order). */
  job: z.number().int().min(0).max(19),
  deadlineMs: z.number().int().positive(),
});
export const CiLogFetchResultSchema = msg('ci.log.fetch.result', {
  requestId: z.uuid(),
  ok: z.boolean(),
  /** Masked (secrets redacted, ANSI stripped); the END of the log when truncated. */
  text: z.string().max(CI_LOG_FETCH_MAX_BYTES).optional(),
  /** Size of the log file on the workstation, in bytes. */
  totalBytes: z.number().int().nonnegative().optional(),
  truncated: z.boolean().optional(),
  error: z.enum(['not_found', 'unreadable']).optional(),
  message: z.string().max(500).optional(),
});
export type CiLogFetch = z.infer<typeof CiLogFetchSchema>;
export type CiLogFetchResult = z.infer<typeof CiLogFetchResultSchema>;

// ---------------------------------------------------------------- storage connections
// The write relay: the server streams a public upload to the runner in credit-windowed chunks and keeps nothing.
// None of the write frames is acked (a transfer has one deadline); `storage.report` and `storage.auth` are.

/** Runner to server: the health of the connections it holds. */
export const StorageReportSchema = msg('storage.report', {
  connections: z.array(StorageHealthReportSchema).max(100),
});
/** Runner to server: progress of a sign-in (device flow) on the workstation. Never a token. */
export const StorageAuthSchema = msg('storage.auth', {
  sessionId: z.string().min(1).max(64),
  connectionId: z.uuid(),
  state: z.enum(['awaiting_user', 'done', 'failed', 'expired', 'cancelled']),
  prompt: StorageDevicePromptSchema.optional(),
  error: StorageWriteErrorSchema.optional(),
});
export const StorageWriteOpenSchema = msg('storage.write.open', {
  transferId: z.uuid(),
  connectionId: z.uuid(),
  folder: z.string().max(400),
  name: z.string().max(200),
  vars: z.record(z.string().max(40), z.string().max(300)),
  ext: z.string().max(12).optional(),
  contentType: z.string().max(200),
  size: z.number().int().nonnegative(),
  deadlineMs: z.number().int().positive(),
  /** Set on every write that belongs to a public form submission (files and answers documents). */
  submission: z.object({ orgId: z.uuid(), formId: z.uuid(), submissionId: z.uuid() }).optional(),
  /** Set only on a public form file answer: the runner scans it when its upload scan setting is on. */
  scan: z.object({ field: z.string().max(100), fileName: z.string().max(300) }).optional(),
  /** Set only on the answers HTML of a public form submission: the runner also writes a PDF made from it. */
  derive: z.object({ pdf: z.literal(true) }).optional(),
});
export const StorageWriteChunkSchema = msg('storage.write.chunk', {
  transferId: z.uuid(),
  seq: z.number().int().nonnegative(),
  data: z.base64().max(Math.ceil(STORAGE_CHUNK_BYTES / 3) * 4 + 4),
});
export const StorageWriteEndSchema = msg('storage.write.end', {
  transferId: z.uuid(),
  chunks: z.number().int().nonnegative(),
  size: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});
export const StorageWriteAbortSchema = msg('storage.write.abort', {
  transferId: z.uuid(),
  reason: z.enum(['timeout', 'client_gone', 'too_large', 'shutdown']),
});
export const StorageWriteCreditSchema = msg('storage.write.credit', {
  transferId: z.uuid(),
  upTo: z.number().int().positive(),
});
export const StorageWriteResultSchema = msg('storage.write.result', {
  transferId: z.uuid(),
  ok: z.boolean(),
  reference: StorageReferenceSchema.optional(),
  error: StorageWriteErrorSchema.optional(),
  /** What the runner made from the written file (the PDF copy of the answers HTML). Absent on an old runner. */
  derived: z
    .object({
      pdf: z.discriminatedUnion('ok', [
        z.object({ ok: z.literal(true), reference: StorageReferenceSchema }),
        z.object({
          ok: z.literal(false),
          code: z.enum(['pdf_unavailable', 'pdf_failed', 'pdf_timeout', 'pdf_write_failed']),
        }),
      ]),
    })
    .optional(),
});
/** Server to runner: remove one file the server wrote earlier (cleanup of an expired form submission). */
export const StorageDeleteSchema = msg('storage.delete', {
  requestId: z.uuid(),
  connectionId: z.uuid(),
  path: z.string().min(1).max(1024),
  providerId: z.string().max(300).optional(),
  /** Logging and the runner's journal only. */
  submissionId: z.uuid().optional(),
});
export const StorageDeleteResultSchema = msg('storage.delete.result', {
  requestId: z.uuid(),
  ok: z.boolean(),
  result: z.enum(['deleted', 'not_found']).optional(),
  error: StorageWriteErrorSchema.optional(),
});

// The read relay (a mirror of the write relay): the runner reads one stored file, verifies its size and sha256 (and scans
// it when its scanner is on) before the first byte, then streams it in credit-windowed chunks. None of it is acked.

/** Server to runner: read one file the server wrote earlier. */
export const StorageReadOpenSchema = msg('storage.read.open', {
  transferId: z.uuid(),
  connectionId: z.uuid(),
  path: z.string().min(1).max(1024),
  providerId: z.string().max(300).optional(),
  size: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  maxBytes: z.number().int().positive(),
  purpose: z.enum(STORAGE_READ_PURPOSES),
  deadlineMs: z.number().int().positive(),
});
export const StorageReadCreditSchema = msg('storage.read.credit', {
  transferId: z.uuid(),
  upTo: z.number().int().positive(),
});
export const StorageReadAbortSchema = msg('storage.read.abort', {
  transferId: z.uuid(),
  reason: z.enum(['client_gone', 'timeout', 'changed', 'shutdown']),
});
/** Runner to server: the file is verified (and scanned when the scanner is on); chunks follow within credit. */
export const StorageReadMetaSchema = msg('storage.read.meta', {
  transferId: z.uuid(),
  size: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  scan: z.enum(['clean', 'not_scanned']),
});
export const StorageReadChunkSchema = msg('storage.read.chunk', {
  transferId: z.uuid(),
  seq: z.number().int().nonnegative(),
  data: z.base64().max(Math.ceil(STORAGE_CHUNK_BYTES / 3) * 4 + 4),
});
export const StorageReadEndSchema = msg('storage.read.end', {
  transferId: z.uuid(),
  chunks: z.number().int().nonnegative(),
  size: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});
/** Runner to server: the read failed (before or after the meta). */
export const StorageReadResultSchema = msg('storage.read.result', {
  transferId: z.uuid(),
  ok: z.literal(false),
  error: StorageWriteErrorSchema,
});

// ---------------------------------------------------------------- direct uploads (GWP-147)
// The runner issues a short-lived upload grant for a OneDrive, Google Drive or S3 destination; the public browser uploads
// to the provider and the runner verifies the staged object. None of these frames is acked. The grant URL is a secret.

const GRANT_HEADERS = ['content-type', 'if-none-match', 'x-amz-checksum-sha256'] as const;
export const StorageGrantOpenSchema = msg('storage.grant.open', {
  grantId: z.uuid(),
  connectionId: z.uuid(),
  folder: z.string().max(400),
  name: z.string().max(200),
  vars: z.record(z.string().max(40), z.string().max(300)),
  ext: z.string().max(12).optional(),
  contentType: z.string().max(200),
  size: z.number().int().positive(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  accepted: z.array(z.string().max(12)).max(60),
  pageOrigin: z.string().max(200),
  ttlMs: z.number().int().positive(),
  submission: z.object({ orgId: z.uuid(), formId: z.uuid(), submissionId: z.uuid() }),
  scan: z.object({ field: z.string().max(100), fileName: z.string().max(300) }),
});
export const StorageGrantStatusSchema = msg('storage.grant.status', { grantId: z.uuid() });
export const StorageGrantFinishSchema = msg('storage.grant.finish', {
  grantId: z.uuid(),
  size: z.number().int().positive(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  providerId: z.string().max(300).optional(),
  etag: z.string().max(300).optional(),
});
export const StorageGrantCancelSchema = msg('storage.grant.cancel', {
  grantId: z.uuid(),
  reason: z.enum(['client_gone', 'expired', 'retry', 'blocked', 'shutdown']),
});
export const StorageGrantResultSchema = msg('storage.grant.result', {
  grantId: z.uuid(),
  ok: z.boolean(),
  grant: z
    .object({
      provider: z.enum(['onedrive', 'google_drive', 's3']),
      method: z.literal('PUT'),
      url: z
        .string()
        .max(4096)
        .refine((u) => {
          try {
            return new URL(u).protocol === 'https:';
          } catch {
            return false;
          }
        }),
      headers: z
        .partialRecord(z.enum(GRANT_HEADERS), z.string().max(300))
        .refine((h) => Object.keys(h).length <= 8),
      chunkBytes: z.number().int().positive().nullable(),
      expiresAt: z.number().int().positive(),
    })
    .optional(),
  error: StorageWriteErrorSchema.optional(),
});
export const StorageGrantOffsetSchema = msg('storage.grant.offset', {
  grantId: z.uuid(),
  offset: z.number().int().nonnegative().nullable(),
});
export const StorageGrantVerifiedSchema = msg('storage.grant.verified', {
  grantId: z.uuid(),
  ok: z.boolean(),
  reference: StorageReferenceSchema.optional(),
  error: StorageWriteErrorSchema.optional(),
});
export const StorageDirectReportSchema = msg('storage.direct.report', {
  connections: z
    .array(
      z.object({
        connectionId: z.uuid(),
        uploadOrigin: z
          .string()
          .regex(/^https:\/\/[a-z0-9.-]+(:\d{1,5})?$/)
          .nullable(),
        reason: z.enum(DIRECT_UNAVAILABLE_REASONS).nullable(),
      }),
    )
    .max(100),
});

export const RunnerToServerSchema = z.discriminatedUnion('type', [
  HelloSchema,
  OutboxFlushedSchema,
  HeartbeatSchema,
  ReposReportSchema,
  RuntimesReportSchema,
  GitReportSchema,
  OrgFoldersReportSchema,
  McpServersReportSchema,
  ToolchainsReportSchema,
  PreflightReportMsgSchema,
  ToolRequestSchema,
  ToolAnsweredSchema,
  ToolsReportSchema,
  CapabilitiesReportSchema,
  PacksReportMsgSchema,
  ProjectCapabilitiesReportMsgSchema,
  JiraReportSchema,
  IntegrationsReportSchema,
  IntegrationSessionSchema,
  RunnerUpdateReportSchema,
  ShiftAcceptedSchema,
  ShiftRejectedSchema,
  ShiftStartedSchema,
  ShiftSessionSchema,
  RunnerErrorSchema,
  DevopsAuditSchema,
  RoleSmokeSchema,
  ShiftProgressSchema,
  ShiftReportMsgSchema,
  ShiftEndedSchema,
  RepoSyncStatusMsgSchema,
  RpcRequestSchema,
  WorktreesQuerySchema,
  RunStatusMsgSchema,
  RunLogMsgSchema,
  RunPlanSavedMsgSchemaWire,
  RunReplayFailedMsgSchemaWire,
  ChatDeltaSchema,
  ChatActivitySchema,
  ChatProfileSchema,
  RunUsageSchema,
  ChatDoneSchema,
  ChatErrorSchema,
  CommandResultSchema,
  VaultStatusSchema,
  VaultConflictSchema,
  DeployProgressSchema,
  CiProgressSchema,
  PostMergeProgressSchema,
  TestRunProgressSchema,
  MergeCheckProgressSchema,
  SuiteJobProgressSchema,
  TokenRotateSchema,
  RelayServeSchema,
  RelayResponseSchema,
  RelayForgeHintSchema,
  RepoCommitProbeResultSchema,
  RepoCiReadResultSchema,
  CiLogFetchResultSchema,
  StorageReportSchema,
  StorageAuthSchema,
  StorageWriteCreditSchema,
  StorageWriteResultSchema,
  StorageDeleteResultSchema,
  StorageReadMetaSchema,
  StorageReadChunkSchema,
  StorageReadEndSchema,
  StorageReadResultSchema,
  StorageGrantResultSchema,
  StorageGrantOffsetSchema,
  StorageGrantVerifiedSchema,
  StorageDirectReportSchema,
  ApprovalsHeldSchema,
  DevopsInstallLocalSchema,
  WorkstationOverrideLocalSchema,
  InvolvementChoiceSchema,
  DevopsStateSchema,
  SafetyStateMsgSchema,
  ReleaseArtefactPreparedSchema,
  DiskStatusSchema,
  CopyDialFailedSchema,
  AckSchema,
]);
export type RunnerToServer = z.infer<typeof RunnerToServerSchema>;

export const ServerToRunnerSchema = z.discriminatedUnion('type', [
  WelcomeSchema,
  ShiftStartSchema,
  ShiftStopSchema,
  ShiftKillToolsSchema,
  ShiftReportResultSchema,
  RpcResponseSchema,
  WorktreesLiveSchema,
  ChatStartSchema,
  ChatCancelSchema,
  CommandSchema,
  TokenRotatedSchema,
  RunFollowSchema,
  CopyDialSchema,
  RelayServeResultSchema,
  RelayRequestSchema,
  RepoCommitProbeSchema,
  RepoCiReadSchema,
  CiLogFetchSchema,
  InvolvementChoiceResultSchema,
  StorageWriteOpenSchema,
  StorageWriteChunkSchema,
  StorageWriteEndSchema,
  StorageWriteAbortSchema,
  StorageDeleteSchema,
  StorageReadOpenSchema,
  StorageReadCreditSchema,
  StorageReadAbortSchema,
  StorageGrantOpenSchema,
  StorageGrantStatusSchema,
  StorageGrantFinishSchema,
  StorageGrantCancelSchema,
  AckSchema,
]);
export type ServerToRunner = z.infer<typeof ServerToRunnerSchema>;

export type RunnerToServerType = RunnerToServer['type'];
export type ServerToRunnerType = ServerToRunner['type'];
export type RunnerToServerOf<T extends RunnerToServerType> = Extract<RunnerToServer, { type: T }>;
export type ServerToRunnerOf<T extends ServerToRunnerType> = Extract<ServerToRunner, { type: T }>;

/** Messages the receiver must `ack` (sender persists/retries until acked). `hello` is answered by `welcome`. */
export const RUNNER_ACKED_TYPES: ReadonlySet<string> = new Set<RunnerToServerType>([
  'shift.accepted',
  'shift.rejected',
  'shift.started',
  'shift.session',
  'runner.error',
  'devops.audit',
  'role.smoke',
  'shift.report',
  'shift.ended',
  'chat.done',
  'chat.error',
  'command.result',
  'vault.conflict',
  'tool.request',
  'tool.answered',
  'run.plan.saved',
  'run.replay.failed',
  'integration.session',
  'storage.report',
  'storage.auth',
  'release.artefact.prepared',
]);
export const SERVER_ACKED_TYPES: ReadonlySet<string> = new Set<ServerToRunnerType>(['shift.stop']);

export const isAckedFromRunner = (type: string): boolean => RUNNER_ACKED_TYPES.has(type);
export const isAckedFromServer = (type: string): boolean => SERVER_ACKED_TYPES.has(type);

/** Builds an envelope: `{ v, id (uuid v7), type, ts, ...payload }`. Validate with the schemas above. */
export function makeEnvelope<T extends string, P extends Record<string, unknown>>(
  type: T,
  payload: P,
  now: Date = new Date(),
  id: string = uuidv7(),
): { v: typeof PROTOCOL_VERSION; id: string; type: T; ts: string } & P {
  return { v: PROTOCOL_VERSION, id, type, ts: now.toISOString(), ...payload };
}
