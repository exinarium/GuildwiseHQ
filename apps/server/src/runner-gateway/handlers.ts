import {
  CAPABILITY_REGISTRY_FEATURE,
  CHAT_ACTIVITY_FEATURE,
  CHAT_PROFILE_FEATURE,
  DELEGATE_GRANTS_FEATURE,
  DEVOPS_PARK_FEATURE,
  DEVOPS_STATE_CAPABILITY,
  DISK_GUARD_FEATURE,
  detectedPlanChanges,
  HEARTBEAT_SEC,
  HELD_DENY_CAPABILITY,
  INVOLVEMENT_CHOICE_FEATURE,
  isDelegateServerRpc,
  LOCAL_VAULT_CAPABILITY,
  localStepText,
  MAINTENANCE_FEATURE,
  type McpCall,
  normalizeRemoteUrl,
  ORG_FACTS_CAPABILITY,
  PACK_AUTHORING_CAPABILITY,
  PACKS_CAPABILITY,
  POST_MERGE_PROGRESS_FEATURE,
  PREFLIGHT_STATES_FEATURE,
  REJECT_LIMIT_CAPABILITY,
  RELAY_FEATURE,
  RELAY_FORGE_HINT_FEATURE,
  REPAIR_FEATURE,
  ReleaseRefCleanupResultSchema,
  RUN_STATUS_ACK_FEATURE,
  RUN_USAGE_FEATURE,
  type RunnerToServer,
  type RunnerToServerOf,
  runnerInstallOf,
  SAFETY_STATE_FEATURE,
  type ServerToRunner,
  SHIFT_LIMIT_REPORT_CAPABILITY,
  SHORT_CLI_FEATURE,
  SHORT_CLI_RE,
  streamId,
  TOOL_ANSWER_FEATURE,
  TOOL_POLICY_FEATURE,
} from '@aom/shared';
import { securitySetting } from '../auth/security-settings.ts';
import { applyBootstrapStepResult } from '../bootstrap/engine.ts';
import { applyCapabilitiesReport } from '../capabilities/registry.ts';
import { ceoRpc } from '../ceo/gateway.ts';
import { applyComputerInvolvementChoice } from '../ceo/involvement-setup.ts';
import { announceRestart } from '../ceo/restart.ts';
import { endCeoShift } from '../ceo/shift.ts';
import type { ChatTerminal } from '../chat/relay.ts';
import {
  agentTestRunRequestRpc,
  agentTestRunStatusRpc,
  applyAgentTestRunProgress,
  applyAgentTestRunResult,
} from '../commands/agent-test-runs.ts';
import { clearAiPlanChoicesOnNewSignIn } from '../commands/ai-plans.ts';
import { applyAppDraftResult } from '../commands/app-drafts.ts';
import {
  appIdentityAlertEvents,
  appIdentityFailureText,
  commandProject,
} from '../commands/app-identity-alert.ts';
import { baTaskRpc, endBaTaskShift } from '../commands/ba-tasks.ts';
import { addBacklogSuggestionRpc } from '../commands/backlog.ts';
import { attachmentRpc } from '../commands/card-attachments.ts';
import { cardDependRpc, cardFactsRpc } from '../commands/card-facts.ts';
import { cardBriefRpc, cardGroupRpc } from '../commands/card-group.ts';
import { syncClaudeAccountNotices } from '../commands/claude-account-notices.ts';
import { applyAccountEnsureResult, queueMissingAccountEnsures } from '../commands/claude-accounts.ts';
import { cardMessage, SYSTEM_ACTOR, userScope } from '../commands/common.ts';
import { applyRebuildResult } from '../commands/dependency-decisions.ts';
import { designRpc } from '../commands/design-rpc.ts';
import {
  alignDevopsRuntime,
  applyLocalInstallChoice,
  createDevOpsRequestIn,
  endDevopsShift,
  parseRequestedRepair,
} from '../commands/devops.ts';
import { devopsCardRpc } from '../commands/devops-card.ts';
import { applyAdaRepairResult } from '../commands/devops-follow.ts';
import { parkedStepKeys, resumeFromState } from '../commands/devops-park.ts';
import { docFileBeginRpc, failDocumentUpload } from '../commands/document-filing.ts';
import { outboundDraftRpc } from '../commands/drafts.ts';
import { cardE2eChangeRpc } from '../commands/e2e-changes.ts';
import { environmentGateRefusal, environmentProblemGate, problemOfText } from '../commands/env-questions.ts';
import { endQuestionShift } from '../commands/escalation.ts';
import { applyFinalizeResult } from '../commands/finalize.ts';
import { applyForgeReposResult, applyGitReport, applyJiraReport } from '../commands/forges.ts';
import { applyGraphResult, seedProjectGraphs } from '../commands/graph.ts';
import { applyHousekeepingResult } from '../commands/housekeeping.ts';
import { applyWorktreeSweepResult, maintenanceContainerScope, runEnvStates } from '../commands/hygiene.ts';
import { intakeRpc } from '../commands/intake.ts';
import {
  applyIntegrationCommandResult,
  applyIntegrationSession,
  applyIntegrationsReport,
} from '../commands/integrations.ts';
import { investigationRecordRpc } from '../commands/investigation.ts';
import { applyLocalRepoCreateResult, applyRepoMoveResult } from '../commands/local-repo.ts';
import { maintenanceVaultFileBegin } from '../commands/maintenance-documents.ts';
import { applyMcpServersReport, mcpCallsIn, mergeMcpCalls } from '../commands/mcp-servers.ts';
import {
  applyMergeCheckLandResult,
  applyMergeCheckProgress,
  applyMergeCheckResult,
} from '../commands/merge-check-queue.ts';
import { applyAppCommandResult, sendAppSync } from '../commands/org-apps.ts';
import { applyOrgFolderResult, applyOrgFoldersReport } from '../commands/org-folders.ts';
import { dispatchOrgGraph } from '../commands/org-graph.ts';
import { applyResealResult } from '../commands/org-provider-keys.ts';
import { applyOutboundResult, finishOutboundCommand, queueApprovedFor } from '../commands/outbox.ts';
import {
  applyAuthorSaveResult,
  applyBundleRequestResult,
  applyReadResult,
  relayForAuthor,
} from '../commands/pack-authoring.ts';
import { applyPersonaReadResult } from '../commands/pack-hire.ts';
import { applyPackCredentialResult } from '../commands/pack-holders.ts';
import { applyPacksReport, applyProjectCapabilitiesReport, queuePacksSync } from '../commands/packs.ts';
import { applyPasskeyCommandResult } from '../commands/passkeys.ts';
import { applyBranchCheckResult } from '../commands/phases.ts';
import { applyAppAccessCheckResult } from '../commands/post-as.ts';
import { applyPostMergeRunProgress, applyPostMergeRunResult } from '../commands/post-merge-suites.ts';
import { applyPrListResult } from '../commands/pr-only.ts';
import { applyMergedPrList } from '../commands/pr-replays.ts';
import { applyPrReviewPostResult, applyPrReviewRunResult } from '../commands/pr-review-runs.ts';
import { applySplitNoticeResult } from '../commands/pr-size-check.ts';
import { applyCommitStatusResult } from '../commands/pr-size-status.ts';
import { applyPreflightReport } from '../commands/preflight.ts';
import { applyPlanResult } from '../commands/project-plan.ts';
import { syncProviderAccountNotices } from '../commands/provider-account-notices.ts';
import { applyPromoteResult, applyProviderKeyResult } from '../commands/provider-keys.ts';
import { questionStatus } from '../commands/question-flow.ts';
import { applyReleasePrResult } from '../commands/release-pr.ts';
import { applyRepoCreateResult, repoCreateRpc } from '../commands/repo-create.ts';
import { applyRepoInspectResult } from '../commands/repo-inspections.ts';
import { applyRepoSyncStatus, seedRepoSync } from '../commands/repo-sync.ts';
import { riskTierRpc } from '../commands/risk.ts';
import { applyDevopsAudit, applyRoleSmoke, applyRunnerError } from '../commands/runner-telemetry.ts';
import {
  applyRunPlanSaved,
  applyRunReplayFailed,
  applyRunRestartResult,
  applyRunStartResult,
  applyRunStatus,
  resendStuckStopsOnReconnect,
} from '../commands/runs.ts';
import { applySafetyRequestResult, storeSafetyState } from '../commands/safety.ts';
import { applyDeliverySendResult } from '../commands/schedule-delivery.ts';
import { applyIntegrationResult } from '../commands/schedule-triggers.ts';
import { setupOffersFor } from '../commands/setup-offers.ts';
import { setupProposeRpc } from '../commands/setup-proposals.ts';
import {
  applyShiftEnded,
  applyShiftRejected,
  applyShiftReport,
  applyShiftSession,
  applyShiftStarted,
  markShiftAccepted,
  type ReportResult,
  releaseClaimEvents,
} from '../commands/shifts.ts';
import { applyRestackResult } from '../commands/stack.ts';
import {
  applyStorageAuth,
  applyStorageCommandResult,
  applyStorageReport,
  sendStorageSync,
} from '../commands/storage-connections.ts';
import { applySuiteJobProgress, applySuiteJobResult } from '../commands/suite-jobs.ts';
import { applyTargetSecretResult } from '../commands/target-secrets.ts';
import { proposeSuites, recordSuiteResult, suitesFor } from '../commands/test-environments.ts';
import { applyToolAnswer } from '../commands/tool-items.ts';
import { applyToolchainsReport } from '../commands/toolchains.ts';
import { applyToolRequest, applyToolsReport } from '../commands/tools.ts';
import { transcriptStoreRpc } from '../commands/transcripts.ts';
import { applyUpdateCheckResult } from '../commands/update-check.ts';
import {
  applyVaultConflict,
  ensureProjectVaultsForWorkstation,
  markVaultStatus,
  queueVaultConfigure,
  vaultReportRefusal,
} from '../commands/vaults.ts';
import { syncWorkstationHolds } from '../commands/workstation-holds.ts';
import {
  type BrokenCloneHit,
  syncBrokenCloneNotices,
  syncClaudeAuthNotice,
  syncClaudeUsageNotice,
  syncLocalStepNotices,
  syncLowDiskNotice,
  syncMcpSignInNotices,
  syncWindowErrorNotice,
} from '../commands/workstation-notices.ts';
import {
  activeMemberJoin,
  applyEnvEnsureResult,
  applyInitialCommitResult,
  applyRepoCloneResult,
  applyRightsResult,
  deliver,
  environmentRequestEvents,
} from '../commands/workstation-setup.ts';
import { applyLocalModelOverride, officeFromHello, syncWorkstationMode } from '../commands/workstations.ts';
import { liveWorktreePaths } from '../commands/worktree-sweep.ts';
import type { Ctx } from '../context.ts';
import { exec, one, type Row, rows } from '../db/sql.ts';
import { type Tx, withAppendTx } from '../db/tx.ts';
import { applyDeploySecretResult } from '../delivery/admin.ts';
import { applyCiInspectResult, applyCiWriteResult } from '../delivery/ci-checks.ts';
import { maintenanceCiRerun } from '../delivery/ci-maintenance.ts';
import { applyCiRunProgress, applyCiRunResult } from '../delivery/ci-runs.ts';
import { applyConnectResult } from '../delivery/connect.ts';
import { applyMoveResult } from '../delivery/move.ts';
import { applyProbeResult } from '../delivery/probes.ts';
import { applyInspectResult, onProjectVaultSynced } from '../delivery/recipes.ts';
import { deployRpc } from '../delivery/rpc.ts';
import { applyDeployProgress, applyDeployResult } from '../delivery/runs.ts';
import { applyWriteResult } from '../delivery/setup.ts';
import { applySubmodulePinResult } from '../delivery/submodule-pin.ts';
import { packScriptGateRpc } from '../governance/gates.ts';
import { applyJourneyWebhookResult } from '../journeys/webhook-calls.ts';
import { platformDevopsGuard } from '../platform-team/devops-guard.ts';
import { pinForWelcome } from '../platform-team/pins.ts';
import { platformTriageRpc } from '../platform-team/rpc.ts';
import { applyRunUsage } from '../provider-keys/live-usage.ts';
import { applyReleaseDocsPrepResult } from '../release/docs-prep.ts';
import { endReleasePrepShift } from '../release/docs-prep-tasks.ts';
import { applyReleaseFactsResult } from '../release/facts.ts';
import { applyReleasePublishResult } from '../release/publish.ts';
import { applyReleaseShipResult } from '../release/ship.ts';
import {
  applyArtefactPrepared,
  applyReleasePrepareResult,
  applyReleaseSignResult,
} from '../release/signing.ts';
import { onForgeHint } from '../review/forge-hints.ts';
import { delegateRpc } from '../sessions/delegate.ts';
import { playbookRunRpc } from '../sessions/playbooks.ts';
import type { SessionTerminal } from '../sessions/turns.ts';
import { buildBrief, readCardThread } from './brief.ts';
import {
  claimPendingCommands,
  completeCommand,
  enqueueRunnerCommand,
  failCommandFinal,
  requeueSentCommands,
} from './commands-queue.ts';
import { consultAskRpc, consultReplyRpc, consultRpc, consultShowRpc } from './consult-rpc.ts';
import { diskLimitsWire } from './disk-limits.ts';
import { recordHeldItems } from './held-items.ts';
import { ledgerRetireRpc, ledgerSearchRpc } from './ledger-rpc.ts';
import { syncLocalHolds } from './local-holds.ts';
import { orgFactsWaiting, queueOrgFacts } from './org-facts.ts';
import type { RunnerConn } from './registry.ts';
import { issueRotatedToken } from './rotation.ts';
import {
  dropStaleShiftLimitCommands,
  effectiveShiftLimit,
  recordBusyRefusal,
  recordEnforcedLimit,
  recordReportedShifts,
  shiftLimitSettingOf,
  shiftLimitSourceFor,
} from './shift-limit.ts';
import { recordRepoCatalog } from './workstation-repos.ts';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** M7: what the BA does in its intake chat. */
const INTAKE_METHODS = new Set([
  'card.create',
  'card.update',
  'card.specify',
  'intake.map',
  'intake.unmapped',
  'phase.list',
  'phase.propose',
  'phase.assign',
  'phase.submit',
]);
/** What a DevOps shift may do with the card of its request. */
const DEVOPS_CARD_METHODS = new Set(['card.get', 'thread.read', 'card.comment', 'card.update']);
/** M10: what the BA does in a design chat. */
const DESIGN_METHODS = new Set([
  'org.catalogue',
  'org.role.draft',
  'org.workflow.draft',
  'org.workflowVariant',
  'org.validate',
  'org.submit',
  'org.department',
]);
/** A question shift has no card of its own: the card of the question it answers is the one it may read facts about. */
async function cardOfShift(ctx: Ctx, shift: Record<string, any>): Promise<Record<string, any>> {
  if (shift.card_id || !shift.desk_item_id) return shift;
  const item = await one(ctx.pool, 'SELECT card_id FROM desk_items WHERE id=$1', [shift.desk_item_id]);
  return item?.card_id ? { ...shift, card_id: item.card_id } : shift;
}
const LOST_AFTER_MISSED_HEARTBEATS = 2;
const STOP_RESEND_MS = 30_000;

type Payload<T extends ServerToRunner['type']> = Omit<
  Extract<ServerToRunner, { type: T }>,
  'v' | 'id' | 'type' | 'ts'
>;

/** Held requests already told to drop on a connection (see `resendCancelled`). */
const cancelResent = new WeakMap<RunnerConn, Set<string>>();

