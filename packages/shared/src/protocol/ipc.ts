import { z } from 'zod';
import { DesignApprovalReviewSchema } from '../cards/design-approval.ts';
import { BuildHandoffDataSchema } from '../cards/lean-v6.ts';
import { NEEDS_SPLIT_MAX_SEAMS } from '../cards/needs-split.ts';
import { ReviewData, ReviewRisk, TestEvidence } from '../cards/types.ts';
import { CeoDoneDataSchema, CeoReportDataSchema } from '../ceo/ipc.ts';
import {
  DevopsApprovalDataSchema,
  DevopsDoneDataSchema,
  DevopsNotNeededDataSchema,
} from '../devops/index.ts';
import { CandidatesDataSchema, DigestDataSchema } from '../feed/index.ts';
import { AnswerReportSchema, EscalateReportSchema, FinalizeReportDataSchema } from '../intake/index.ts';
import {
  FollowupDoneDataSchema,
  FollowupFailedDataSchema,
  PhaseReadyDataSchema,
  PhaseReportDataSchema,
  PhaseResultsDataSchema,
} from '../phases/index.ts';
import { renderUntrusted } from '../prompt/untrusted.ts';
import { QuestionTopicSchema } from '../questions/index.ts';
import { PublicationOutcomeSchema } from '../research/index.ts';

/**
 * `aom` CLI <-> runner IPC (docs/ARCHITECTURE.md section 13.4). HTTP on 127.0.0.1:<ephemeral>,
 * `Authorization: Bearer <AOM_SHIFT_TOKEN>`; POST `${AOM_IPC_URL}/v1/report` and `/v1/rpc`.
 */

export const IPC_REPORT_PATH = '/v1/report';
export const IPC_RPC_PATH = '/v1/rpc';
/** Unauthenticated: is this session still live (optionally restoring its env file)? Answers a state, never a token. */
export const IPC_SESSION_PATH = '/v1/session';

/** Sugar verbs all map to `outcome`. `data` is validated against the outcome's `data` kind (see `outcomeDataSchema`). */
export const OutcomeReportSchema = z.object({
  kind: z.literal('outcome'),
  outcomeId: z.string().min(1),
  note: z.string().min(1).max(20000),
  data: z.record(z.string(), z.unknown()).default({}),
});

export const QuestionReportSchema = z.object({
  kind: z.literal('question'),
  text: z.string().min(1).max(20000),
  options: z.array(z.string().min(1)).default([]),
  /** Zero-based index into `options`. */
  recommend: z.number().int().nonnegative().optional(),
  /** One line: why the recommended option (`aom question --why`). */
  recommendWhy: z.string().max(200).optional(),
  doing: z.string().default(''),
  blocking: z.boolean().default(true),
  /** Ask even though the ledger already has a matching entry (non-blocking questions need this). */
  force: z.boolean().default(false),
  /** Lean Team v3: the problem the question is about; the server routes by it (`aom question --topic`). */
  topic: QuestionTopicSchema.optional(),
  /** `aom question --wait`: raised non-blocking; the CLI polls `question.status` inside the shift. */
  wait: z.boolean().default(false),
  /** A waiting question ran out of time: this report turns the shift's open waiting question into a blocking one. */
  converts: z.boolean().default(false),
  /** Why a converting report was sent: the wait ran out, or only the owner's desk can answer (state `unattended`). */
  convertReason: z.enum(['timeout', 'owner_only']).optional(),
  /** Minutes the asker waited (for the timeout message). */
  waitedMinutes: z.number().positive().max(600).optional(),
});

/** Non-terminal thread message. */
export const CommentReportSchema = z.object({
  kind: z.literal('comment'),
  note: z.string().min(1).max(20000),
});

/**
 * A consult shift's one report (`aom consult answer|decide|no-answer|clarify`): the text is advice only. It never
 * changes a card, a right or a setting.
 */