export class RunnerHandlers {
  constructor(private readonly ctx: Ctx) {}

  private send<T extends ServerToRunner['type']>(conn: RunnerConn, type: T, payload: Payload<T>) {
    return this.ctx.services.runners.send(conn.workstationId, type, payload, this.ctx.clock.now());
  }

  private ack(conn: RunnerConn, msg: RunnerToServer): void {
    this.send(conn, 'ack', { ackOf: msg.id });
  }

  /** Runs `fn` in an append transaction; the message id is recorded in runner_inbox in the same transaction. */
  private async withInbox<T>(
    conn: RunnerConn,
    messageId: string,
    fn: (tx: Tx) => Promise<T>,
  ): Promise<{ duplicate: boolean; result: T | undefined }> {
    return withAppendTx(this.ctx.pool, async (tx) => {
      const useInbox = UUID_RE.test(messageId);
      if (useInbox) {
        const ins = await one(
          tx,
          'INSERT INTO runner_inbox (message_id, workstation_id) VALUES ($1,$2) ON CONFLICT (message_id) DO NOTHING RETURNING message_id',
          [messageId, conn.workstationId],
        );
        if (!ins) {
          const prior = await one(tx, 'SELECT result FROM runner_inbox WHERE message_id=$1', [messageId]);
          return { duplicate: true, result: (prior?.result ?? undefined) as T | undefined };
        }
      }
      const result = await fn(tx);
      if (useInbox && result !== undefined) {
        await exec(tx, 'UPDATE runner_inbox SET result=$2 WHERE message_id=$1', [
          messageId,
          JSON.stringify(result),
        ]);
      }
      return { duplicate: false, result };
    });
  }

  async handle(conn: RunnerConn, msg: RunnerToServer): Promise<void> {
    const ws = { id: conn.workstationId, userId: conn.userId };
    switch (msg.type) {
      case 'hello':
        return this.hello(conn, msg);
      case 'outbox.flushed':
        return this.reconcile(conn);
      case 'heartbeat':
        return this.heartbeat(conn, msg);
      case 'repos.report':
        conn.lastRepos = msg.repos;
        conn.lastBrokenRepos = msg.brokenRepos ?? [];
        await this.matchRepos(conn);
        await recordRepoCatalog(this.ctx.pool, conn.workstationId, msg.repoCatalog, this.ctx.clock.now());
        return;
      case 'runtimes.report':
        await this.runtimesReport(conn, msg.runtimes);
        return;
      case 'runner.update':
        await exec(this.ctx.pool, `UPDATE workstations SET runner_update=$2::jsonb WHERE id=$1`, [
          conn.workstationId,
          JSON.stringify({
            state: msg.state,
            latestVersion: msg.latestVersion,
            lastCheckedAt: msg.lastCheckedAt,
            detail: msg.detail,
            reportedAt: this.ctx.clock.now().toISOString(),
          }),
        ]);
        return;
      case 'git.report':
        await applyGitReport(this.ctx, conn.workstationId, msg.connections, msg.statusTokens, conn.userId);
        return;
      case 'integrations.report':
        await applyIntegrationsReport(this.ctx, conn.workstationId, msg);
        return;
      case 'integration.session':
        await applyIntegrationSession(this.ctx, conn.workstationId, msg);
        return this.ack(conn, msg);
      case 'org.folders':
        await applyOrgFoldersReport(this.ctx, conn.workstationId, msg);
        return;
      case 'repo.sync_status':
        await applyRepoSyncStatus(this.ctx, conn.workstationId, msg.status);
        return;
      case 'copy.dial.failed':
        this.ctx.services.copyDial.failed(conn.workstationId, msg.dialId, msg.reason);
        return;
      case 'run.status':
        await applyRunStatus(this.ctx, conn.workstationId, msg);
        // A final state is acked (the runner keeps it queued until then); a repeat is harmless.
        if (msg.state === 'stopped' || msg.state === 'failed') this.ack(conn, msg);
        return;
      case 'run.log':
        this.ctx.services.browser.runLog(msg.envId, msg.service, msg.lines, msg.history);
        return;
      case 'run.plan.saved':
        await this.withInbox(conn, msg.id, (tx) => applyRunPlanSaved(this.ctx, tx, conn.workstationId, msg));
        return this.ack(conn, msg);
      case 'run.replay.failed':
        await this.withInbox(conn, msg.id, (tx) =>
          applyRunReplayFailed(this.ctx, tx, conn.workstationId, msg),
        );
        // a failed replay queues a run.stop for what it had started
        void Promise.resolve(this.ctx.services.gateway.deliverPending(conn.workstationId)).catch(
          () => undefined,
        );
        return this.ack(conn, msg);
      case 'jira.report':
        await applyJiraReport(this.ctx, conn.workstationId, msg.status);
        return;
      case 'mcp.servers':
        await applyMcpServersReport(this.ctx, conn.workstationId, msg);
        await syncMcpSignInNotices(this.ctx, { id: conn.workstationId, userId: conn.userId }, msg).catch(
          () => {},
        );
        return;
      case 'toolchains.report':
        await applyToolchainsReport(this.ctx, conn.workstationId, msg);
        return;
      case 'preflight.report':
        await applyPreflightReport(this.ctx, conn.workstationId, msg);
        return;
      case 'tool.request':
        await applyToolRequest(this.ctx, conn.workstationId, msg);
        return this.ack(conn, msg);
      case 'tool.answered':
        // only the computer that raised the request may answer it; a closed or unknown request is acked and ignored
        if ((await applyToolAnswer(this.ctx, conn.workstationId, msg)) === 'closed')
          this.ctx.services.dispatcher.trigger();
        return this.ack(conn, msg);
      case 'tools.report':
        await applyToolsReport(this.ctx, conn.workstationId, msg);
        return;
      case 'shift.accepted':
        await markShiftAccepted(this.ctx, ws, msg.shiftId);
        return this.ack(conn, msg);
      case 'shift.rejected': {
        const s = await one(this.ctx.pool, 'SELECT agent_id FROM shifts WHERE id=$1', [msg.shiftId]);
        if (s) this.ctx.services.dispatcher.cooldown.set(s.agent_id, this.ctx.clock.now().getTime() + 30_000);
        // At its shift limit: no other agent of this workstation is offered a shift until a slot frees (no burst).
        if (msg.reason === 'busy' && msg.capacity) recordBusyRefusal(conn, this.ctx.clock.now().getTime());
        const { result } = await this.withInbox(conn, msg.id, (tx) =>
          applyShiftRejected(this.ctx, tx, ws, msg),
        );
        this.ack(conn, msg);
        // A20: a local-step notice for the cause that is now parked would be a second Desk item: drop it
        if (msg.reason === 'devops_blocked' || msg.devopsBlocked) void this.queueLocalStepSync(conn);
        // Commands the rejection queued go out now that it has committed: the stop of a broken test environment (and its
        // new start), env.ensure for an empty repository (uat-runner-fixes-3). One call per workstation.
        const deliverTo = new Set(result?.deliverTo ?? []);
        if (msg.branchProblem?.emptyRepository) deliverTo.add(conn.workstationId);
        for (const id of deliverTo)
          await Promise.resolve(this.deliverPending(id)).catch((err) =>
            this.ctx.log.warn({ err, workstationId: id }, 'could not deliver queued runner commands'),
          );
        return;
      }
      case 'shift.started':
        await this.withInbox(conn, msg.id, (tx) => applyShiftStarted(this.ctx, tx, ws, msg));
        return this.ack(conn, msg);
      case 'shift.session':
        await this.withInbox(conn, msg.id, (tx) => applyShiftSession(this.ctx, tx, ws, msg));
        return this.ack(conn, msg);
      case 'runner.error':
        await this.withInbox(conn, msg.id, (tx) => applyRunnerError(tx, ws, msg, this.ctx.clock.now()));
        return this.ack(conn, msg);
      case 'devops.audit':
        await this.withInbox(conn, msg.id, (tx) => applyDevopsAudit(tx, ws, msg));
        return this.ack(conn, msg);
      case 'role.smoke':
        await applyRoleSmoke(this.ctx, ws, msg);
        return this.ack(conn, msg);
      case 'shift.progress':
        return this.progress(conn, msg);
      case 'shift.report': {
        const { duplicate, result } = await this.withInbox<ReportResult>(conn, msg.id, (tx) =>
          applyShiftReport(this.ctx, tx, ws, msg),
        );
        this.ack(conn, msg);
        // A report may queue runner commands (worktree removal of a finished suite card).
        await this.deliverPending(conn.workstationId);
        const r = result ?? { accepted: duplicate };
        this.send(conn, 'shift.report.result', {
          reportId: msg.reportId,
          accepted: r.accepted,
          error: r.error,
          ...(r.code ? { code: r.code } : {}),
          message: r.message,
          matches: r.matches,
          ...(r.continueShift ? { continueShift: true } : {}),
        });
        return;
      }
      case 'shift.ended':
        await this.withInbox(conn, msg.id, async (tx) => {
          // the context size at the end of the shift, recorded before the shift is closed
          if (msg.contextTokens !== undefined)
            await applyShiftSession(this.ctx, tx, ws, {
              shiftId: msg.shiftId,
              contextTokens: msg.contextTokens,
            });
          await applyShiftEnded(this.ctx, tx, ws, msg);
        });
        return this.ack(conn, msg);
      case 'release.artefact.prepared': {
        // R30: recorded only for a `release.prepare` this workstation was sent, with the manifest it hashes (W14).
        const { result } = await this.withInbox(conn, msg.id, async (tx) => ({
          refused: await applyArtefactPrepared(this.ctx, tx, conn.workstationId, msg),
        }));
        if (result?.refused)
          this.ctx.log.warn(
            { workstationId: conn.workstationId, releaseId: msg.releaseId, targetId: msg.targetId },
            `release.artefact.prepared not recorded: ${result.refused}`,
          );
        return this.ack(conn, msg);
      }
      case 'rpc.request':
        return this.rpc(conn, msg);
      case 'worktrees.query':
        this.send(conn, 'worktrees.live', {
          queryId: msg.queryId,
          live: await liveWorktreePaths(this.ctx.pool, conn.workstationId, msg.paths, this.ctx.clock.now()),
        });
        return;
      case 'command.result': {
        const cmd = await one(
          this.ctx.pool,
          'SELECT type, payload, workstation_id, status FROM runner_commands WHERE id=$1',
          [msg.commandId],
        );
        // A runner may only answer its own commands: a result for another workstation's command (or an unknown
        // one) is acknowledged and dropped, so it can neither complete nor fail somebody else's work.
        if (!cmd || cmd.workstation_id !== conn.workstationId) {
          this.ctx.log.warn(
            { commandId: msg.commandId },
            'command.result for a command this workstation does not own',
          );
          return this.ack(conn, msg);
        }
        // A command is answered once: a second answer (a redelivered command run again) must not apply again.
        if (cmd.status === 'done') return this.ack(conn, msg);
        // Claim the answer in ONE statement: two answers for the same command (a redelivered command run twice) must not both
        // apply. The claim is a short lease; a handler that fails gives it back so the next answer can be applied.
        const claimed = await one(
          this.ctx.pool,
          `UPDATE runner_commands SET answering_at = $2
            WHERE id = $1 AND workstation_id = $3 AND status <> 'done'
              AND (answering_at IS NULL OR answering_at < $2::timestamptz - interval '2 minutes')
          RETURNING id`,
          [msg.commandId, this.ctx.clock.now(), conn.workstationId],
        );
        if (!claimed) return this.ack(conn, msg);
        try {
          await this.applyCommandResult(conn, msg, cmd);
          await this.alertAppIdentityFailure(msg, cmd);
        } catch (err) {
          await exec(
            this.ctx.pool,
            `UPDATE runner_commands SET answering_at = NULL WHERE id = $1 AND status <> 'done'`,
            [msg.commandId],
          );
          throw err;
        }
        return this.ack(conn, msg);
      }
      case 'chat.delta':
        // Turns of discovery and boardroom sessions are told apart by their id and handled by the session service.
        if (this.ctx.services.sessions.onDelta(conn.workstationId, msg)) return;
        return this.ctx.services.chat.onDelta(conn.workstationId, msg);
      case 'run.usage':
        // Live usage for the provider caps: counted, and the runs on a capped key are stopped (best effort, not acked).
        return applyRunUsage(this.ctx, { id: conn.workstationId }, msg).catch((err) =>
          this.ctx.log.warn({ err }, 'run.usage failed'),
        );
      case 'chat.activity':
        if (this.ctx.services.sessions.onActivity(conn.workstationId, msg)) return;
        return this.ctx.services.chat.onActivity(conn.workstationId, msg);
      case 'chat.profile':
        // best effort: a report that cannot be stored leaves the turn's profile unknown
        return this.ctx.services.chat
          .onProfile(conn.workstationId, msg)
          .catch((err) => this.ctx.log.warn({ err }, 'chat.profile failed'));
      case 'chat.done':
      case 'chat.error': {
        const chat = this.ctx.services.chat;
        const sessions = this.ctx.services.sessions;
        const { duplicate, result } = await this.withInbox<
          { chat: ChatTerminal | null } | { session: SessionTerminal }
        >(conn, msg.id, async (tx) => {
          const s =
            msg.type === 'chat.done'
              ? await sessions.applyDone(conn.workstationId, msg, tx)
              : await sessions.applyError(conn.workstationId, msg, tx);
          if (s) return { session: s };
          return {
            chat:
              (msg.type === 'chat.done'
                ? await chat.applyDone(conn.workstationId, msg, tx)
                : await chat.applyError(conn.workstationId, msg, tx)) ?? null,
          };
        });
        if (!duplicate && result) {
          if ('session' in result) await sessions.notify(result.session);
          else chat.notify(result.chat ?? undefined);
        }
        return this.ack(conn, msg);
      }
      case 'capabilities.report':
        await applyCapabilitiesReport(this.ctx, ws, msg);
        return;
      case 'packs.report':
        await applyPacksReport(this.ctx, ws, msg);
        return;
      case 'capabilities.project.report':
        await applyProjectCapabilitiesReport(this.ctx, ws, msg);
        return;
      case 'storage.report':
        await applyStorageReport(this.ctx, conn.workstationId, msg.connections);
        return this.ack(conn, msg);
      case 'storage.auth':
        await applyStorageAuth(this.ctx, conn.workstationId, msg);
        return this.ack(conn, msg);
      case 'storage.write.credit':
        this.ctx.services.storage.onCredit(conn.workstationId, msg.transferId, msg.upTo);
        return;
      case 'storage.write.result':
        this.ctx.services.storage.onResult(conn.workstationId, msg.transferId, msg);
        return;
      case 'storage.delete.result':
        this.ctx.services.storage.onDeleteResult(conn.workstationId, msg.requestId, msg);
        return;
      case 'storage.read.meta':
      case 'storage.read.chunk':
      case 'storage.read.end':
      case 'storage.read.result':
        readFrame(this.ctx, conn.workstationId, msg);
        return;
      case 'storage.grant.result':
      case 'storage.grant.offset':
      case 'storage.grant.verified':
      case 'storage.direct.report':
        return;
      case 'relay.serve': {
        const r = await this.ctx.services.webhookRelay.serve(conn, msg.integrations);
        this.send(conn, 'relay.serve.result', r);
        return;
      }
      case 'relay.response':
        this.ctx.services.webhookRelay.onResponse(conn, msg);
        return;
      case 'relay.forge_hint':
        await onForgeHint(this.ctx, conn, msg).catch((err) =>
          this.ctx.log.warn({ err, integrationId: msg.integrationId }, 'forge hint failed'),
        );
        return;
      case 'token.rotate':
        this.send(conn, 'token.rotated', { token: await issueRotatedToken(this.ctx, conn.workstationId) });
        return;
      case 'disk.status': {
        const wasHeld = conn.disk?.hold === true;
        const { type: _type, ...status } = msg;
        conn.disk = { ...status, receivedAt: this.ctx.clock.now() };
        // Room again: cards waiting for this workstation start now rather than at the next dispatch pass.
        if (wasHeld && !status.hold) this.ctx.services.dispatcher.trigger();
        await syncLowDiskNotice(this.ctx, { id: conn.workstationId, userId: conn.userId }, status).catch(
          (err) => this.ctx.log.warn({ err }, 'low disk notice failed'),
        );
        return;
      }
      case 'vault.status': {
        // GWP-573: nothing is queued for a vault this computer's user may not report on.
        const written = await markVaultStatus(this.ctx, { id: conn.workstationId, userId: conn.userId }, msg);
        // A project vault that pulled may carry a changed recipe: have it read again (only projects that have one).
        if (written && msg.lastPullAt && !msg.error)
          await onProjectVaultSynced(this.ctx, msg.vaultId).catch((err) =>
            this.ctx.log.warn({ err }, 'could not queue the recipe inspection'),
          );
        return;
      }
      case 'deploy.progress':
        await applyDeployProgress(this.ctx, conn.workstationId, msg);
        return;
      case 'ci.progress':
        await applyCiRunProgress(this.ctx, conn.workstationId, msg);
        return;
      case 'postmerge.progress':
        await applyPostMergeRunProgress(this.ctx, conn.workstationId, msg);
        return;
      case 'testrun.progress':
        await applyAgentTestRunProgress(this.ctx, conn.workstationId, msg);
        return;
      case 'mergecheck.progress':
        await applyMergeCheckProgress(this.ctx, conn.workstationId, msg);
        return;
      case 'suite.progress':
        await applySuiteJobProgress(this.ctx, conn.workstationId, msg);
        return;
      case 'devops.install.local':
        // UAT 1.10.0 finding 3: the local "may install tools" choice sets the workstation's Install switch
        await applyLocalInstallChoice(this.ctx, conn.workstationId, msg.on);
        return;
      case 'workstation.override.local':
        // GWP-462: the installer's non-Claude choice turns the workstation's "run every agent on" switch on, once
        await applyLocalModelOverride(this.ctx, conn.workstationId, msg);
        return;
      case 'involvement.choice': {
        // The Owner's first answer given at this computer: applied once, only for the Owner's own computer
        const r = await applyComputerInvolvementChoice(this.ctx, conn.workstationId, msg);
        this.send(conn, 'involvement.choice.result', { choiceId: msg.choiceId, ...r });
        return this.ack(conn, msg);
      }
      case 'safety.state':
        // A6: the twelve safety settings of this computer, kept for Settings > Computers (display only)
        {
          const { v: _v, id: _id, type: _t, ts: _ts, ...state } = msg;
          await storeSafetyState(this.ctx, conn.workstationId, state);
        }
        return;
      case 'devops.state':
        // A20: the grants and box setups this computer has now: parked DevOps work whose cause is gone resumes
        if (await resumeFromState(this.ctx, ws, msg)) this.ctx.services.dispatcher.trigger();
        return;
      case 'approvals.held':
        // What the runner holds for a local approval (R18-S): shown on the workstation page, never approved here (R22).
        // Both views of the list: the passkey relay (held-items.ts, R22) and the workstation page (localAuthority).
        recordHeldItems(conn, msg.items, this.ctx.clock.now());
        return this.approvalsHeld(conn, msg);
      case 'vault.conflict':
        await this.withInbox(conn, msg.id, (tx) => applyVaultConflict(this.ctx, tx, ws, msg));
        return this.ack(conn, msg);
      default:
        return; // ack: nothing to do
    }
  }