export const ConsultReportSchema = z.object({
  kind: z.literal('consult'),
  /** GWP-615: `agree` agrees with a group's current proposal; in a group `answer`/`decision` propose. */
  op: z.enum(['answer', 'decision', 'no_answer', 'clarify', 'agree']),
  text: z.string().min(1).max(20000),
  /** GWP-615: a proposed file order (card refs): `first` goes before `after`. */
  order: z.object({ first: z.string().min(1).max(50), after: z.string().min(1).max(50) }).optional(),
  /** `--share`: the outcome is something others need; it is written to the ledger with a link to the consultation. */
  share: z.boolean().optional(),
});
export type ConsultReport = z.infer<typeof ConsultReportSchema>;

/** A builder's unfinished shift: the work so far is committed, the card stays in Build and the next shift goes on. */
export const ContinueReportSchema = z.object({
  kind: z.literal('continue'),
  note: z.string().min(1).max(20000),
});
export type ContinueReport = z.infer<typeof ContinueReportSchema>;

export const ShiftReportSchema = z.discriminatedUnion('kind', [
  OutcomeReportSchema,
  QuestionReportSchema,
  CommentReportSchema,
  /** M7: a question shift answers the desk item it was given (`aom answer`) ... */
  AnswerReportSchema,
  /** ... or passes it on along the escalation chain (`aom escalate`). */
  EscalateReportSchema,
  ConsultReportSchema,
  ContinueReportSchema,
]);
export type ShiftReport = z.infer<typeof ShiftReportSchema>;

/** Terminal reports end the shift (exactly one per shift; a second gets 409 already reported). */
export const isTerminalReport = (r: ShiftReport): boolean =>
  r.kind === 'outcome' ||
  r.kind === 'answer' ||
  r.kind === 'escalate' ||
  r.kind === 'consult' ||
  r.kind === 'continue' ||
  (r.kind === 'question' && r.blocking);

/** One assumption of a design made before the card's dependencies landed (owner decision #80). */
export const DesignAssumptionSchema = z.object({
  assumption: z.string().min(1).max(1000),
  /** The ref of the unlanded dependency the assumption is about. */
  dependency: z.string().min(1).max(40),
  /** What would change in the design if the assumption is wrong. */
  ifWrong: z.string().min(1).max(1000),
});
export type DesignAssumption = z.infer<typeof DesignAssumptionSchema>;

/** The assumption review after the dependencies landed: `aom design confirm` / `aom design revise`. */
export const DesignReviewDataSchema = z.object({
  decision: z.enum(['confirm', 'revise']),
  /** 1-based numbers of the assumptions the design was revised for (the others were confirmed). */
  revised: z.array(z.number().int().positive()).max(100).default([]),
  note: z.string().max(4000).default(''),
});
export type DesignReviewData = z.infer<typeof DesignReviewDataSchema>;

/** The architect's size estimate at design time: lenient here, the server validates the seams when it needs them. */
export const DesignSizeDataSchema = z.object({
  /** The estimate in the project's size unit. */
  estimate: z.number().int().min(0).max(10_000_000),
  /** The folders and files the change touches (the risk class is derived from them and the Affected areas). */
  paths: z.array(z.string().min(1).max(300)).max(100).default([]),
  /** A declared risk class: it can only raise the class from the path-to-risk map. */
  risk: ReviewRisk.optional(),
  /** Proposed split seams (`--seam "<title>: <folder>, <folder>"`). */
  seams: z
    .array(
      z.object({
        title: z.string().min(1).max(200),
        folders: z.array(z.string().min(1).max(300)).min(1).max(20),
        repo: z.string().min(1).max(200).optional(),
        note: z.string().max(2000).optional(),
      }),
    )
    .max(NEEDS_SPLIT_MAX_SEAMS)
    .default([]),
});
export type DesignSizeData = z.infer<typeof DesignSizeDataSchema>;