  /** A re-probe: store the runtimes and, when availability or sandbox state moved, tell the browsers (live refresh). */
  /** What a runner's answer to a durable command does, by the command's type. Called once per command (see the claim). */
  /**
   * A repository command (commit status, PR notice, a command refused for a missing plan) that failed because the
   * project's selected app could not be used raises the project's app alert, the same as a stopped shift.
   */
  private async alertAppIdentityFailure(msg: RunnerToServerOf<'command.result'>, cmd: Row): Promise<void> {
    const result = msg.result as { error?: unknown } | undefined;
    const detail = appIdentityFailureText(msg.error) ?? appIdentityFailureText(result?.error);
    if (!detail) return;
    const target = await commandProject(this.ctx.pool, cmd.payload);
    if (!target) return;
    await withAppendTx(this.ctx.pool, async (tx) => {
      const events = await appIdentityAlertEvents(tx, { ...target, detail, what: 'Repository commands' });
      if (events.length) await this.ctx.store.append(events, { tx });
    });
  }

  private async applyCommandResult(
    conn: RunnerConn,
    msg: RunnerToServerOf<'command.result'>,
    cmd: Row,
  ): Promise<void> {
    if (cmd?.type === 'finalize.execute') {
      // Terminal: the outcome (finalized, conflict or failure) is recorded on the card, never retried blindly.
      await completeCommand(this.ctx.pool, msg.commandId, true, undefined, this.ctx.clock.now());
      await applyFinalizeResult(
        this.ctx,
        conn.workstationId,
        cmd.payload.cardId,
        msg.ok,
        msg.result,
        msg.error,
      );
    } else if (cmd?.type === 'card.restack') {
      // Terminal: a busy or failed update is asked again by the stack pass (build ahead).
      await completeCommand(this.ctx.pool, msg.commandId, true, undefined, this.ctx.clock.now());
      await applyRestackResult(this.ctx, conn.workstationId, cmd.payload, msg.ok, msg.result, msg.error);
    } else if (cmd?.type === 'card.rebuild') {
      // Terminal: a busy answer is recorded on the request; rebuildRetryPass asks again once the card's shift has ended
      // (a cancelled dependency).
      await completeCommand(this.ctx.pool, msg.commandId, true, undefined, this.ctx.clock.now());
      await applyRebuildResult(this.ctx, cmd.payload, msg.ok, msg.result, msg.error);
    } else if (cmd?.type === 'outbound.post') {
      // Terminal like finalize: posted, or a failure that lands on the desk (the manager retries from the card).
      await finishOutboundCommand(this.ctx, msg.commandId);
      await applyOutboundResult(
        this.ctx,
        conn.workstationId,
        cmd.payload.draftId,
        msg.ok,
        msg.result,
        msg.error,
      );
    } else if (cmd?.type === 'branch.check_merged') {
      // Terminal: "not merged yet" is an answer, not a failure; the phase pass asks again later.
      await completeCommand(this.ctx.pool, msg.commandId, true, undefined, this.ctx.clock.now());
      await applyBranchCheckResult(
        this.ctx,
        cmd.payload.cardId,
        cmd.payload.workingBranch,
        msg.ok,
        msg.result,
      );
    } else if (cmd?.type === 'worktrees.sweep') {
      // Terminal: the sweep ran (or was skipped); what it found is recorded, never retried blindly.
      await completeCommand(this.ctx.pool, msg.commandId, true, undefined, this.ctx.clock.now());
      await applyWorktreeSweepResult(this.ctx, conn.workstationId, cmd.payload, msg.ok, msg.result);
    } else if (cmd?.type === 'housekeeping.run') {
      // Terminal: the run's audit record and the requests for what it left alone; the next schedule runs again.
      await completeCommand(this.ctx.pool, msg.commandId, true, undefined, this.ctx.clock.now());
      await applyHousekeepingResult(this.ctx, conn.workstationId, cmd.payload, msg.ok, msg.result, msg.error);
    } else if (cmd?.type === 'integration.run') {
      // Terminal: the poll's answer is applied once (a failed poll shows in the schedule's history, the next
      // cron fire asks again); never retried blindly.
      await completeCommand(this.ctx.pool, msg.commandId, true, undefined, this.ctx.clock.now());
      await applyIntegrationResult(this.ctx, cmd.payload, msg.ok, msg.result, msg.error);
    } else if (cmd?.type === 'delivery.send') {
      // Terminal: no blind re-send; the schedule's own backoff makes the next try. The text is emptied at once.
      await completeCommand(this.ctx.pool, msg.commandId, true, undefined, this.ctx.clock.now());
      await this.ctx.pool.query(`UPDATE runner_commands SET payload='{}'::jsonb WHERE id=$1`, [
        msg.commandId,
      ]);
      await applyDeliverySendResult(this.ctx, cmd.payload, msg.ok, msg.result, msg.error);
    } else if (cmd?.type === 'journey.webhook.call') {
      // Terminal: the server retries with backoff. The body is emptied at once.
      await completeCommand(this.ctx.pool, msg.commandId, true, undefined, this.ctx.clock.now());
      await this.ctx.pool.query(`UPDATE runner_commands SET payload='{}'::jsonb WHERE id=$1`, [
        msg.commandId,
      ]);
      await applyJourneyWebhookResult(this.ctx, cmd.payload, msg.ok, msg.result, msg.error);
    } else if (cmd?.type === 'vault.read_file') {
      // Terminal: a vault file to adopt was sent to its ticket, or the ticket fails (the adoption asks again later).
      await completeCommand(this.ctx.pool, msg.commandId, true, undefined, this.ctx.clock.now());
      if (!msg.ok && typeof cmd.payload?.uploadId === 'string')
        await failDocumentUpload(
          this.ctx,
          conn.workstationId,
          cmd.payload.uploadId,
          String(msg.error ?? 'the workstation could not read the file'),
        );
    } else if (cmd?.type === 'repo.create') {
      // Terminal like outbound.post: created and added to the project, or a failure on the desk (no blind retry).
      await completeCommand(this.ctx.pool, msg.commandId, true, undefined, this.ctx.clock.now());
      await applyRepoCreateResult(
        this.ctx,
        conn.workstationId,
        cmd.payload.requestId,
        msg.ok,
        msg.result,
        msg.error,
      );
    } else if (cmd?.type === 'repo.create_local') {
      await completeCommand(this.ctx.pool, msg.commandId, true, undefined, this.ctx.clock.now());
      await applyLocalRepoCreateResult(
        this.ctx,
        conn.workstationId,
        cmd.payload.requestId,
        msg.ok,
        msg.result,
        msg.error,
      );
    } else if (cmd?.type === 'repo.move_to_host') {
      await completeCommand(this.ctx.pool, msg.commandId, true, undefined, this.ctx.clock.now());
      await applyRepoMoveResult(
        this.ctx,
        conn.workstationId,
        cmd.payload.moveId,
        msg.ok,
        msg.result,
        msg.error,
      );
    } else if (cmd?.type === 'repo.clone') {
      // Terminal: cloned, created, or a reason that shows in the Repositories tab (the manager retries there).
      await completeCommand(this.ctx.pool, msg.commandId, true, undefined, this.ctx.clock.now());
      await applyRepoCloneResult(this.ctx, conn.workstationId, cmd.payload, msg.ok, msg.result, msg.error);
    } else if (cmd?.type === 'bootstrap.step') {
      // Terminal: the answer is applied once; a runner killed mid-step gets the command again (nothing is lost).
      await completeCommand(this.ctx.pool, msg.commandId, true, undefined, this.ctx.clock.now());
      await applyBootstrapStepResult(this.ctx, cmd.payload, msg.ok, msg.result, msg.error);
    } else if (cmd?.type === 'env.ensure') {
      await completeCommand(this.ctx.pool, msg.commandId, true, undefined, this.ctx.clock.now());
      await applyEnvEnsureResult(this.ctx, conn.workstationId, cmd.payload, msg.ok, msg.result, msg.error);
    } else if (cmd?.type === 'repo.initial_commit') {
      // Terminal: made (the environment is checked again) or a reason on the desk item; the owner clicks again.
      await completeCommand(this.ctx.pool, msg.commandId, true, undefined, this.ctx.clock.now());
      await applyInitialCommitResult(
        this.ctx,
        conn.workstationId,
        cmd.payload,
        msg.ok,
        msg.result,
        msg.error,
      );
    } else if (cmd?.type === 'forge.repos') {
      // Terminal: the picker polls the stored answer.
      await completeCommand(this.ctx.pool, msg.commandId, true, undefined, this.ctx.clock.now());
      await applyForgeReposResult(this.ctx, cmd.payload, msg.ok, msg.result, msg.error);
    } else if (cmd?.type === 'repo.open_pr') {
      // Terminal: the answer (pull request URL, nothing to do, or why not) is stored for the project settings.
      await completeCommand(this.ctx.pool, msg.commandId, true, undefined, this.ctx.clock.now());
      await applyReleasePrResult(this.ctx, cmd.payload, msg.ok, msg.result, msg.error);
    } else if (cmd?.type === 'repo.release_facts') {
      // Terminal: the facts (or why not) are stored; the proposal is reconciled with them.
      await completeCommand(this.ctx.pool, msg.commandId, true, undefined, this.ctx.clock.now());
      await applyReleaseFactsResult(this.ctx, cmd.payload, msg.ok, msg.result, msg.error);
    } else if (cmd?.type === 'repo.list_prs') {
      // Terminal: the open pull requests of a PR-only repository (or why not) are recorded; the next poll asks again.
      await completeCommand(this.ctx.pool, msg.commandId, true, undefined, this.ctx.clock.now());
      await applyPrListResult(this.ctx, cmd.payload, msg.ok, msg.result, msg.error);
    } else if (cmd?.type === 'repo.commit_status') {
      // Terminal: the status is on the commit, or why not (retried by the scheduler; never redelivered by the queue).
      await completeCommand(this.ctx.pool, msg.commandId, true, undefined, this.ctx.clock.now());
      await applyCommitStatusResult(this.ctx, cmd.payload, msg.ok, msg.result, msg.error);
    } else if (cmd?.type === 'repo.list_merged_prs') {
      // Terminal: the merged pull requests the replay takes its 20 from (or why not).
      await completeCommand(this.ctx.pool, msg.commandId, true, undefined, this.ctx.clock.now());
      await applyMergedPrList(this.ctx, cmd.payload, msg.ok, msg.result, msg.error);
    } else if (cmd?.type === 'project.plan') {
      // Terminal: Ada's plan, her question or a failure goes on the draft (checked again; a late result is ignored).
      await completeCommand(this.ctx.pool, msg.commandId, true, undefined, this.ctx.clock.now());
      await applyPlanResult(this.ctx, cmd.payload, msg.ok, msg.result);
    } else if (cmd?.type === 'repo.inspect') {
      // Terminal: the stored answer is what the page polls; the address is blanked from the queue.
      await completeCommand(this.ctx.pool, msg.commandId, true, undefined, this.ctx.clock.now());
      await applyRepoInspectResult(this.ctx, cmd.payload, msg.ok, msg.result);
    } else if (cmd?.type === 'app.draft') {
      // Terminal: Ada's draft, her question or a failure goes on the draft (checked again; a late result is ignored).
      await completeCommand(this.ctx.pool, msg.commandId, true, undefined, this.ctx.clock.now());
      await applyAppDraftResult(this.ctx, cmd.payload, msg.ok, msg.result);
    } else if (cmd?.type === 'project.plan.cancel' || cmd?.type === 'app.draft.cancel') {
      await completeCommand(this.ctx.pool, msg.commandId, true, undefined, this.ctx.clock.now());
    } else if (cmd?.type === 'pr_review.run') {
      // Terminal: a timeout or a failure is recorded as it is (never redelivered: a second run would be a second review).
      await completeCommand(this.ctx.pool, msg.commandId, true, undefined, this.ctx.clock.now());
      await applyPrReviewRunResult(this.ctx, cmd.payload, msg.ok, msg.result, msg.error);
    } else if (cmd?.type === 'pr_review.cancel') {
      // Terminal and log only: the server already marked the run cancelled; `found: false` means it had not started.
      await completeCommand(this.ctx.pool, msg.commandId, true, undefined, this.ctx.clock.now());
      this.ctx.log.info(
        { runId: (cmd.payload as { runId?: string }).runId, ok: msg.ok },
        'pull request review cancel answered',
      );
    } else if (cmd?.type === 'pr_review.post') {
      await completeCommand(this.ctx.pool, msg.commandId, true, undefined, this.ctx.clock.now());
      await applyPrReviewPostResult(this.ctx, cmd.payload, msg.ok, msg.result, msg.error);
    } else if (cmd?.type === 'pr_review.notice') {
      // Terminal: the author was told, or why not (the server retries a few times by itself).
      await completeCommand(this.ctx.pool, msg.commandId, true, undefined, this.ctx.clock.now());
      await applySplitNoticeResult(this.ctx, cmd.payload, msg.ok, msg.result, msg.error);
    } else if (cmd?.type === 'release.ship') {
      // Terminal: the release commit is recorded, or the failure is on the desk with Retry (no blind redelivery).
      await completeCommand(this.ctx.pool, msg.commandId, true, undefined, this.ctx.clock.now());
      await applyReleaseShipResult(this.ctx, conn.workstationId, cmd.payload, msg.ok, msg.result, msg.error);
    } else if (cmd?.type === 'release.prepare') {
      // R30 (W14): the artefact came as `release.artefact.prepared`; a failure is final and shown on the release sheet.
      await applyReleasePrepareResult(this.ctx, msg.commandId, msg.ok, msg.error);
    } else if (cmd?.type === 'release.sign') {
      // R30 (W14): the signature is verified against the target's key and the packaged artefact before it is stored.
      await applyReleaseSignResult(
        this.ctx,
        conn.workstationId,
        msg.commandId,
        cmd.payload,
        msg.ok,
        msg.result,
        msg.error,
      );
    } else if (cmd?.type === 'release.ref_cleanup') {
      // Terminal: a refusal cannot change by retrying and a missing ref is already a success; nothing else to record.
      await completeCommand(this.ctx.pool, msg.commandId, true, undefined, this.ctx.clock.now());
      const r = ReleaseRefCleanupResultSchema.safeParse(msg.result);
      if (!msg.ok || !r.success || !r.data.ok)
        this.ctx.log.warn(
          {
            workstationId: conn.workstationId,
            shipId: cmd.payload.shipId,
            error: r.data?.error ?? msg.error,
          },
          'the kept release ref could not be removed',
        );
    } else if (cmd?.type === 'release.docs_prep') {
      // Terminal: the step is recorded and the run moves on (or fails with Retry/Skip); never redelivered blindly.
      await completeCommand(this.ctx.pool, msg.commandId, true, undefined, this.ctx.clock.now());
      await applyReleaseDocsPrepResult(
        this.ctx,
        conn.workstationId,
        cmd.payload,
        msg.ok,
        msg.result,
        msg.error,
      );
    } else if (cmd?.type === 'release.publish') {
      // Terminal: the tag and release are recorded, or the failure is on the desk with Retry (no blind redelivery).
      await completeCommand(this.ctx.pool, msg.commandId, true, undefined, this.ctx.clock.now());
      await applyReleasePublishResult(
        this.ctx,
        conn.workstationId,
        cmd.payload,
        msg.ok,
        msg.result,
        msg.error,
      );
    } else if (cmd?.type === 'repo.bump_submodule') {
      // Terminal: the pin is moved (the environments deploy the commit it answers with), not there to move (they deploy as
      // they are), or a desk notice says why not. A redelivered command is harmless: an unchanged pin answers the same head.
      await completeCommand(this.ctx.pool, msg.commandId, true, undefined, this.ctx.clock.now());
      await applySubmodulePinResult(this.ctx, cmd.payload, msg.ok, msg.result, msg.error);
    } else if (cmd?.type === 'repair.run') {
      // Terminal and at most once: Ada's repair answered (done, nothing to do, refused, failed); she is woken with it.
      await completeCommand(this.ctx.pool, msg.commandId, true, undefined, this.ctx.clock.now());
      await applyAdaRepairResult(this.ctx, cmd.payload, msg.ok, msg.result, msg.error);
    } else if (cmd?.type === 'claude.account.ensure') {
      // Terminal: provisioning answered (ready, awaiting login, needs the owner, failed); never retried blindly.
      await completeCommand(this.ctx.pool, msg.commandId, true, undefined, this.ctx.clock.now());
      await applyAccountEnsureResult(
        this.ctx,
        conn.workstationId,
        cmd.payload,
        msg.ok,
        msg.result,
        msg.error,
      );
    } else if (cmd?.type === 'safety.request') {
      // Terminal: applied on the computer after its passkey, or why nothing changed (refused, expired, stale, failed)
      await completeCommand(this.ctx.pool, msg.commandId, true, undefined, this.ctx.clock.now());
      await applySafetyRequestResult(this.ctx, msg.commandId, msg.ok, msg.result, msg.error);
    } else if (cmd?.type === 'runner.update.check') {
      // Terminal: the outcome (up to date, found, paused, disabled, failed) is stored for the Workstations page.
      await completeCommand(this.ctx.pool, msg.commandId, true, undefined, this.ctx.clock.now());
      await applyUpdateCheckResult(this.ctx, conn.workstationId, msg.ok, msg.result, msg.error);
    } else if (
      cmd?.type === 'runner.diagnostics' ||
      cmd?.type === 'deploy.scripts' ||
      cmd?.type === 'recipe.files'
    ) {
      // Terminal: the CEO's call is waiting on the row. The answer is kept on it until read (operational data, never an event).
      if (msg.ok && msg.result !== undefined)
        await exec(this.ctx.pool, `UPDATE runner_commands SET result=$2::jsonb WHERE id=$1`, [
          msg.commandId,
          JSON.stringify(msg.result),
        ]);
      if (msg.ok) await completeCommand(this.ctx.pool, msg.commandId, true, undefined, this.ctx.clock.now());
      else
        await failCommandFinal(
          this.ctx.pool,
          msg.commandId,
          msg.error ?? 'the runner refused',
          this.ctx.clock.now(),
        );
    } else if (cmd?.type === 'github.access') {
      // Terminal: a refusal by the computer's access rules cannot change on a retry; the page shows its reason.
      if (msg.ok) await completeCommand(this.ctx.pool, msg.commandId, true, undefined, this.ctx.clock.now());
      else await failCommandFinal(this.ctx.pool, msg.commandId, msg.error ?? 'refused', this.ctx.clock.now());
    } else if (cmd?.type === 'rights.verify') {
      // Terminal. A failed or unreadable answer is kept on the command so the Workstations page can show it.
      const problem = await applyRightsResult(this.ctx, conn.workstationId, msg.ok, msg.result, msg.error);
      if (problem)
        await exec(
          this.ctx.pool,
          `UPDATE runner_commands SET status='failed', last_error=$2, done_at=$3 WHERE id=$1`,
          [msg.commandId, problem.slice(0, 500), this.ctx.clock.now()],
        );
      else await completeCommand(this.ctx.pool, msg.commandId, true, undefined, this.ctx.clock.now());
    } else if (cmd?.type === 'run.start') {
      // Terminal: the runner is preparing the worktrees, or says why not (the environment then fails).
      await completeCommand(this.ctx.pool, msg.commandId, true, undefined, this.ctx.clock.now());
      await applyRunStartResult(this.ctx, conn.workstationId, cmd.payload, msg.ok, msg.result, msg.error);
    } else if (cmd?.type === 'run.restart') {
      // Terminal: the runner started the restart, or says why not (shown on the environment).
      await completeCommand(this.ctx.pool, msg.commandId, true, undefined, this.ctx.clock.now());
      await applyRunRestartResult(this.ctx, conn.workstationId, cmd.payload, msg.ok, msg.result, msg.error);
    } else if (cmd?.type === 'repo.sync') {
      // Terminal: the answer is the branch's state; "could not move it" is an answer, not a failure.
      await completeCommand(this.ctx.pool, msg.commandId, true, undefined, this.ctx.clock.now());
      if (msg.ok)
        await applyRepoSyncStatus(this.ctx, conn.workstationId, msg.result, {
          expectedRepoId: typeof cmd.payload?.repoId === 'string' ? cmd.payload.repoId : undefined,
        });
    } else if (cmd?.type === 'graph.org') {
      // Terminal: the organization graph is built in the vault; the answer is counts and is only logged. A request that
      // came in while it ran built nothing yet: it is asked again now.
      await completeCommand(this.ctx.pool, msg.commandId, true, undefined, this.ctx.clock.now());
      if (cmd.payload.dirty === true && typeof cmd.payload.orgId === 'string')
        await dispatchOrgGraph(this.ctx, cmd.payload.orgId).catch((err) =>
          this.ctx.log.warn({ err }, 'could not queue the organization graph build'),
        );
    } else if (cmd?.type === 'graph.index' || cmd?.type === 'graph.update') {
      // Terminal: the answer becomes graph STATUS (an event with ids and counts); a failure is retried by the hello pass.
      await completeCommand(this.ctx.pool, msg.commandId, true, undefined, this.ctx.clock.now());
      await applyGraphResult(this.ctx, conn.workstationId, cmd.payload, msg.ok, msg.result, cmd.type);
    } else if (cmd?.type === 'org.folder') {
      // Terminal: a refusal is an answer; its reason shows on the Workstations page until the next success.
      await completeCommand(this.ctx.pool, msg.commandId, true, undefined, this.ctx.clock.now());
      await applyOrgFolderResult(this.ctx, conn.workstationId, cmd.payload, msg.ok, msg.result, msg.error);
    } else if (cmd?.type?.startsWith('integration.')) {
      // Terminal: every answer (a status, a refusal sentence) is applied once and never retried blindly. The payload may
      // hold a sealed envelope: it is emptied here.
      await completeCommand(this.ctx.pool, msg.commandId, true, undefined, this.ctx.clock.now());
      await applyIntegrationCommandResult(
        this.ctx,
        conn.workstationId,
        { id: msg.commandId, type: cmd.type, payload: cmd.payload },
        msg.ok,
        msg.result,
        msg.error,
      );
    } else if (cmd?.type?.startsWith('storage.')) {
      // Terminal: a typed refusal is an answer. The payload may hold a sealed envelope: it is emptied here.
      await completeCommand(this.ctx.pool, msg.commandId, true, undefined, this.ctx.clock.now());
      await applyStorageCommandResult(
        this.ctx,
        conn.workstationId,
        { id: msg.commandId, type: cmd.type, payload: cmd.payload },
        msg.ok,
        msg.result,
        msg.error,
      );
    } else if (cmd?.type === 'recipe.inspect') {
      // Terminal: what the workstation found in `delivery/` is recorded as an observation.
      await completeCommand(this.ctx.pool, msg.commandId, true, undefined, this.ctx.clock.now());
      await applyInspectResult(this.ctx, conn.workstationId, cmd.payload, msg.ok, msg.result);
    } else if (cmd?.type === 'recipe.write') {
      // Terminal: the files were written (and are observed so the Owner can approve them) or refused with a reason.
      await completeCommand(this.ctx.pool, msg.commandId, true, undefined, this.ctx.clock.now());
      await applyWriteResult(
        this.ctx,
        conn.workstationId,
        cmd.payload,
        msg.ok,
        msg.result,
        msg.commandId,
        msg.error,
      );
    } else if (cmd?.type === 'ci.inspect') {
      // Terminal: what the workstation found in `delivery/ci/` is recorded per file.
      await completeCommand(this.ctx.pool, msg.commandId, true, undefined, this.ctx.clock.now());
      await applyCiInspectResult(this.ctx, conn.workstationId, cmd.payload, msg.ok, msg.result);
    } else if (cmd?.type === 'ci.write') {
      // Terminal: the file was written (and is observed so the Owner can approve it) or refused with a reason.
      await completeCommand(this.ctx.pool, msg.commandId, true, undefined, this.ctx.clock.now());
      await applyCiWriteResult(
        this.ctx,
        conn.workstationId,
        cmd.payload,
        msg.ok,
        msg.result,
        msg.commandId,
        msg.error,
      );
    } else if (cmd?.type === 'ci.run') {
      // Terminal: the run's per-job result (or why it could not run) is recorded; an error is never reused.
      await applyCiRunResult(
        this.ctx,
        conn.workstationId,
        msg.commandId,
        cmd.payload,
        msg.ok,
        msg.result,
        msg.error,
      );
    } else if (cmd?.type === 'postmerge.run') {
      // Terminal: the suites of the post-merge unit run are recorded and the waiting run (if any) goes next.
      await applyPostMergeRunResult(
        this.ctx,
        conn.workstationId,
        msg.commandId,
        cmd.payload,
        msg.ok,
        msg.result,
        msg.error,
      );
    } else if (cmd?.type === 'testrun.request') {
      // Terminal: an agent's test run ended; its result and logs become proof on the card.
      await applyAgentTestRunResult(
        this.ctx,
        conn.workstationId,
        msg.commandId,
        cmd.payload,
        msg.ok,
        msg.result,
        msg.error,
      );
    } else if (cmd?.type === 'mergecheck.run') {
      // Terminal: the merge-check job of a lane ended; the lane takes its next step (land, split, back to Build).
      await applyMergeCheckResult(
        this.ctx,
        conn.workstationId,
        msg.commandId,
        cmd.payload,
        msg.ok,
        msg.result,
        msg.error,
      );
    } else if (cmd?.type === 'mergecheck.land') {
      // Terminal: the tested chain landed (each card finalized as today), or the base moved and the lane tests again.
      await applyMergeCheckLandResult(
        this.ctx,
        conn.workstationId,
        msg.commandId,
        cmd.payload,
        msg.ok,
        msg.result,
        msg.error,
      );
    } else if (cmd?.type === 'suite.run') {
      // Terminal: the regression suite job ended (done, timed out, not run); an interrupted one is sent again.
      await applySuiteJobResult(
        this.ctx,
        conn.workstationId,
        msg.commandId,
        cmd.payload,
        msg.ok,
        msg.result,
        msg.error,
      );
    } else if (cmd?.type === 'deploy.probe') {
      // Terminal: a probe is read-only and cheap, the wizard asks again with "Check again".
      await completeCommand(this.ctx.pool, msg.commandId, true, undefined, this.ctx.clock.now());
      await applyProbeResult(this.ctx, conn.workstationId, cmd.payload, msg.ok, msg.result, msg.error);
    } else if (
      cmd?.type === 'deploy.hostkey' ||
      cmd?.type === 'deploy.key' ||
      cmd?.type === 'deploy.connect' ||
      cmd?.type === 'deploy.revoke' ||
      cmd?.type === 'deploy.prepare'
    ) {
      // Terminal: an answer (a refusal, a wrong password) is shown to the person, never retried blindly. The sealed
      // sign-in of deploy.connect is forgotten here whatever the answer was.
      await completeCommand(this.ctx.pool, msg.commandId, true, undefined, this.ctx.clock.now());
      await applyConnectResult(
        this.ctx,
        conn.workstationId,
        { id: msg.commandId, type: cmd.type, payload: cmd.payload },
        msg.ok,
        msg.result,
        msg.error,
      );
    } else if (cmd?.type === 'deploy.move') {
      // Terminal: an answer (a refusal, a failed backup) is shown to the person; a step is never retried blindly.
      await completeCommand(this.ctx.pool, msg.commandId, true, undefined, this.ctx.clock.now());
      await applyMoveResult(
        this.ctx,
        conn.workstationId,
        { id: msg.commandId, payload: cmd.payload },
        msg.ok,
        msg.result,
        msg.error,
      );
    } else if (cmd?.type === 'deploy.exec') {
      // Terminal whatever the answer: a refusal or a failed deploy is an ANSWER, never a blind retry of a deploy.
      await completeCommand(this.ctx.pool, msg.commandId, true, undefined, this.ctx.clock.now());
      await applyDeployResult(this.ctx, conn.workstationId, cmd.payload, msg.ok, msg.result, msg.error);
    } else if (cmd?.type === 'deploy.secret.set') {
      // The ciphertext is forgotten whatever the answer was.
      await completeCommand(this.ctx.pool, msg.commandId, true, undefined, this.ctx.clock.now());
      await applyDeploySecretResult(
        this.ctx,
        conn.workstationId,
        msg.commandId,
        cmd.payload,
        msg.ok,
        msg.result,
      );
    } else if (cmd?.type === 'app.access_check') {
      // Which project repositories the app reaches: states and value-free reasons only.
      await completeCommand(this.ctx.pool, msg.commandId, true, undefined, this.ctx.clock.now());
      await applyAppAccessCheckResult(
        this.ctx,
        conn.workstationId,
        cmd.payload,
        msg.ok,
        msg.result,
        msg.error,
      );
    } else if (cmd?.type === 'app.connect' || cmd?.type === 'app.test') {
      // The sealed key is forgotten whatever the answer was; only facts (identity, typed error) are kept.
      await completeCommand(this.ctx.pool, msg.commandId, true, undefined, this.ctx.clock.now());
      await this.ctx.pool.query(`UPDATE runner_commands SET payload='{}'::jsonb WHERE id=$1`, [
        msg.commandId,
      ]);
      await applyAppCommandResult(
        this.ctx,
        conn.workstationId,
        msg.commandId,
        cmd.type,
        cmd.payload,
        msg.ok,
        msg.result,
      );
    } else if (cmd?.type === 'provider.key.set' || cmd?.type === 'provider.key.clear') {
      // The sealed key is forgotten whatever the answer was; only the fact is kept for the page.
      await completeCommand(this.ctx.pool, msg.commandId, true, undefined, this.ctx.clock.now());
      await applyProviderKeyResult(
        this.ctx,
        conn.workstationId,
        msg.commandId,
        cmd.payload,
        msg.ok,
        msg.result,
      );
    } else if (cmd?.type === 'provider.account.promote') {
      // done when the swap happened; a refusal ends as failed at once (it is never retried: a retry could swap twice)
      const swapped = msg.ok && (msg.result as { ok?: boolean } | undefined)?.ok !== false;
      if (swapped) await completeCommand(this.ctx.pool, msg.commandId, true, undefined, this.ctx.clock.now());
      else
        await failCommandFinal(
          this.ctx.pool,
          msg.commandId,
          String((msg.result as { error?: string } | undefined)?.error ?? 'the workstation could not do it'),
          this.ctx.clock.now(),
        );
      applyPromoteResult(this.ctx, conn.workstationId, cmd.payload, msg.ok, msg.result);
    } else if (cmd?.type === 'pack.credential.set') {
      // The sealed deploy key or token is forgotten whatever the answer was; only the fact is kept.
      await completeCommand(this.ctx.pool, msg.commandId, true, undefined, this.ctx.clock.now());
      await applyPackCredentialResult(
        this.ctx,
        conn.workstationId,
        msg.commandId,
        cmd.payload,
        msg.ok,
        msg.result,
      );
    } else if (cmd?.type === 'pack.author.save') {
      // The sealed files are forgotten here; the outcome comes as packs.report (a refusal is an event for the author).
      await completeCommand(this.ctx.pool, msg.commandId, true, undefined, this.ctx.clock.now());
      await applyAuthorSaveResult(
        this.ctx,
        conn.workstationId,
        msg.commandId,
        cmd.payload,
        msg.ok,
        msg.result,
      );
    } else if (cmd?.type === 'pack.read') {
      // Sealed to the editor's one-time key: held in memory for the page, never stored.
      await completeCommand(this.ctx.pool, msg.commandId, true, undefined, this.ctx.clock.now());
      applyReadResult(cmd.payload, msg.ok, msg.result);
    } else if (cmd?.type === 'pack.persona.read') {
      await completeCommand(this.ctx.pool, msg.commandId, true, undefined, this.ctx.clock.now());
      await applyPersonaReadResult(
        this.ctx,
        conn.workstationId,
        msg.commandId,
        cmd.payload,
        msg.ok,
        msg.result,
      );
    } else if (cmd?.type === 'pack.bundle.request') {
      await completeCommand(this.ctx.pool, msg.commandId, true, undefined, this.ctx.clock.now());
      await applyBundleRequestResult(
        this.ctx,
        conn.workstationId,
        msg.commandId,
        cmd.payload,
        msg.ok,
        msg.result,
      );
    } else if (cmd?.type === 'pack.bundle.put') {
      // The sealed files are forgotten; the workstation's own report says whether it holds the revision now.
      await completeCommand(this.ctx.pool, msg.commandId, true, undefined, this.ctx.clock.now());
      await exec(this.ctx.pool, `UPDATE runner_commands SET payload='{}'::jsonb WHERE id=$1`, [
        msg.commandId,
      ]);
    } else if (cmd?.type === 'provider.key.reseal') {
      // Terminal: the answer carries the organization key sealed to another runner; it is relayed on, never kept here.
      await completeCommand(this.ctx.pool, msg.commandId, true, undefined, this.ctx.clock.now());
      await applyResealResult(this.ctx, conn.workstationId, cmd.payload, msg.ok, msg.result);
    } else if (cmd?.type === 'env.secret.set') {
      // The ciphertext is forgotten whatever the answer was.
      await completeCommand(this.ctx.pool, msg.commandId, true, undefined, this.ctx.clock.now());
      await applyTargetSecretResult(
        this.ctx,
        conn.workstationId,
        msg.commandId,
        cmd.payload,
        msg.ok,
        msg.result,
      );
    } else if (await applyPasskeyCommandResult(this.ctx, cmd?.type, msg.commandId, msg.ok, msg.error)) {
      // passkey offer, withdrawal or relayed assertion (R22): a refusal is final
    } else {
      await completeCommand(this.ctx.pool, msg.commandId, msg.ok, msg.error, this.ctx.clock.now());
    }
  }

  /**
   * The detected plan of an account changed (an upgrade picked up by a new sign-in): a plan chosen by hand for it is
   * asked again. An unchanged report changes nothing. A failure is logged and never fails the report.
   */
  private async resetChosenPlansOnNewDetection(conn: RunnerConn, before: unknown, after: unknown) {
    const targets = detectedPlanChanges(before, after);
    if (targets.length === 0) return;
    await withAppendTx(this.ctx.pool, (tx) =>
      clearAiPlanChoicesOnNewSignIn(this.ctx, tx, conn.workstationId, targets),
    ).catch((err) => this.ctx.log.warn({ err }, 'AI plan choices not reset'));
  }

  private async runtimesReport(conn: RunnerConn, runtimes: RunnerToServerOf<'hello'>['runtimes']) {
    const { ctx } = this;
    const before = await one(ctx.pool, 'SELECT runtimes FROM workstations WHERE id=$1', [conn.workstationId]);
    await exec(ctx.pool, 'UPDATE workstations SET runtimes=$2 WHERE id=$1', [
      conn.workstationId,
      JSON.stringify(runtimes),
    ]);
    await alignDevopsRuntime(ctx, conn.workstationId, runtimes);
    await this.resetChosenPlansOnNewDetection(conn, before?.runtimes, runtimes);
    await syncClaudeAuthNotice(ctx, { id: conn.workstationId, userId: conn.userId }, runtimes).catch(
      () => {},
    );
    await syncClaudeUsageNotice(ctx, { id: conn.workstationId, userId: conn.userId }, runtimes).catch(
      () => {},
    );
    await syncClaudeAccountNotices(ctx, { id: conn.workstationId, userId: conn.userId }, runtimes).catch(
      () => {},
    );
    await syncProviderAccountNotices(
      ctx,
      { id: conn.workstationId, userId: conn.userId },
      runtimes as never,
    ).catch(() => {});
    const brief = (
      rs: Array<{
        id: string;
        available: boolean;
        sandbox?: string;
        auth?: string;
        usage?: string;
        limitedUntil?: string;
        accounts?: Array<{ key: string; login: string; usage: string; limitedUntil?: string }>;
      }>,
    ) =>
      rs.map((r) => ({
        id: r.id,
        available: r.available,
        ...(r.sandbox ? { sandbox: r.sandbox } : {}),
        ...(r.auth ? { auth: r.auth } : {}),
        ...(r.usage === 'limited' ? { usage: r.usage, limitedUntil: r.limitedUntil } : {}),
        // Per Claude account (docs/design/claude-accounts.md 2.6): a live refresh of the Workstations page.
        ...(r.accounts
          ? {
              accounts: r.accounts.map((a) => ({
                key: a.key,
                login: a.login,
                usage: a.usage,
                ...(a.usage === 'limited' && a.limitedUntil ? { limitedUntil: a.limitedUntil } : {}),
              })),
            }
          : {}),
      }));
    const now = brief(runtimes);
    if (JSON.stringify(brief(before?.runtimes ?? [])) === JSON.stringify(now)) return;
    await ctx.store.append([
      {
        streamId: streamId.workstation(conn.workstationId),
        event: {
          type: 'WorkstationRuntimesChanged',
          payload: { workstationId: conn.workstationId, runtimes: now },
        },
        actor: SYSTEM_ACTOR,
        scope: userScope(conn.userId),
      },
    ]);
  }