/** Architect outcome data (`aom design` / `aom investigate`): where the report is and a short summary for the next stage. */
export const InvestigationDataSchema = z.object({
  reportPath: z.string().min(1),
  summary: z.string().max(2000),
  location: z.enum(['repo', 'vault']),
  /** Filled by the runner (HEAD of the card branch) for a `repo` report. */
  commit: z.string().optional(),
  /** Filled by the runner for a `repo` report written without a card branch: the text the builder commits later. */
  body: z.string().max(200_000).optional(),
  /**
   * Filled by the runner for a committed `repo` report: its text, so the owner can read the design report at the design
   * gate before the card branch is pushed. Not `body` (that one is committed later).
   */
  reportText: z.string().max(200_000).optional(),
  /** A design made before dependencies landed lists what it assumed about them (at least one, unless `noAssumptions`). */
  assumptions: z.array(DesignAssumptionSchema).max(50).optional(),
  /** The architect states the design assumes nothing about the unlanded dependencies. */
  noAssumptions: z.string().max(1000).optional(),
  /** Set by the assumption-review shift (`aom design confirm|revise`). */
  review: DesignReviewDataSchema.optional(),
  /** The architect's size estimate (`aom design --size --path [--risk] [--seam]`); the server gives the verdict. */
  size: DesignSizeDataSchema.optional(),
  /**
   * `aom design --tests-only`: the change is only in end-to-end test files, so the build stage is worked by the tester
   * instead of a builder (BLOCKERS.md section 2). Old runners drop it; the card then goes to a builder as before.
   */
  testsOnly: z.boolean().optional(),
});
export type InvestigationData = z.infer<typeof InvestigationDataSchema>;

/** Data attached to an outcome report, by the outcome's `data` kind. `diffStats` is attached by the runner, not the agent. */
export function outcomeDataSchema(kind: string): z.ZodType {
  switch (kind) {
    case 'buildHandoff':
      return BuildHandoffDataSchema;
    case 'review':
      return ReviewData;
    case 'testEvidence':
      return TestEvidence;
    case 'devopsDone':
      return DevopsDoneDataSchema;
    case 'devopsApproval':
      return DevopsApprovalDataSchema;
    case 'devopsNotNeeded':
      return DevopsNotNeededDataSchema;
    case 'candidates':
      return CandidatesDataSchema;
    case 'digest':
      return DigestDataSchema;
    case 'publication':
      return PublicationOutcomeSchema;
    case 'finalize':
      return FinalizeReportDataSchema;
    case 'investigation':
      return InvestigationDataSchema;
    case 'designReview':
      return DesignApprovalReviewSchema;
    case 'phaseReport':
      return PhaseReportDataSchema;
    case 'phaseReady':
      return PhaseReadyDataSchema;
    case 'followupDone':
      return FollowupDoneDataSchema;
    case 'followupFailed':
      return FollowupFailedDataSchema;
    case 'phaseResults':
      return PhaseResultsDataSchema;
    case 'ceoDone':
      return CeoDoneDataSchema;
    case 'ceoReport':
      return CeoReportDataSchema;
    default:
      return z.record(z.string(), z.unknown());
  }
}

/** A ledger entry returned by `aom ledger search` and by the duplicate check on `aom question`. */
export const LedgerMatchSchema = z.object({
  id: z.string(),
  scope: z.enum(['feature', 'decision', 'standing_order']),
  title: z.string(),
  body: z.string(),
  rank: z.number().optional(),
  /** Written through a public API key: outside content, shown inside an untrusted block. */
  untrusted: z.boolean().optional(),
  /** The entry records the shared outcome of this consultation. */
  consultationId: z.string().optional(),
});
export type LedgerMatch = z.infer<typeof LedgerMatchSchema>;

/** Params of `investigation.record` (`aom investigation record`). */
export const InvestigationRecordParamsSchema = z.object({
  title: z.string().trim().min(1).max(300),
  summary: z.string().trim().min(1).max(20000),
  /** Record it as a decision (scope `decision`) instead of a feature entry. */
  decision: z.boolean().default(false),
});
export type InvestigationRecordParams = z.infer<typeof InvestigationRecordParamsSchema>;

export const LedgerSearchParamsSchema = z.object({
  query: z.string().min(1).max(500),
  scope: z.enum(['all', 'feature', 'decision', 'standing_order']).default('all'),
});
export const LedgerSearchResultSchema = z.object({ entries: z.array(LedgerMatchSchema) });
export type LedgerSearchResult = z.infer<typeof LedgerSearchResultSchema>;