  // ------------------------------------------------------------------------------------ hello

  private async hello(conn: RunnerConn, msg: RunnerToServerOf<'hello'>) {
    const { ctx } = this;
    const now = ctx.clock.now();
    conn.helloAt = now;
    // The owner's choice on the Workstations page wins over what the runner reports from its config (backlog #76).
    conn.reportedMaxShifts = msg.maxConcurrentShifts;
    const limitRow = await one(
      ctx.pool,
      'SELECT shift_limit, shift_limit_unlimited, disk_warn_gb, disk_stop_gb, runtimes FROM workstations WHERE id=$1',
      [conn.workstationId],
    );
    const setting = shiftLimitSettingOf(limitRow ?? {});
    conn.maxShifts = effectiveShiftLimit(ctx, setting, msg.maxConcurrentShifts);
    conn.limitSource = shiftLimitSourceFor(ctx, setting);
    conn.limitChangedAt = now;
    conn.reportsShiftLimit = (msg.capabilities ?? []).includes(SHIFT_LIMIT_REPORT_CAPABILITY);
    conn.namesRejectLimits = (msg.capabilities ?? []).includes(REJECT_LIMIT_CAPABILITY);
    conn.pushesDevopsState = (msg.capabilities ?? []).includes(DEVOPS_STATE_CAPABILITY);
    conn.relaysHeldDeny = (msg.capabilities ?? []).includes(HELD_DENY_CAPABILITY);
    conn.lastRepos = msg.repos;
    conn.lastBrokenRepos = msg.brokenRepos ?? [];
    // 1.10.0 (R18-S): what the runner decides itself. A runner that reports any of it keeps its grants locally, so the
    // web shows "confirm on the workstation" for them. The held list arrives with `approvals.held`.
    conn.setupPending = msg.setupPending === true;
    conn.startupRefused = msg.startupRefused ?? undefined;
    conn.heldItems = [];
    conn.localSteps = [];
    conn.localStepsReported = false;
    conn.local = msg.local ?? undefined;
    conn.localPolicy = msg.setupPending !== undefined || msg.startupRefused !== undefined;
    conn.helloShiftIds = msg.activeShifts.map((s) => s.shiftId);
    conn.helloHeldShiftIds = msg.heldShifts ?? [];
    conn.helloChatIds = msg.activeChats ?? [];
    const install = runnerInstallOf(msg.local);
    await exec(
      ctx.pool,
      // runner_update is cleared: a runner that can update itself reports it again right after `welcome`. The start-up
      // refusal is kept after the runner exits (it connects only to say why), and cleared by a hello without one.
      `UPDATE workstations SET runtimes=$2, runner_version=$3, hostname=$4, platform=$5, last_seen_at=$6, runner_update=NULL, integrations_version=$7, startup_refused=$8, runner_build=$9, runner_build_stamp=$10, runner_install=$11, runner_instance=$12, runner_short_cli=$13 WHERE id=$1`,
      [
        conn.workstationId,
        JSON.stringify(msg.runtimes),
        msg.runnerVersion,
        msg.hostname,
        msg.platform,
        now,
        msg.integrationsVersion ?? null,
        msg.startupRefused ?? null,
        // a hello without a build clears it: another runner may now serve this workstation
        msg.build?.sha8 ?? null,
        msg.build?.stamp ?? null,
        // how the Guildwise app is installed there, for the restart step of an offline computer; a hello without a
        // command clears it, so it is never stale
        install?.kind ?? null,
        install?.instance ?? null,
        // its short command, shown for this computer while it is offline (validated again on read)
        msg.local?.shortCli && SHORT_CLI_RE.test(msg.local.shortCli) ? msg.local.shortCli : null,
      ],
    );
    conn.seenWrittenAt = now.getTime();
    // The workstation sealing key (still named sudoKey): secrets are encrypted with it; the private half stays on the runner.
    conn.setupCapable = !!msg.sudoKey;
    if (msg.sudoKey)
      await exec(
        ctx.pool,
        `INSERT INTO workstation_keys (workstation_id, key_id, public_key, updated_at) VALUES ($1,$2,$3,$4)
         ON CONFLICT (workstation_id) DO UPDATE SET key_id=EXCLUDED.key_id, public_key=EXCLUDED.public_key, updated_at=EXCLUDED.updated_at`,
        [conn.workstationId, msg.sudoKey.keyId, msg.sudoKey.publicKey, now],
      );
    await exec(
      ctx.pool,
      `INSERT INTO workstation_capabilities (workstation_id, capabilities, max_run_environments, updated_at)
       VALUES ($1,$2::text[],$3,$4)
       ON CONFLICT (workstation_id) DO UPDATE SET capabilities=EXCLUDED.capabilities,
         max_run_environments=EXCLUDED.max_run_environments, updated_at=EXCLUDED.updated_at`,
      [conn.workstationId, msg.capabilities ?? [], msg.maxRunEnvironments ?? null, now],
    );
    // Office work only (or full again after setup was rerun): the hello is authoritative after pairing. Only a Windows
    // runner can be office only (the same rule as pairing): any other platform is always full.
    await syncWorkstationMode(ctx, conn.workstationId, officeFromHello(msg));
    ctx.services.browser.resendRunFollows(conn.workstationId);
    // `welcome` carries the shift limit: an older, unanswered `shifts.limit` must not be replayed over it.
    await dropStaleShiftLimitCommands(ctx.pool, conn.workstationId);
    await exec(
      ctx.pool,
      `UPDATE runner_commands SET status='failed', last_error='superseded'
        WHERE workstation_id=$1 AND type='runner.pin' AND status IN ('pending','sent')`,
      [conn.workstationId],
    );
    // A runner without `local-vault:1` (0.1.31) does not know the graph commands: none waits for it (a capable one is asked
    // again by the hello pass).
    if (!(msg.capabilities ?? []).includes(LOCAL_VAULT_CAPABILITY))
      await exec(
        ctx.pool,
        `UPDATE runner_commands SET status='failed', last_error='superseded'
          WHERE workstation_id=$1 AND type IN ('graph.index','graph.update','graph.org') AND status IN ('pending','sent')`,
        [conn.workstationId],
      );
    // Capability packs: a runner that holds them gets the full list again on every connection (its state may be stale).
    if ((msg.capabilities ?? []).includes(PACKS_CAPABILITY))
      await queuePacksSync(ctx.pool, conn.workstationId).catch((err) =>
        ctx.log.warn({ err }, 'packs.sync not queued'),
      );
    // An authored organization pack lives on its author's workstation: the others may be waiting for its files.
    if ((msg.capabilities ?? []).includes(PACK_AUTHORING_CAPABILITY))
      await relayForAuthor(ctx, conn.workstationId).catch((err) =>
        ctx.log.warn({ err }, 'authored pack files not relayed'),
      );
    // Whatever the previous connection was sent may not have arrived: it is due again on this one.
    await requeueSentCommands(ctx.pool, conn.workstationId);
    // An `org.facts` that waited while this computer was away may hold older values than the `welcome` that comes first:
    // it is made again, so what is delivered after `welcome` holds the values of now.
    if (
      (msg.capabilities ?? []).includes(ORG_FACTS_CAPABILITY) &&
      (await orgFactsWaiting(ctx.pool, conn.workstationId))
    )
      await queueOrgFacts(ctx, conn.workstationId).catch((err) =>
        ctx.log.warn({ err }, 'org.facts not refreshed'),
      );
    await this.matchRepos(conn);
    await recordRepoCatalog(ctx.pool, conn.workstationId, msg.repoCatalog, now);
    await this.recordVaults(conn, msg.vaults);
    await alignDevopsRuntime(ctx, conn.workstationId, msg.runtimes);
    await this.resetChosenPlansOnNewDetection(conn, limitRow?.runtimes, msg.runtimes);
    // easy-runner-setup: the approvals page could not start (another program holds its port), or runs again
    await syncWindowErrorNotice(
      ctx,
      { id: conn.workstationId, userId: conn.userId },
      msg.local ?? undefined,
    ).catch(() => {});
    await syncClaudeAuthNotice(ctx, { id: conn.workstationId, userId: conn.userId }, msg.runtimes).catch(
      () => {},
    );
    await syncClaudeUsageNotice(ctx, { id: conn.workstationId, userId: conn.userId }, msg.runtimes).catch(
      () => {},
    );
    // Accounts that projects name but this runner does not report are asked for (at most once a day per key); they
    // are delivered with the other pending commands once the connection is reconciled.
    await queueMissingAccountEnsures(
      ctx,
      conn.workstationId,
      new Set(
        (msg.runtimes.find((r) => r.id === 'claude-code')?.accounts ?? []).map((a: { key: string }) => a.key),
      ),
      msg.capabilities ?? [],
    ).catch((err) => ctx.log.warn({ err }, 'claude.account.ensure not queued'));
    await syncClaudeAccountNotices(ctx, { id: conn.workstationId, userId: conn.userId }, msg.runtimes).catch(
      () => {},
    );
    await syncProviderAccountNotices(
      ctx,
      { id: conn.workstationId, userId: conn.userId },
      msg.runtimes as never,
    ).catch(() => {});
    await ctx.store.append([
      {
        streamId: streamId.workstation(conn.workstationId),
        event: {
          type: 'WorkstationConnected',
          payload: { workstationId: conn.workstationId, runnerVersion: msg.runnerVersion },
        },
        actor: SYSTEM_ACTOR,
        scope: userScope(conn.userId),
      },
    ]);
    this.send(conn, 'welcome', {
      workstationId: conn.workstationId,
      serverTime: now.toISOString(),
      heartbeatSec: HEARTBEAT_SEC,
      limits: {
        maxConcurrentShifts: conn.maxShifts,
        shiftLimit: setting,
        ...(conn.limitSource ? { source: conn.limitSource } : {}),
      },
      // Safe mode: the runner version this workstation is pinned to (the runner's updater follows it, not the latest).
      runnerPin: await pinForWelcome(ctx.pool, conn.workstationId),
      features: [
        PREFLIGHT_STATES_FEATURE,
        CHAT_ACTIVITY_FEATURE,
        CHAT_PROFILE_FEATURE,
        DEVOPS_PARK_FEATURE,
        SAFETY_STATE_FEATURE,
        INVOLVEMENT_CHOICE_FEATURE,
        MAINTENANCE_FEATURE,
        REPAIR_FEATURE,
        RUN_USAGE_FEATURE,
        RUN_STATUS_ACK_FEATURE,
        DELEGATE_GRANTS_FEATURE,
        CAPABILITY_REGISTRY_FEATURE,
        PACKS_CAPABILITY,
        RELAY_FEATURE,
        RELAY_FORGE_HINT_FEATURE,
        POST_MERGE_PROGRESS_FEATURE,
        TOOL_POLICY_FEATURE,
        TOOL_ANSWER_FEATURE,
        SHORT_CLI_FEATURE,
        DISK_GUARD_FEATURE,
      ],
      // The owner's low-disk limits (null: not chosen; the runner's config or the default applies).
      diskLimits: diskLimitsWire(limitRow ?? {}),
      // R21, R27: the runner then refuses to start as a root-equivalent user, whatever its local policy says.
      ...((await securitySetting(ctx, 'requireSignedRunners')) ? { requireSignedRunners: true } : {}),
      // easy-runner-setup: names for `guildwise-runner setup` (refreshed on every connect; never a grant)
      ...(await setupOffersFor(ctx.pool, conn.workstationId)
        .then((setupOffers) => ({ setupOffers }))
        .catch(() => ({}))),
    });
    await sendStorageSync(ctx, conn.workstationId).catch((err) =>
      ctx.log.warn({ err }, 'storage sync not queued'),
    );
    await sendAppSync(ctx, conn.workstationId).catch((err) => ctx.log.warn({ err }, 'app sync not queued'));
    // With nothing in the runner's outbox there is nothing to wait for; otherwise reconcile on outbox.flushed.
    if (msg.outboxPending === 0) await this.reconcile(conn);
  }