/** Renders ledger matches for the agent's terminal (shared by the CLI and server messages). */
export function formatLedgerMatches(entries: readonly LedgerMatch[]): string {
  if (entries.length === 0) return 'No matching ledger entries.';
  return entries
    .map((e) =>
      e.untrusted
        ? `- [${e.scope}] (id ${e.id}), written through an API key:\n${renderUntrusted('Ledger entry written through an API key', `${e.title}\n${e.body}`)}`
        : `- [${e.scope}] ${e.title} (id ${e.id}${e.consultationId ? `, from consultation ${e.consultationId}` : ''})\n  ${e.body.trim().replace(/\n/g, '\n  ')}`,
    )
    .join('\n');
}

export const IpcReportRequestSchema = z.object({ report: ShiftReportSchema });
export type IpcReportRequest = z.infer<typeof IpcReportRequestSchema>;

export const IpcReportResponseSchema = z.object({
  accepted: z.boolean(),
  /** Printed by the CLI. On acceptance: "Recorded. Finish now; do not make further changes." */
  message: z.string(),
  error: z.string().optional(),
  /** Set on a rejected report so the CLI can show the guard violation and the agent can retry in the same shift. */
  guardViolations: z.array(z.object({ rule: z.string(), detail: z.string() })).optional(),
  /** Ledger entries that already cover a question (stored on its desk item). */
  matches: z.array(LedgerMatchSchema).optional(),
});
export type IpcReportResponse = z.infer<typeof IpcReportResponseSchema>;