  /** Reconciliation after (re)connect, once the runner has resent its outbox (docs/ARCHITECTURE.md section 11.2). */
  async reconcile(conn: RunnerConn) {
    const { ctx } = this;
    if (conn.reconciled) return;
    conn.reconciled = true;
    ctx.services.formsOffline?.onReconnect(conn.workstationId);
    const helloAt = conn.helloAt ?? ctx.clock.now();
    const known = new Set(conn.helloShiftIds);
    const lost = await rows(
      ctx.pool,
      `SELECT c.id FROM cards c WHERE c.claim_workstation_id=$1 AND c.claim_id IS NOT NULL AND c.claimed_at <= $2`,
      [conn.workstationId, helloAt],
    );
    for (const c of lost) {
      await withAppendTx(ctx.pool, async (tx) => {
        const card = (await tx.query('SELECT * FROM cards WHERE id=$1 FOR UPDATE', [c.id])).rows[0];
        if (
          !card?.claim_id ||
          card.claim_workstation_id !== conn.workstationId ||
          known.has(card.claim_shift_id)
        )
          return;
        await ctx.store.append(
          await releaseClaimEvents(
            tx,
            card,
            'runner_lost_shift',
            'The runner reconnected without this shift; the card is back in the queue.',
            'lost',
          ),
          { tx },
        );
      });
    }
    // Shifts the runner still runs but the server no longer holds.
    for (const shiftId of known) await this.stopIfClaimLost(conn, shiftId);
    // Shifts the runner holds for a local yes stay open: they are not running, but the runner still knows them.
    await this.reconcileDevops(conn, new Set([...known, ...(conn.helloHeldShiftIds ?? [])]), helloAt);
    await this.reconcileQuestions(conn, known, helloAt);
    await this.reconcileBaTasks(conn, known, helloAt);
    await this.reconcileCeo(conn, known, helloAt);
    // CEO owner and order turns the runner no longer holds are over; messages that queued meanwhile go out in order.
    await ctx.services.chat.reconcileCeoTurns(conn.workstationId, conn.helloChatIds ?? [], helloAt);
    // @agent mentions the server lost track of (it restarted while they ran) end as failed, with a comment saying so.
    await ctx.services.chat.recoverMentions(conn.workstationId, helloAt);
    // Session turns the runner no longer holds go back to the queue; queued ones go out.
    await ctx.services.sessions.onReconnect(conn.workstationId, conn.helloChatIds ?? [], helloAt);
    await announceRestart(ctx, conn.workstationId);
    await ctx.services.chat.onReconnect(conn.workstationId, conn.helloChatIds ?? []);
    // The owner's first workstation holds the automatic local vaults of the projects that have none (graphs design 3).
    await ensureProjectVaultsForWorkstation(ctx, conn.workstationId);
    await queueVaultConfigure(ctx, ctx.pool, conn.workstationId);
    // after the vault configuration, so the runner knows the vault when it gets the index request
    await seedProjectGraphs(ctx, conn.workstationId).catch((err) =>
      ctx.log.warn({ err }, 'could not queue the project graph indexes'),
    );
    await queueApprovedFor(ctx, conn.userId, conn.workstationId);
    // Stops whose final status was lost: run.stop once more for this workstation's long-stopping environments.
    await resendStuckStopsOnReconnect(ctx, conn.workstationId).catch((err) =>
      ctx.log.warn({ err }, 'stuck stops not re-sent on reconnect'),
    );
    await this.deliverPending(conn.workstationId);
    ctx.services.dispatcher.trigger();
  }

  /**
   * Vault clones the runner reports in `hello` (their local paths) for the vaults it may sync. A vault the user may not
   * report on is skipped (GWP-573), the same rule as `vault.status`.
   */
  private async recordVaults(
    conn: RunnerConn,
    vaults: Array<{ vaultId: string; localPath: string; clean: boolean }>,
  ): Promise<void> {
    for (const v of vaults) {
      if (!UUID_RE.test(v.vaultId)) continue;
      const refused = await vaultReportRefusal(this.ctx.pool, conn.workstationId, v.vaultId);
      if (refused) {
        this.ctx.log.warn(
          { workstationId: conn.workstationId, userId: conn.userId, vaultId: v.vaultId, check: refused },
          `hello vault refused: ${refused}`,
        );
        continue;
      }
      await exec(
        this.ctx.pool,
        `INSERT INTO workstation_vaults (workstation_id, vault_id, local_path)
         SELECT $1, v.id, $3 FROM vaults v WHERE v.id = $2
         ON CONFLICT (workstation_id, vault_id) DO UPDATE SET local_path = EXCLUDED.local_path`,
        [conn.workstationId, v.vaultId, v.localPath],
      );
    }
  }

  /** DevOps shifts the server holds as running but the reconnected runner does not: requeue their requests. */
  private async reconcileDevops(conn: RunnerConn, known: Set<string>, helloAt: Date): Promise<void> {
    const { ctx } = this;
    const open = await rows(
      ctx.pool,
      `SELECT id FROM shifts WHERE workstation_id=$1 AND kind='devops' AND status <> 'ended' AND started_at <= $2`,
      [conn.workstationId, helloAt],
    );
    for (const s of open) {
      if (known.has(s.id)) continue;
      await withAppendTx(ctx.pool, async (tx) => {
        const shift = await one(tx, `SELECT * FROM shifts WHERE id=$1 AND status <> 'ended'`, [s.id]);
        if (shift) await ctx.store.append(await endDevopsShift(tx, shift, 'lost'), { tx });
      });
    }
  }

  /** Question shifts the server holds as running but the reconnected runner does not: they ended with the runner. */
  private async reconcileQuestions(conn: RunnerConn, known: Set<string>, helloAt: Date): Promise<void> {
    const { ctx } = this;
    const open = await rows(
      ctx.pool,
      `SELECT id FROM shifts WHERE workstation_id=$1 AND kind='question' AND status <> 'ended' AND started_at <= $2`,
      [conn.workstationId, helloAt],
    );
    for (const s of open) {
      if (known.has(s.id)) continue;
      await withAppendTx(ctx.pool, async (tx) => {
        const shift = await one(tx, `SELECT * FROM shifts WHERE id=$1 AND status <> 'ended'`, [s.id]);
        if (shift) await ctx.store.append(endQuestionShift(shift, 'lost'), { tx });
      });
    }
  }

  /** BA task shifts the server holds as running but the reconnected runner does not: the task goes back to the queue. */
  private async reconcileBaTasks(conn: RunnerConn, known: Set<string>, helloAt: Date): Promise<void> {
    const { ctx } = this;
    const open = await rows(
      ctx.pool,
      `SELECT id, kind FROM shifts WHERE workstation_id=$1 AND kind IN ('ba_task','release_prep') AND status <> 'ended' AND started_at <= $2`,
      [conn.workstationId, helloAt],
    );
    for (const s of open) {
      if (known.has(s.id)) continue;
      await withAppendTx(ctx.pool, async (tx) => {
        const shift = await one(tx, `SELECT * FROM shifts WHERE id=$1 AND status <> 'ended'`, [s.id]);
        if (!shift) return;
        if (shift.kind === 'release_prep') await endReleasePrepShift(ctx, tx, shift, 'lost');
        else await ctx.store.append(await endBaTaskShift(tx, shift, 'lost'), { tx });
      });
    }
  }

  /** CEO shifts the server holds as running but the reconnected runner does not: the batch fails and its wakes go back. */
  private async reconcileCeo(conn: RunnerConn, known: Set<string>, helloAt: Date): Promise<void> {
    const { ctx } = this;
    const open = await rows(
      ctx.pool,
      `SELECT id FROM shifts WHERE workstation_id=$1 AND kind='ceo' AND status <> 'ended' AND started_at <= $2`,
      [conn.workstationId, helloAt],
    );
    for (const s of open) {
      if (known.has(s.id)) continue;
      await withAppendTx(ctx.pool, async (tx) => {
        const shift = await one(tx, `SELECT * FROM shifts WHERE id=$1 AND status <> 'ended'`, [s.id]);
        if (shift)
          await ctx.store.append(
            await endCeoShift(tx, shift, 'lost', {
              error: 'the Guildwise app reconnected without this shift',
              at: ctx.clock.now(),
            }),
            { tx },
          );
      });
    }
  }

  private async stopIfClaimLost(conn: RunnerConn, shiftId: string): Promise<void> {
    const holder =
      (await one(this.ctx.pool, 'SELECT 1 FROM cards WHERE claim_shift_id=$1 AND claim_id IS NOT NULL', [
        shiftId,
      ])) ??
      // A DevOps shift has no card: it is held while its request is running.
      (await one(this.ctx.pool, `SELECT 1 FROM devops_requests WHERE shift_id=$1 AND status='running'`, [
        shiftId,
      ])) ??
      // Question, BA task, CEO and release prep shifts are held while they have not ended (they have no card claim:
      // without this the first heartbeat told the runner to stop them as "claim lost", backlog #79).
      (await one(
        this.ctx.pool,
        `SELECT 1 FROM shifts WHERE id=$1 AND kind IN ('question','ba_task','ceo','release_prep') AND status <> 'ended'`,
        [shiftId],
      ));
    if (holder) return;
    const last = conn.stopSentAt.get(shiftId) ?? 0;
    const now = this.ctx.clock.now().getTime();
    if (now - last < STOP_RESEND_MS) return;
    conn.stopSentAt.set(shiftId, now);
    this.send(conn, 'shift.stop', { shiftId, reason: 'claim_lost' });
  }

  async deliverPending(workstationId: string): Promise<void> {
    const conn = this.ctx.services.runners.get(workstationId);
    if (!conn || conn.socket.readyState !== 1) return;
    for (const c of await claimPendingCommands(this.ctx.pool, workstationId, this.ctx.clock.now())) {
      this.send(conn, 'command', { commandId: c.id, command: c.type, payload: c.payload });
    }
  }

  // --------------------------------------------------------------------------------- heartbeat

  private async heartbeat(conn: RunnerConn, msg: RunnerToServerOf<'heartbeat'>) {
    const { ctx } = this;
    const now = ctx.clock.now();
    const reported = new Set(msg.activeShifts);
    recordEnforcedLimit(conn, msg.load, now);
    recordReportedShifts(conn, msg.activeShifts, msg.load, now, (s) => UUID_RE.test(s));
    await exec(ctx.pool, 'UPDATE workstations SET last_seen_at=$2 WHERE id=$1', [conn.workstationId, now]);
    conn.seenWrittenAt = now.getTime();
    if (msg.activeShifts.length) {
      await exec(
        ctx.pool,
        `UPDATE cards SET lease_expires_at=$3 WHERE claim_workstation_id=$1 AND claim_shift_id = ANY($2::uuid[]) AND claim_id IS NOT NULL`,
        [
          conn.workstationId,
          msg.activeShifts.filter((s) => UUID_RE.test(s)),
          new Date(now.getTime() + 3600_000),
        ],
      );
    }
    // Server holds a running shift the runner does not report for 2 consecutive heartbeats: lost.
    const mine = await rows(
      ctx.pool,
      `SELECT s.id AS shift_id, c.id AS card_id FROM shifts s JOIN cards c ON c.claim_shift_id = s.id AND c.claim_id IS NOT NULL
        WHERE s.workstation_id=$1 AND s.status='running'`,
      [conn.workstationId],
    );
    for (const m of mine) {
      if (reported.has(m.shift_id)) {
        conn.missing.delete(m.shift_id);
        continue;
      }
      const n = (conn.missing.get(m.shift_id) ?? 0) + 1;
      conn.missing.set(m.shift_id, n);
      if (n < LOST_AFTER_MISSED_HEARTBEATS) continue;
      conn.missing.delete(m.shift_id);
      await withAppendTx(ctx.pool, async (tx) => {
        const card = (await tx.query('SELECT * FROM cards WHERE id=$1 FOR UPDATE', [m.card_id])).rows[0];
        if (!card || card.claim_shift_id !== m.shift_id) return;
        await ctx.store.append(
          await releaseClaimEvents(
            tx,
            card,
            'runner_lost_shift',
            'The runner stopped reporting this shift; the card is back in the queue.',
            'lost',
          ),
          { tx },
        );
      });
    }
    // Runner reports shifts the server released: tell it to stop.
    for (const id of reported) if (UUID_RE.test(id)) await this.stopIfClaimLost(conn, id);
  }

  // ----------------------------------------------------------------------------------- progress

  private async progress(conn: RunnerConn, msg: RunnerToServerOf<'shift.progress'>) {
    const { ctx } = this;
    const s = await one(
      ctx.pool,
      'SELECT id, card_id, progress_tail, mcp_calls FROM shifts WHERE id=$1 AND workstation_id=$2',
      [msg.shiftId, conn.workstationId],
    );
    if (!s) return;
    const tail = [...(s.progress_tail as unknown[]), ...msg.items].slice(-50);
    // MCP tools the agent called (server and tool names), tallied for the card's log
    const mcp = mcpCallsIn(msg.items);
    if (mcp.length > 0)
      await exec(ctx.pool, 'UPDATE shifts SET progress_tail=$2, mcp_calls=$3::jsonb WHERE id=$1', [
        s.id,
        JSON.stringify(tail),
        JSON.stringify(mergeMcpCalls((s.mcp_calls ?? []) as McpCall[], mcp)),
      ]);
    else await exec(ctx.pool, 'UPDATE shifts SET progress_tail=$2 WHERE id=$1', [s.id, JSON.stringify(tail)]);
    ctx.services.browser.shiftProgress(s.id, s.card_id, msg.items);
  }

  // ----------------------------------------------------------------------------------- repos

  /** Matches reported repos to project repos of projects the workstation's user is an active member of. */
  async matchRepos(conn: RunnerConn) {
    const { ctx } = this;
    const now = ctx.clock.now();
    const before = new Set(
      (
        await rows(ctx.pool, 'SELECT project_repo_id FROM workstation_repos WHERE workstation_id=$1', [
          conn.workstationId,
        ])
      ).map((r) => r.project_repo_id as string),
    );
    const matched = new Set<string>();
    const brokenHits: BrokenCloneHit[] = [];
    // An office-only workstation is never linked to a repository (no git, no files there), whatever it reports.
    const office =
      (await one(ctx.pool, 'SELECT mode FROM workstations WHERE id=$1', [conn.workstationId]))?.mode ===
      'office';
    const reported = office ? [] : conn.lastRepos;
    await withAppendTx(ctx.pool, async (tx) => {
      await exec(tx, 'DELETE FROM workstation_repos WHERE workstation_id=$1', [conn.workstationId]);
      for (const r of reported) {
        const n = normalizeRemoteUrl(r.remoteUrl);
        const matches = await rows(
          tx,
          `SELECT pr.id FROM project_repos pr
             ${activeMemberJoin('pr.project_id', '$2')}
            WHERE pr.remote_url_normalized = $1 AND pr.removed_at IS NULL`,
          [n, conn.userId],
        );
        for (const m of matches) {
          matched.add(m.id as string);
          await exec(
            tx,
            `INSERT INTO workstation_repos (workstation_id, project_repo_id, local_path, reported_at, git_identity, reviewer_token, reviewer_token_problem, sign_off_required) VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,$8::jsonb)
             ON CONFLICT (workstation_id, project_repo_id) DO UPDATE SET local_path=EXCLUDED.local_path, reported_at=EXCLUDED.reported_at, git_identity=EXCLUDED.git_identity, reviewer_token=EXCLUDED.reviewer_token, reviewer_token_problem=EXCLUDED.reviewer_token_problem, sign_off_required=EXCLUDED.sign_off_required`,
            [
              conn.workstationId,
              m.id,
              r.localPath,
              now,
              r.identity ? JSON.stringify(r.identity) : null,
              // only whether a reviewer token is held and why it cannot be used: never the token
              r.reviewerToken?.present ?? null,
              r.reviewerToken?.problem ?? null,
              r.signOffRequired ? JSON.stringify(r.signOffRequired) : null,
            ],
          );
        }
      }
      // clones where git fails: stored apart from workstation_repos, so no reader counts them as holders
      for (const b of conn.lastBrokenRepos) {
        if (!b.remoteUrlNormalized) continue; // cannot be tied to a project repo
        const matches = await rows(
          tx,
          `SELECT pr.id, pr.name AS repo_name, p.name AS project_name, p.org_id FROM project_repos pr
             JOIN projects p ON p.id = pr.project_id
             ${activeMemberJoin('pr.project_id', '$2')}
            WHERE pr.remote_url_normalized = $1 AND pr.removed_at IS NULL`,
          [normalizeRemoteUrl(b.remoteUrlNormalized), conn.userId],
        );
        for (const m of matches) {
          const row = await one<{ broken_since: Date }>(
            tx,
            `INSERT INTO workstation_broken_repos (workstation_id, project_repo_id, local_path, error, broken_since, reported_at)
             VALUES ($1,$2,$3,$4,$5,$5)
             ON CONFLICT (workstation_id, project_repo_id, local_path) DO UPDATE
               SET error=EXCLUDED.error, reported_at=EXCLUDED.reported_at
             RETURNING broken_since`,
            [conn.workstationId, m.id, b.localPath, b.error, now],
          );
          brokenHits.push({
            repoId: m.id as string,
            repoName: m.repo_name as string,
            projectName: m.project_name as string,
            orgId: m.org_id as string,
            localPath: b.localPath,
            error: b.error,
            brokenSince: row?.broken_since ?? now,
          });
        }
      }
      await exec(tx, 'DELETE FROM workstation_broken_repos WHERE workstation_id=$1 AND reported_at <> $2', [
        conn.workstationId,
        now,
      ]);
    });
    // a notice failure never fails the repository match
    await syncBrokenCloneNotices(ctx, { id: conn.workstationId, userId: conn.userId }, brokenHits).catch(
      (err) => ctx.log.warn({ err }, 'could not sync the broken clone notices'),
    );
    if (conn.setupCapable)
      await this.prepareNewProjects(
        conn,
        [...matched].filter((id) => !before.has(id)),
      );
    await seedRepoSync(ctx, conn.workstationId).catch((err) =>
      ctx.log.warn({ err }, 'could not queue the working-branch checks'),
    );
    await seedProjectGraphs(ctx, conn.workstationId).catch((err) =>
      ctx.log.warn({ err }, 'could not queue the project graph indexes'),
    );
    ctx.services.dispatcher.trigger();
  }

  /**
   * A project's repository appeared on this workstation (cloned by the DevOps engineer or by hand, or a new
   * workstation joined): make the toolchain ready before build work, unless it is being or was prepared already.
   */
  private async prepareNewProjects(conn: RunnerConn, repoIds: string[]): Promise<void> {
    if (repoIds.length === 0) return;
    const { ctx } = this;
    try {
      await withAppendTx(ctx.pool, async (tx) => {
        const projects = await rows(
          tx,
          `SELECT DISTINCT pr.project_id FROM project_repos pr JOIN projects p ON p.id = pr.project_id AND p.status='active'
            WHERE pr.id = ANY($1::uuid[]) AND NOT EXISTS (
              SELECT 1 FROM project_environments pe WHERE pe.project_id = pr.project_id AND pe.workstation_id = $2)`,
          [repoIds, conn.workstationId],
        );
        const events = [];
        for (const p of projects)
          events.push(
            ...(await environmentRequestEvents(ctx, tx, p.project_id, conn.workstationId, 'repo_found')),
          );
        if (events.length) await ctx.store.append(events, { tx });
      });
      deliver(ctx, [conn.workstationId]);
    } catch (err) {
      ctx.log.warn({ err }, 'could not queue the environment preparation');
    }
  }

  /**
   * `approvals.held` (1.10.0, R18-S): the full list of what the runner holds until a local approval (replaces the last
   * one; not acked). The server only shows it ("waiting for a yes on the workstation"); it never approves anything.
   * Kept in memory with the connection: it is the runner's live state, and a reconnect sends it again.
   */
  private approvalsHeld(conn: RunnerConn, msg: RunnerToServerOf<'approvals.held'>): void {
    conn.localPolicy = true;
    conn.heldItems = msg.items;
    void syncLocalHolds(this.ctx, conn.workstationId, msg.items)
      .then((changed) => {
        if (changed) this.ctx.services.dispatcher.trigger();
      })
      .catch((err) => this.ctx.log.warn({ err }, 'local holds not synced'));
    if (msg.steps !== undefined) {
      conn.localSteps = msg.steps;
      conn.localStepsReported = true;
    }
    // easy-runner-setup: each step and each held item with a command becomes a desk notice (no mail); the card that
    // waits gets it. Commands already passed the shared grammar in the schema; an invalid one was dropped there.
    void this.queueLocalStepSync(conn);
    // A24: one persisted hold and one Desk item per held item. Reports are applied in order, one after the other.
    const ws = { id: conn.workstationId, userId: conn.userId };
    const items = msg.items;
    conn.heldSync = (conn.heldSync ?? Promise.resolve())
      .then(() => syncWorkstationHolds(this.ctx, ws, items))
      .catch((err) => this.ctx.log.warn({ err }, 'workstation holds not synced'));
  }

  /**
   * Local step notice syncs of one connection run one after the other. Each run reads `conn.localSteps` when it starts,
   * so an older list can never commit after a newer one.
   */
  private queueLocalStepSync(conn: RunnerConn): Promise<void> {
    const next = (conn.localStepSync ?? Promise.resolve())
      .then(() => this.syncLocalSteps(conn))
      .catch((err) => this.ctx.log.warn({ err }, 'local step notices not synced'));
    conn.localStepSync = next;
    return next;
  }

  /**
   * The workstation started (or stopped) serving an organization: raise, keep or close its local step notices from the
   * list its runner last reported on this connection. Nothing when the runner is offline or has not reported yet (its
   * next `approvals.held` syncs with the new organizations).
   */
  async resyncLocalSteps(workstationId: string): Promise<void> {
    const conn = this.ctx.services.runners.get(workstationId);
    if (!conn || !conn.localStepsReported) return;
    await this.queueLocalStepSync(conn);
  }

  private async syncLocalSteps(conn: RunnerConn): Promise<void> {
    const entries = [
      ...(conn.localSteps ?? []).map((s) => ({
        key: s.key,
        kind: s.kind as string,
        summary: s.summary,
        command: s.command,
        shiftId: s.shiftId,
      })),
    ];
    // A20: a missing DevOps grant or box setup is already one Desk item of its own while its work is parked
    const parked = await parkedStepKeys(this.ctx.pool, conn.workstationId);
    const withCards = [];
    for (const e of entries.filter((x) => !parked.has(x.key))) {
      let cardIds: string[] = [];
      let devopsRequestId: string | undefined = (e as { requestId?: string }).requestId;
      if (e.shiftId && !devopsRequestId) {
        const req = await one(this.ctx.pool, 'SELECT id FROM devops_requests WHERE shift_id=$1', [e.shiftId]);
        if (req) devopsRequestId = String(req.id);
      }
      if (e.shiftId) {
        const shift = await one(this.ctx.pool, 'SELECT card_id, desk_item_id FROM shifts WHERE id=$1', [
          e.shiftId,
        ]);
        const card = shift ? (await cardOfShift(this.ctx, shift)).card_id : null;
        if (card) cardIds = [String(card)];
      }
      withCards.push({
        key: e.key,
        kind: e.kind,
        summary: e.summary,
        command: e.command,
        cardIds,
        ...(devopsRequestId ? { devopsRequestId } : {}),
      });
    }
    await syncLocalStepNotices(
      this.ctx,
      { id: conn.workstationId, userId: conn.userId },
      withCards,
      localStepText,
      conn.local && !conn.local.windowError ? conn.local.windowPort : undefined,
    );
    await this.resendCancelled(conn);
  }

  /**
   * A held item whose request was cancelled on the server (the runner was offline, or restarted with an old held file):
   * tell it again to drop it, once per connection and request, so no "still waits for your yes" line ever comes back.
   */
  private async resendCancelled(conn: RunnerConn): Promise<void> {
    const ids = [
      ...new Set(
        (conn.heldItems ?? [])
          .flatMap((h) => [h.requestId, ...(h.group?.members ?? []).map((m) => m.requestId)])
          .filter((x): x is string => !!x),
      ),
    ];
    if (ids.length === 0) return;
    const sent = cancelResent.get(conn) ?? new Set<string>();
    cancelResent.set(conn, sent);
    const todo = ids.filter((id) => !sent.has(id));
    if (todo.length === 0) return;
    const cancelled = await rows(
      this.ctx.pool,
      `SELECT id, attempt, cancelled_by_name FROM devops_requests
        WHERE id = ANY($1::uuid[]) AND workstation_id=$2 AND status='cancelled'`,
      [todo, conn.workstationId],
    );
    for (const r of cancelled) {
      sent.add(r.id as string);
      await enqueueRunnerCommand(this.ctx.pool, conn.workstationId, 'devops.cancel', {
        requestId: r.id,
        attempt: r.attempt ?? 1,
        by: r.cancelled_by_name ?? 'someone',
      });
    }
    if (cancelled.length > 0) deliver(this.ctx, [conn.workstationId]);
  }