export const RpcMethodSchema = z.enum([
  'card.get',
  'ledger.search',
  /** The BA retires a ledger entry with a reason (`aom ledger retire <id> --reason "<why>"`). */
  'ledger.retire',
  /** The platform architect triages a platform bug card (`aom bug triage`): invalid, or severity and fix size. */
  'platform.triage',
  'thread.post',
  'thread.read',
  /** `aom shift context`: the shift's own "This shift" notes, answered by the runner. */
  'shift.context',
  'devops.request',
  /** A card shift's package install in its worktree, run by the DevOps side of the runner (`aom devops install`, owner 2026-11-21). */
  'devops.install',
  /** The builder of a card has the runner add a catalogue starter to its worktree (`aom starter add <starter>`). */
  'starter.add',
  /** A DevOps request filed for a card: comment on that one card (`aom card comment`); read and update use `card.get`/`card.update`. */
  'card.comment',
  /** M7, BA intake chat: draft and specify cards, map the ticket to a project, ask the manager when it cannot. */
  'card.create',
  'card.update',
  'card.specify',
  'intake.map',
  'intake.unmapped',
  /** M7, answered by the runner itself (credentials stay on the workstation): read a GitHub issue with `gh`. */
  'source.read',
  /** M8, the BA's finalize shift: draft the update for the card's ticket (the manager approves it on the desk). */
  'outbound.draft',
  /** Override the card's risk tier with a reason: the BA (small or large), the planner and the architect (large only). */
  'card.risk',
  /** M10, the BA's design chat: draft roles and workflows for the owner's organization (they approve on the desk). */
  'org.catalogue',
  'org.role.draft',
  'org.workflow.draft',
  'org.workflowVariant',
  'org.validate',
  'org.submit',
  'org.department',
  /** Approved repository setup: the BA (chat) or the DevOps engineer asks; the project owner approves on the desk. */
  'repo.create',
  /** Videos and podcasts: `transcript.fetch` is answered by the runner itself; `transcript.store` goes on to the site. */
  /** The DevOps engineer runs a command with the stored sudo password; answered by the runner itself. */
  'sudo.run',
  /** The DevOps guard hook (a Bash PreToolUse hook) reports the commands it saw; answered by the runner itself. */
  'devops.audit',
  'toolchain.list',
  'toolchain.add',
  'toolchain.remove',
  /**
   * quiet-approvals [B1]: inside the DevOps box, the checksum-verified download of one tool of the request's project
   * (runner-local, under the local `toolInstall` tick), and leaving the box (`aom devops-outside`: one local yes).
   */
  'toolchain.ensure',
  /** `aom fetch-pinned`: the runner downloads and checks one pinned upstream file outside the shift's sandbox. */
  'fetch.pinned',
  'devops.outside',
  'devops.still_needed',
  /** quiet-approvals S6: bring up the test services of a recipe (outer box only; the runner runs Docker itself). */
  'test.services.up',
  /** The DevOps engineer checks or starts this workstation's login to a code host; answered by the runner itself. */
  'git.status',
  'git.connect',
  'transcript.fetch',
  'transcript.store',
  /** Phases, the BA's intake chat: list phases and deploy targets, propose a phase, assign cards, submit for confirmation. */
  'phase.list',
  'phase.propose',
  'phase.assign',
  'phase.submit',
  /** Phases, a `followups_brief` BA task: delegate one follow-up. */
  'phase.followup.brief',
  /** Architect, runner-mediated git: push the card branch, fetch origin, merge the latest main, verify a conflict resolution. Answered by the runner itself. */
  'git.push',
  'git.fetch',
  'git.merge_main',
  /** The builder: bring the card branch up to date with origin's working branch (`aom git update-branch`). */
  'git.update_branch',
  'git.verify_merge',
  /** DevOps repository hygiene, answered by the runner itself: the shifts with a running worktree, and a pull request's state. */
  'hygiene.busy_worktrees',
  'hygiene.run',
  'hygiene.change_state',
  /** Hygiene: the status of DevOps requests (by id) of this workstation, to find containers of finished requests. */
  'hygiene.request_states',
  /** Hygiene (GWP-277): the state and card of run environments (by id, or by their DevOps request) of this workstation. */
  'hygiene.run_envs',
  /**
   * The maintenance permission: `aom maintenance containers` and `aom maintenance ci-rerun` (answered by the runner, which
   * checks the permission first), and the server's answer which test containers belong to the shift's organization.
   */
  'maintenance.containers',
  'maintenance.ci_rerun',
  'maintenance.container_scope',
  /** The BA's finalize shift on an investigation-only card: record the result in the ledger and PROJECT.md. */
  'investigation.record',
  /** Attachments: Jira files downloaded by the runner (`source.*`, answered by the runner), a card's files copied next to the shift, a file the BA attaches to a card of its intake. */
  'source.attachments',
  'source.attachment',
  'card.attachments',
  'card.attach',
  'card.attach.begin',
  /** `aom doc file`: a shift files a document (answered by the runner, which asks the server for an upload ticket). */
  'doc.file',
  'doc.file.begin',
  /** `aom checks rerun`: the shift drops its cached handoff check results (answered by the runner). */
  'checks.rerun',
  /** `aom maintenance vault-file` (DevOps, under the maintenance permission): answered by the runner, which asks the server. */
  'maintenance.vault_file',
  'maintenance.vault_file.begin',
  /** `aom ceo act file-doc`: the CEO files a document (answered by the runner: it reads the file, then `ceo` ops). */
  'ceo.file_doc',
  /** The DevOps engineer of a `run` request starts and checks the services of its environment; answered by the runner itself. */
  'run.info',
  'run.step',
  'run.service',
  'run.status',
  'run.logs',
  'run.ready',
  'run.fail',
  /** The CEO agent's management verbs (`aom ceo ...`): one method, the op is in the params. */
  'ceo',
  /** The runner's browser tool (`aom browser ...`): one method, the op is in the params; answered by the runner itself. */
  'browser',
  /** Lean Team v3: facts the server knows (environment, dependencies, branch, stage, blockers), so no question is spent on them (`aom card facts`). */
  'card.facts',
  /** Lean Team v3: record a dependency between open cards of a project, add only (`aom block --on dependency <ref>`). */
  'card.depend',
  /** Lean Team v3 (lean team): the planner or architect puts a card in a group (`aom group set <id>`) and writes its Card Brief (`aom brief`). */
  'card.group',
  'card.brief',
  'card.e2e_change',
  /** Lean Team v3: has the question of this shift been answered yet (`aom question --wait` polls it). */
  'question.status',
  /** The tester's environment (#59): `aom env info|logs|restart|suites`, answered by the runner (suites: by the server). */
  'env.info',
  'env.logs',
  'env.restart',
  'env.suites',
  'env.suites.propose',
  /** `aom test suite`: the runner parses the report, attaches the log and sends the result to the server. */
  'test.suite',
  /** `aom test run <file>...`: named test files of the shift's own card through the merge-check service, and its runs. */
  'test.files',
  'test.files.status',
  /** `aom runner restart`: answered by the runner itself (owner turns and DevOps shifts); the restart waits for the reply. */
  'runner.restart',
  /** `aom runner status|logs`: answered by the runner itself, in the CEO's full-power owner turn only (docs/investigations/ceo-full-power.md). */
  'runner.status',
  'runner.logs',
  /** Project graphs (docs/design/project-graphs.md section 7): `aom graph query|path|explain|impact`, answered by the runner from the vault. */
  'graph.query',
  'graph.path',
  'graph.explain',
  'graph.impact',
  /** Delivery recipes: ask for a deploy (the server decides, the workstation runs it), a trial run, the status, and save a drafted recipe into the vault. */
  'deploy.run',
  'deploy.trial',
  'deploy.status',
  'recipe.save',
  /** "Scan with DevOps": the DevOps engineer submits its proposal (docs/design/deploy-run-ux-design.md section 5). */
  'setup.propose',
  /** `aom deploy probe`: answered on the workstation by the fixed read-only probe. */
  'deploy.probe',
  /** The workstation tells the server what a DevOps scan's probe found, so the wizard shows the same facts (design v2). */
  'deploy.probe.record',
  /** An agent adds a follow-up it found as a backlog suggestion (`aom backlog suggest`); agent and card come from the shift. */
  'backlog.suggest',
  /** Capability Registry: `aom skill show|list`, answered by the runner from its local registry (built-ins and the organization vault). */
  'skill.show',
  'skill.list',
  /** Runner to server only: an agent set to ask before pack scripts needs an approval before the runner hands one out. */
  'pack.script.gate',
  /** Discovery sessions: `aom session ask|answer|note|propose|phase|draft|validate|show`, answered by the server for a session turn. */
  'session.show',
  'session.ask',
  'session.answer',
  'session.note',
  'session.propose',
  'session.phase',
  'session.draft',
  'session.validate',
  /** Playbook sessions: the facilitator reports the step it is on. */
  'session.step',
  /** `aom playbook run <key>`: an agent granted that playbook starts a guided session for its manager; answered by the server. */
  'playbook.run',
  /** Boardroom turns: `aom board show|add|next|pause|converge|disagreement|cast|minutes`, answered by the server for a session turn. */
  'board.show',
  'board.add',
  'board.next',
  'board.pause',
  'board.converge',
  'board.disagreement',
  'board.cast',
  'board.minutes',
  'board.score',
  /** `aom delegate`: a sub-task for a granted target (R3b); run by the runner (`.run`), authorized and booked by the server (`.begin`, `.cost`). */
  'delegate.run',
  'delegate.begin',
  'delegate.cost',
  'delegate.heartbeat',
  /** R3b: the PreToolUse guard of Claude Code's `Agent` tool asks whether a native subagent may start (granted, within the caps). */
  'delegate.guard',
  /** `aom maintenance`: DevOps, with the maintenance permission on for the organization (answered by the runner). */
  'maintenance.benchmark.start',
  'maintenance.benchmark.status',
  'maintenance.restore.list',
  'maintenance.restore',
  /** `aom consult ask|show`: a read-only question to a colleague (nested from a consult shift, or from a card shift). */
  'consult.ask',
  'consult.show',
  /** `aom consult reply`: an agent asker answers a colleague's clarifying question (not from a consult shift). */
  'consult.reply',
  'consult.refusal',
  /** GWP-597 `aom repair <action>`: a named repair of the DevOps request's own card (answered by the runner). */
  'devops.repair',
  'devops.repair.status',
  /** GWP-652: the folders `aom file` may read in this session, answered by the runner itself (never forwarded). */
  'file.roots',
]);
export type RpcMethod = z.infer<typeof RpcMethodSchema>;

export const IpcRpcRequestSchema = z.object({
  method: RpcMethodSchema,
  params: z.record(z.string(), z.unknown()).default({}),
});
export type IpcRpcRequest = z.infer<typeof IpcRpcRequestSchema>;

export const IpcRpcResponseSchema = z.object({
  ok: z.boolean(),
  result: z.unknown().optional(),
  error: z.string().optional(),
});
export type IpcRpcResponse = z.infer<typeof IpcRpcResponseSchema>;

export const IpcErrorResponseSchema = z.object({ error: z.string() });