  /** `aom devops "<text>"` from a running shift: a request for this workstation's DevOps engineer (non-terminal). */
  private async devopsRequest(
    conn: RunnerConn,
    shift: Record<string, any>,
    params: Record<string, unknown>,
  ): Promise<[boolean, unknown?, string?]> {
    const text = String(params.text ?? params.summary ?? '').trim();
    if (!text) return [false, undefined, 'a request text is required'];
    if (shift.kind === 'devops') return [false, undefined, 'the DevOps engineer cannot ask itself'];
    const agent = await one(this.ctx.pool, 'SELECT id, name, org_id FROM agents WHERE id=$1', [
      shift.agent_id,
    ]);
    if (!agent) return [false, undefined, 'unknown agent'];
    // GWP-596: the platform project reaches DevOps like any project, except for the named platform guard.
    const cardId = (await cardOfShift(this.ctx, shift)).card_id;
    const card = cardId
      ? await one(this.ctx.pool, 'SELECT project_id FROM cards WHERE id=$1', [cardId])
      : undefined;
    const guard = await platformDevopsGuard(this.ctx.pool, { projectId: card?.project_id }, text);
    if (guard) return [false, undefined, guard.message];
    // GWP-597: the requester may name a repair action for its card (`aom devops --repair <action> ...`)
    const repair = parseRequestedRepair(params.repair);
    if (repair && 'error' in repair) return [false, undefined, repair.error];
    if (repair && !shift.card_id) return [false, undefined, 'a repair is named only for a card'];
    // An environment problem with an open or recently answered question for the owner is not filed again here.
    const problem = problemOfText(text, conn.workstationId);
    const gate = problem
      ? await environmentProblemGate(this.ctx.pool, agent.org_id, problem.key, this.ctx.clock.now())
      : undefined;
    if (gate) return [false, undefined, environmentGateRefusal(gate)];
    // Scoped to the agent's own organization: only that organization's DevOps engineer on this workstation takes it,
    // never another organization's (before 1.10.0 the oldest engineer on the machine did). Checked inside the append
    // transaction (`strictOrg`), so an engineer retired in between cannot make it fall back.
    let r: { requestId: string; threadId: string };
    try {
      r = await withAppendTx(this.ctx.pool, (tx) =>
        createDevOpsRequestIn(this.ctx, tx, {
          workstationId: conn.workstationId,
          summary: text,
          requestedBy: { kind: 'agent', id: shift.agent_id, name: agent.name },
          cardId: shift.card_id ?? undefined,
          orgId: agent.org_id,
          strictOrg: true,
          ...(problem ? { problemKey: problem.key } : {}),
          ...(repair ? { repair: repair.request } : {}),
        }),
      );
    } catch (err) {
      if ((err as { code?: string }).code !== 'no_devops_agent') throw err;
      return [
        false,
        undefined,
        'this workstation has no DevOps engineer for your organization: describe the need in your handoff',
      ];
    }
    this.ctx.services.dispatcher.trigger();
    return [
      true,
      {
        requestId: r.requestId,
        threadId: r.threadId,
        message:
          'Request sent to the DevOps engineer. It may wait for a yes from the owner on the workstation itself. Continue your work; do not wait for it.',
      },
    ];
  }

  // ---------------------------------------------------------------------------------------- rpc

  private async rpc(conn: RunnerConn, msg: RunnerToServerOf<'rpc.request'>): Promise<void> {
    const { ctx } = this;
    const reply = (ok: boolean, result?: unknown, error?: string): void => {
      this.send(conn, 'rpc.response', { rpcId: msg.rpcId, ok, result, error });
    };
    try {
      // A chat turn that changes something is marked before the change runs (it is then never retried automatically);
      // a failed mark fails the request, so nothing happens without it.
      await ctx.services.chat.noteRpc(msg.shiftId, msg.method, msg.params);
      // A consult shift is read-only: only its allowlist is answered, before every other branch (delegation included).
      const consultShift = await one(
        ctx.pool,
        `SELECT * FROM shifts WHERE id=$1 AND workstation_id=$2 AND kind='consult'`,
        [msg.shiftId, conn.workstationId],
      );
      if (consultShift)
        return reply(
          ...(await consultRpc(ctx, consultShift, msg.method, msg.params as Record<string, unknown>)),
        );
      // `aom delegate` asks the server before it starts and reports its usage after (the caller may have just ended).
      if (isDelegateServerRpc(msg.method))
        return reply(...(await delegateRpc(ctx, conn.workstationId, msg.shiftId, msg.method, msg.params)));
      // A pack script for an agent set to ask first (the runner asks before it hands the file out).
      if (msg.method === 'pack.script.gate')
        return reply(...(await packScriptGateRpc(ctx, conn.workstationId, msg.shiftId, msg.params)));
      // A discovery or boardroom turn is not a shift: its token is scoped to the turn.
      const sessionTurn = await ctx.services.discovery.turnOf(conn.workstationId, msg.shiftId);
      if (sessionTurn)
        return reply(
          ...(await ctx.services.discovery.rpc(sessionTurn, msg.method, msg.params, msg.attemptId)),
        );
      const shift = await one(ctx.pool, 'SELECT * FROM shifts WHERE id=$1 AND workstation_id=$2', [
        msg.shiftId,
        conn.workstationId,
      ]);
      if (!shift) return reply(false, undefined, 'unknown shift');
      // `aom consult ask|show` from any other shift: advice only, never a desk item and never a blocked card.
      if (msg.method === 'consult.ask')
        return reply(...(await consultAskRpc(ctx, shift, (msg.params ?? {}) as Record<string, unknown>)));
      if (msg.method === 'consult.show')
        return reply(...(await consultShowRpc(ctx, shift, (msg.params ?? {}) as Record<string, unknown>)));
      if (msg.method === 'consult.reply')
        return reply(...(await consultReplyRpc(ctx, shift, (msg.params ?? {}) as Record<string, unknown>)));
      if (msg.method === 'ledger.search') return reply(true, await ledgerSearchRpc(ctx, shift, msg.params));
      // `aom playbook run`: a guided session for the agent's manager, only for a playbook the agent was granted.
      if (msg.method === 'playbook.run')
        return reply(...(await playbookRunRpc(ctx, conn.workstationId, shift, msg.params)));
      if (msg.method === 'ledger.retire') return reply(...(await ledgerRetireRpc(ctx, shift, msg.params)));
      if (msg.method === 'platform.triage')
        return reply(...(await platformTriageRpc(ctx, shift, msg.params)));
      // `aom doc file`: a shift that works a card files a document (any stage); it waits for approval.
      if (msg.method === 'doc.file.begin') return reply(...(await docFileBeginRpc(ctx, shift, msg.params)));
      // `aom maintenance vault-file`: DevOps under the maintenance permission puts a document at a fixed vault path.
      if (msg.method === 'maintenance.vault_file.begin')
        return reply(...(await maintenanceVaultFileBegin(ctx, shift, msg.params)));
      if (msg.method === 'card.attachments' || msg.method === 'card.attach.begin')
        return reply(...(await attachmentRpc(ctx, shift, msg.method, msg.params)));
      // Delivery recipes: `aom deploy run|trial|status`, `aom recipe save` (the CEO's verb, or DevOps in a recipe request).
      if (
        msg.method === 'deploy.run' ||
        msg.method === 'deploy.trial' ||
        msg.method === 'deploy.status' ||
        msg.method === 'recipe.save' ||
        msg.method === 'deploy.probe.record'
      )
        return reply(...(await deployRpc(ctx, shift, msg.method, msg.params)));
      // "Scan with DevOps": the DevOps engineer submits its proposal.
      if (msg.method === 'setup.propose') return reply(...(await setupProposeRpc(ctx, shift, msg.params)));
      // The CEO's management verbs (a CEO shift or the owner's chat with the CEO); the gateway checks the agent.
      if (msg.method === 'ceo') return reply(...(await ceoRpc(ctx, shift, msg.params)));
      if (shift.kind === 'ceo')
        return reply(false, undefined, `${msg.method} is not available in a CEO shift: use \`aom ceo\``);
      // A follow-up an agent found: a backlog suggestion, never a card or a desk item.
      if (msg.method === 'backlog.suggest')
        return reply(...(await addBacklogSuggestionRpc(ctx, shift, msg.params)));
      // A BA task shift is read-only and has no card: only the phase verbs and reading are available.
      if (shift.kind === 'ba_task') return reply(...(await baTaskRpc(ctx, shift, msg.method, msg.params)));
      // A release prep task shift writes the files it was given and ends with `aom prep done|fail`: nothing else.
      if (shift.kind === 'release_prep')
        return reply(false, undefined, `${msg.method} is not available in a release prep task`);
      // A DevOps shift reaches only the card its request was filed for (`aom card show|comment|update`).
      if (shift.kind === 'devops' && DEVOPS_CARD_METHODS.has(msg.method))
        return reply(...(await devopsCardRpc(ctx, shift, msg.method, msg.params)));
      // Hygiene (GWP-183): the status of DevOps requests of this workstation, to find containers of finished requests.
      if (msg.method === 'hygiene.request_states') {
        if (shift.kind !== 'devops') return reply(false, undefined, 'only a DevOps shift asks this');
        const ids = ((msg.params as { ids?: unknown } | undefined)?.ids ?? []) as unknown;
        const list = (Array.isArray(ids) ? ids : [])
          .filter((x): x is string => typeof x === 'string' && /^[0-9a-f-]{36}$/i.test(x))
          .slice(0, 200);
        const found = list.length
          ? await rows(
              ctx.pool,
              'SELECT id, status FROM devops_requests WHERE id = ANY($1::uuid[]) AND workstation_id=$2',
              [list, conn.workstationId],
            )
          : [];
        const states: Record<string, string | null> = Object.fromEntries(list.map((i) => [i, null]));
        for (const r of found) states[r.id as string] = r.status as string;
        return reply(true, { states });
      }
      // Hygiene (GWP-277): which run (test) environments of this workstation ended, to remove their leftover containers.
      if (msg.method === 'hygiene.run_envs') {
        if (shift.kind !== 'devops') return reply(false, undefined, 'only a DevOps shift asks this');
        return reply(true, await runEnvStates(ctx.pool, conn.workstationId, msg.params));
      }
      // The maintenance permission: which test containers are the shift's organization's on this workstation, and a CI
      // re-run of that organization (the runner checked the permission first).
      if (msg.method === 'maintenance.container_scope') {
        if (shift.kind !== 'devops' || !shift.org_id)
          return reply(false, undefined, 'only a DevOps shift asks this');
        return reply(
          true,
          await maintenanceContainerScope(ctx.pool, conn.workstationId, String(shift.org_id), msg.params),
        );
      }
      if (msg.method === 'maintenance.ci_rerun')
        return reply(...(await maintenanceCiRerun(ctx, conn.workstationId, shift, msg.params)));
      if (msg.method === 'devops.request')
        return reply(...(await this.devopsRequest(conn, shift, msg.params)));
      if (msg.method === 'outbound.draft') return reply(...(await outboundDraftRpc(ctx, shift, msg.params)));
      if (msg.method === 'card.risk') return reply(...(await riskTierRpc(ctx, shift, msg.params)));
      // Lean Team v3: facts the server knows, recording a dependency (also from a question shift, on the question's
      // card), and the status of a waiting question.
      if (msg.method === 'card.facts')
        return reply(...(await cardFactsRpc(ctx, await cardOfShift(ctx, shift), msg.params)));
      if (msg.method === 'card.depend')
        return reply(...(await cardDependRpc(ctx, await cardOfShift(ctx, shift), msg.params)));
      if (msg.method === 'card.group') return reply(...(await cardGroupRpc(ctx, shift, msg.params)));
      if (msg.method === 'card.brief') return reply(...(await cardBriefRpc(ctx, shift, msg.params)));
      if (msg.method === 'card.e2e_change') return reply(...(await cardE2eChangeRpc(ctx, shift, msg.params)));
      if (msg.method === 'question.status') return reply(true, await questionStatus(ctx, shift));
      if (msg.method === 'test.suite') return reply(...(await recordSuiteResult(ctx, shift, msg.params)));
      if (msg.method === 'test.files')
        return reply(...(await agentTestRunRequestRpc(ctx, shift, msg.params)));
      if (msg.method === 'test.files.status')
        return reply(...(await agentTestRunStatusRpc(ctx, shift, msg.params)));
      if (msg.method === 'env.suites') return reply(...(await suitesFor(ctx.pool, shift)));
      if (msg.method === 'env.suites.propose') return reply(...(await proposeSuites(ctx, shift, msg.params)));
      if (msg.method === 'investigation.record')
        return reply(...(await investigationRecordRpc(ctx, shift, msg.params)));
      if (msg.method === 'transcript.store')
        return reply(...(await transcriptStoreRpc(ctx, shift, msg.params)));
      if (msg.method === 'repo.create') return reply(...(await repoCreateRpc(ctx, shift, msg.params)));
      if (DESIGN_METHODS.has(msg.method))
        return reply(...(await designRpc(ctx, shift, msg.method, msg.params)));
      if (INTAKE_METHODS.has(msg.method))
        return reply(...(await intakeRpc(ctx, shift, msg.method, msg.params)));
      if (!shift.card_id) return reply(false, undefined, 'this conversation has no card');
      switch (msg.method) {
        case 'card.get': {
          const brief = await buildBrief(ctx, shift, { fullThread: true });
          return reply(!!brief, brief ?? undefined, brief ? undefined : 'card unavailable');
        }
        case 'thread.read': {
          return reply(true, await readCardThread(ctx.pool, shift.card_id));
        }
        case 'thread.post': {
          const body = String(msg.params.body ?? msg.params.note ?? '').trim();
          if (!body) return reply(false, undefined, 'body is required');
          const card = await one(ctx.pool, 'SELECT * FROM cards WHERE id=$1', [shift.card_id]);
          // Chat conversations comment on the card in context without holding its claim.
          if (!card || (shift.kind !== 'chat' && card.claim_shift_id !== shift.id))
            return reply(false, undefined, 'this shift no longer holds the claim');
          const m = cardMessage(card, { kind: 'agent', agentId: shift.agent_id }, 'comment', body);
          await ctx.store.append([m]);
          return reply(true, { messageId: (m.event.payload as { messageId: string }).messageId });
        }
        default:
          return reply(false, undefined, `${msg.method} is not available yet`);
      }
    } catch (err) {
      ctx.log.error({ err }, 'rpc failed');
      reply(false, undefined, 'internal error');
    }
  }
}

/** The read relay frames (a file read back from a firm's storage): matched to the transfer by workstation. */
export function readFrame(ctx: Ctx, workstationId: string, m: RunnerToServer): void {
  const r = ctx.services.storageRead;
  if (m.type === 'storage.read.meta') r.onMeta(workstationId, m.transferId, m);
  else if (m.type === 'storage.read.chunk') r.onChunk(workstationId, m.transferId, m.seq, m.data);
  else if (m.type === 'storage.read.end') r.onEnd(workstationId, m.transferId, m);
  else if (m.type === 'storage.read.result') r.onResult(workstationId, m.transferId, m.error);
}
