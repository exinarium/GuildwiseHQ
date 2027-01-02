import type {
  AgentRuntimeSpec,
  ChatContext,
  ClaudeAccountInfo,
  DevopsAuditEntry,
  ReportedBackend,
  ReportedEndpoint,
  ReportedKey,
  ReportedModel,
  ReportedProvider,
  RuntimeEnvironment,
  Usage,
} from '@aom/shared';
import type { GrantContext } from '../box/folder-check.ts';
import type { GrantedSkill } from '../capabilities/materialize.ts';
import type { GuardConfig } from '../devops/guard.ts';
import type { ReviewerRun } from '../review/reviewer-sandbox.ts';
import type { PathLimitedEnforcement } from '../sandbox/path-limited.ts';
import type { Sandbox } from '../sandbox/sandbox.ts';
import type { WriteScope } from '../sandbox/write-scope.ts';

export interface RuntimeCapabilities {
  runtime: string;
  version: string;
  available: boolean;
  /** 'shell','edit','web','mcp','skills','sandbox_config','resume' */
  capabilities: string[];
  /** Effective OS-sandbox state and why (absent: the runtime has no such concept). */
  sandbox?: 'enforced' | 'unsandboxed' | 'unavailable';
  sandboxReason?: string;
  /** The runtime's login: `expired` makes it unavailable until it works again (absent: the runtime has no login). */
  auth?: 'ok' | 'expired';
  /** The subscription's usage limit: `limited` makes the runtime unavailable until `limitedUntil` (ISO) passes and a probe works. */
  usage?: 'ok' | 'limited';
  limitedUntil?: string;
  /** `limitedUntil` as the owner of this machine reads it ("18:00 (Africa/Johannesburg)"). */
  limitedLabel?: string;
  /** Claude Code: every account of this workstation (main first) with its own login and usage state. */
  accounts?: ClaudeAccountInfo[];
  /** Direct-model: the providers that have a key (or endpoint) on this workstation, with their models. Names only. */
  providers?: ReportedProvider[];
  /** Direct-model: every stored provider key or credential and whose it is. Names only. */
  keys?: ReportedKey[];
  /** Direct-model: the private-endpoint allow-list of this workstation (exact host:port entries). */
  privateEndpoints?: string[];
  /** Direct-model: the local model endpoints, what uses each and the context window they report. */
  endpoints?: ReportedEndpoint[];
  /** Claude Code: the backends (Bedrock, Vertex, gateway) with a credential on this workstation, with their models. */
  backends?: ReportedBackend[];
  /** Gemini CLI, opencode: the models this workstation offers. */
  models?: ReportedModel[];
  /** Gemini CLI: signed in with the owner's Google login, or spending the stored `google` key. */
  authVia?: 'login' | 'key';
}

/** May a shift run on this account now? (`ClaudeCodeAdapter.accountGate`) */
export type AccountGate =
  | { state: 'ok' }
  | { state: 'missing' }
  | { state: 'limited'; limitedUntil?: string; label?: string }
  | { state: 'login'; login: 'expired' | 'none' };

export interface DevopsGuardInput {
  /** Shift or chat id: names the session in the audit trail. */
  sessionRef: string;
  /** Branches (besides main/master) that may never be force-pushed: the project's working branches. */
  protectedBranches?: string[];
  /** Commands the manager approved for this shift: allowed although they leave the workstation. */
  approvedCommands?: string[];
  /** A "Scan with DevOps" shift: read-only. The guard refuses commands that start, build, install, connect or write (devops/guard.ts). */
  readOnlyScan?: boolean;
  /** For a shift: its kind, copied into every audit entry. */
  shiftKind?: 'devops' | 'release_prep';
  /** Branches the session may not change at all (release prep: the release branch). */
  frozenBranches?: string[];
  /** GWP-566: release prep never pushes (the guard's `push_through_runner` rule): the runner pushes the release work. */
  noPush?: boolean;
  /** Repositories of the plan that post as an app (the guard's `app_repo` rule); absent without an app. */
  appRepos?: Array<{ remote: string; label: string; botEmail: string }>;
  /** The commit e-mail of the session's environment. */
  identityEmail?: string;
  /** T4: the session's installs run with scripts off; the guard refuses the managers that have no safe env switch. */
  installScriptsOff?: boolean;
  /** T10: the DevOps access switches (narrowed by the local policy) the guard enforces; absent: not enforced (release prep). */
  access?: { allowInstall: boolean; allowDocker: boolean; allowedPaths: string[] };
  /** gate-fixes-1 F3: why Docker cannot be reached in this session at all (no daemon, off on this computer); absent: it can. */
  dockerUnavailable?: string;
}

/**
 * A granted delegation target exposed as a native Claude Code subagent (`--agents`): it runs inside the parent's process, with
 * the parent's permission rules and sandbox, on the target's own model, with `tools` narrowed to the target's profile. Only
 * targets whose profile a native subagent can honour exactly are exposed (`nativeHonoursProfile`); the rest use `aom delegate`.
 */
export interface NativeSubagent {
  /** The subagent type the model names in the `Agent` tool (`acme-analyst`). */
  name: string;
  /** The grant's handle (`acme:analyst`, `agent:rex`): what the server knows the target by. */
  handle: string;
  description: string;
  prompt: string;
  /** Claude Code tool names. */
  tools: string[];
  /** A Claude Code model alias or id. */
  model: string;
  profile: 'read_only' | 'edit' | 'shell';
  /** The grant's time limit for one call, in seconds (R3c): past it the subagent's tool calls are refused. */
  timeoutSec?: number;
}

/** What a native subagent used, read from the parent's transcript folder after the session ended. */
export interface NativeSubagentUsage {
  /** The parent's `Agent` tool call that started it. */
  toolUseId: string;
  /** The subagent type. */
  name: string;
  usage: Usage;
  durationMs?: number;
  /** The first lines of its last reply. */
  summary?: string;
}

/** A read-only vault clone (one of `readDirs`) of which only `keep` is readable under `<dir>/projects/`. */
export interface ScopedVaultInput {
  dir: string;
  keep: string;
}

export interface ShiftStartInput {
  shiftId: string;
  /** Rendered card prompt (section 13.2). */
  prompt: string;
  /** Rendered role + standing orders + PROJECT.md + aom contract. */
  instructionsMarkdown: string;
  /** The `# This shift` notes that open the prompt (re-delivered after a compaction where the runtime can). */
  shiftContextMarkdown?: string;
  /** Worktree path or agent scratch dir. */
  cwd: string;
  /**
   * Path-limited edit: the globs the session may write (the guard's `effectiveWritableGlobs`: the role's globs plus the
   * architect's investigation folder and report path). Absent: the role's own `writableGlobs`.
   */
  writeScopeGlobs?: string[];
  sandbox: Pick<Sandbox, 'home' | 'configDir' | 'scratch' | 'tmp' | 'cacheRoot'>;
  agent: AgentRuntimeSpec;
  /** AOM_IPC_URL, AOM_SHIFT_TOKEN, AOM_SHIFT_ID, AOM_SHIFT_ENV_FILE, PATH prefix, plus the sandbox env. */
  env: Record<string, string>;
  /** Read access: vault folder of the card's project. */
  addDirs: string[];
  /**
   * Read-only folders besides the vault: the project's reference repositories (resolved to local clones). Never
   * writable; secret files inside stay unreadable (claude-policy.ts).
   */
  readDirs?: string[];
  /**
   * Card shifts: the organization vault clone (one of `readDirs`) and the card's own project folder in it. The other
   * projects' folders of that clone stay unreadable (claude-policy.ts `vaultSiblingMasks`).
   */
  scopedVaults?: ScopedVaultInput[];
  /** Directories of the agent toolchains (bin and read dirs) sandboxed commands may read (registry.ts). */
  toolchainReadDirs?: string[];
  /**
   * Plugin MCP servers the project's Owner granted (names). The adapter writes the ones the role may call into the
   * agent's MCP config, with the configuration from this workstation's plugins.
   */
  mcpServers?: string[];
  /**
   * Hosts the shell may reach besides the package registries for this shift only: the deployed target a tester tests
   * (docs/design/run-and-integration-tests.md D7). Hostnames; an entry may carry a port (`127.0.0.1:5433`), which the
   * sandbox's proxy then limits to that port.
   */
  extraAllowedDomains?: string[];
  /**
   * The project's local test services this shift may reach: exact loopback `host:port` entries, decided by the supervisor
   * (sandbox/test-services.ts). Only a shift start sets it; a chat never does.
   */
  testServiceDomains?: string[];
  maxShiftMinutes: number;
  /** Continue this session (`claude --resume`): a chat's earlier turns, or a card shift that resumes its agent's session. */
  resumeSessionId?: string;
  /** The kind of shift (card shifts get the longer shell timeout for `aom question --wait`). */
  kind?: 'card' | 'question' | 'devops' | 'ba_task' | 'ceo' | 'release_prep' | 'consult';
  /** Short shifts (question, CEO, DevOps, QA steps) set the prompt cache to 5 minutes: a 1-hour write costs 2x. */
  promptCacheTtl?: '5m';
  /** The DevOps guard hook's inputs (a DevOps shift or chat only; see devops/guard.ts). */
  devopsGuard?: DevopsGuardInput;
  /**
   * quiet-approvals R1 [B2]: a DevOps request or chat turn inside the box: the builder profile (read, edit, shell, no web)
   * in the OS sandbox, which must be enforced (fail closed), with a private HOME and the subprocess scrub forced on.
   */
  devopsBox?: boolean;
  /**
   * quiet-approvals phase B: the request a boxed DevOps session works for (its own folder, config dir and tmp). With it
   * the runner builds the box itself (inner for `devopsBox`, else outer) around Claude Code, whose own sandbox is off.
   */
  boxRequestId?: string;
  /** quiet-approvals S7: paths inside the box's writable folder that stay read-only (a scratch clone's git config and hooks). */
  boxReadOnly?: string[];
  /**
   * GWP-600: a woken CEO shift in the runner's read box (`selectShiftProfile`): the outer box narrowed (no git credentials, no
   * tool folder, no worktrees folder), the batch's project clones (`readDirs`) read-only with secret files masked, the model
   * route as the only way out. Set by the supervisor only; an adapter that cannot start it falls back to the restricted profile.
   */
  ceoReadBox?: boolean;
  /**
   * GWP-600: the project clones among `readDirs` that only the read box opens. A read box that cannot start drops these (and
   * only these): the organization vault folders a restricted CEO shift reads stay in `readDirs`.
   */
  ceoReadClones?: string[];
  /**
   * Serve the typed browser tool (`mcp__aom_browser__browser`, docs/RUNNER.md "Typed tool") in this shift. Set by the
   * supervisor only for a browser shift whose `aom browser` is available, on an adapter with `browserMcp`, when switched on.
   */
  browserMcp?: true;
  /**
   * runner-bare-bin (S7): where the model proxy's ledger sends the boxed session's audit entries (each Bash call the model
   * requested, and the box's claim that it saw a result). The supervisor records and reports them, never through the box.
   */
  boxAudit?: (entries: DevopsAuditEntry[]) => void;
  /**
   * quiet-approvals phase B (R4-B2): Docker for an outer-box session, through the gatekeeper only: the real daemon socket
   * (never in the box), this runner's label, and whether test containers may reach the internet (the local ceiling).
   */
  dockerGate?: {
    upstream: string;
    instance: string;
    containerEgress: boolean;
    owner?: { requestId: string; shiftId: string; cardRef?: string };
  };
  /** Rework 1 (REVIEW S3): the outer box's way out besides the model and the registries (git remotes, deploy targets). */
  outerEgress?: { hosts: string[]; endpoints: string[]; privateEndpoints: string[] };
  /**
   * gate-fixes-3 (c): outer box only, with the local "download tools" tick: the DevOps tools folder `dir`
   * (`<tcRoot>/devops`, under `root` = `<tcRoot>`) the session may create new `<tool>/<version>` folders in, and the
   * pinned subroots that stay read-only. Absent or null: no toolchain write.
   */
  toolchainWrite?: ToolchainWrite | null;
  /** Rework 1 (REVIEW S2): the local ceiling's folder roots; a Desk folder grant is bound by fd only under one of them. */
  ceilingRoots?: string[];
  /**
   * gate-fixes-5 Rework 2 (AC3), p8: both boxes of a DevOps request: the "Always" folders of the narrowed access
   * (`allowedPaths`) plus the locally remembered write folders (`rememberedWrites`), under the local ceiling. The box binds each one writable by checked fd (`openGrantFolder`
   * against `ceilingRoots`), so a remembered grant works on the next request without leaving the box.
   */
  alwaysWriteFolders?: string[];
  /**
   * p3 card 8: outer box only: the folders `aom devops-outside --write` named, given only after a LOCAL yes on that held
   * item. The box opens each one as an Allow once folder through the same `openGrantFolder` (ceiling, deny lists, avoid).
   */
  onceWriteFolders?: string[];
  /**
   * GWP-566: a release-prep shift in the outer box. `worktree` (= cwd) is the box's only writable work folder, for this shift
   * only (never recorded or remembered); `clone` is the project's main clone, read-only (git reads the worktree's objects and
   * admin dir there). With it the box gets no credentials, no tool folder, no grants, no Docker and no egress besides the model.
   */
  releasePrepBox?: { worktree: string; clone: string };
  /** The Claude account this shift runs on (absent: `main`). Its config dir is `sandbox.configDir`, one per account per agent. */
  account?: string;
  /**
   * The skills granted to this agent (resolved from the registry; untrusted packs and disabled scripts already removed). A
   * runtime with native skills writes exactly these into its private skills folder (`materializeSkills`); it never loads the
   * account's own. Absent or empty: the runtime loads no skills.
   */
  grantedSkills?: GrantedSkill[];
  /** The organization the shift belongs to: an organization's provider key counts only for its own organization. */
  orgId?: string;
  /** Granted delegation targets a native-subagent runtime (Claude Code) exposes. Absent or empty: it exposes none and the tool is off. */
  subagents?: NativeSubagent[];
  /** Raw runtime stream is appended here (logs/shifts/<shiftId>.jsonl). */
  logFile?: string;
}

export type RuntimeEvent =
  | { kind: 'delta'; text: string }
  | { kind: 'session'; runtimeSessionId: string }
  | { kind: 'progress'; text: string }
  /** `id`: the runtime's id of the call, to match its result (absent: the runtime does not give one). */
  | { kind: 'tool'; name: string; summary: string; id?: string }
  /** The result of a tool call: how many bytes of text it returned (counted, never kept). */
  | {
      kind: 'toolresult';
      id: string;
      bytes: number;
      /** The result was flagged `is_error`. */
      isError?: boolean;
      /** The call was denied by the permission mode (a headless `dontAsk` run): an error that is a refusal. */
      refused?: boolean;
    }
  /** A thinking block started (its content is never forwarded). Chat activity only. */
  | { kind: 'thinking' }
  /** A new assistant text block started (`--include-partial-messages`): the deltas that follow belong to it. Chat only. */
  | { kind: 'textstart' }
  | { kind: 'usage'; usage: Usage }
  | { kind: 'final'; text: string }
  | {
      kind: 'exit';
      code: number | null;
      signal?: string;
      error?: string;
      /** The process never ran (spawn failed: E2BIG, ENOENT, EACCES, ...): not an agent crash. `error` says why. */
      startFailed?: boolean;
      /** The runtime's login does not work (expired / not signed in): the shift is put back, not counted as a crash. */
      authFailed?: boolean;
      /** The subscription's usage limit was hit; it resets at `until` (ISO). The shift is put back, not counted as a crash. */
      usageLimit?: { until: string };
    };

export interface RuntimeSession {
  events(): AsyncIterable<RuntimeEvent>;
  /** SIGTERM, then SIGKILL after 10 s (tree kill on Windows). Resolves once the process is gone. */
  stop(reason: string): Promise<void>;
  usage(): Usage;
  /** The size of the session's context right now (last call's input + cache read + cache write); absent: not measured. */
  contextTokens?(): number;
  /** The usage of the session's first model call (uncached input, cache read, cache creation); absent: not measured. */
  firstCallUsage?(): Usage | undefined;
  /** Kills the commands the agent is running (its tool process trees) and lets the agent go on. Returns how many processes. */
  killTools?(): Promise<number>;
  /** When the runtime last wrote anything (epoch ms); the idle watchdog reads it. */
  lastActivityAt?(): number;
  /** Native subagents the session ran (Claude Code), read from its transcripts; call after the session ended. */
  nativeSubagentUsage?(): NativeSubagentUsage[];
  /**
   * runner-bare-bin (B5): the DevOps guard configuration the runner wrote for an outer box, kept in memory (never read back
   * from the box). The supervisor judges a blocked command with it itself. Absent: no guard (the inner box), so no switch.
   */
  guardConfig?: GuardConfig;
  /**
   * gate-fixes-5 (S1): what the outer box checked its write grant folders against (ceiling roots, never-list, the plan's
   * own folders), kept in memory so an ask is judged by the same `grantPrecheck` as the launch. Absent: no grant possible.
   */
  grantContext?: GrantContext;
  /** gate-fixes-6: the folders the outer box opened read-write (once and Always), real paths. Absent: none. */
  grantFolders?: string[];
  /**
   * Path-limited edit: the write scope the session's box was started with (its bind mounts are fixed from then on). A merge of
   * main during the session that conflicts outside it is undone. Absent: the session has no write scope.
   */
  writeScope?: WriteScope;
  /**
   * GWP-538: the session's sandbox kept other cards' branches read-only for its whole life (the main-clone shield on Linux,
   * Seatbelt on macOS, the harness box). Absent or false: unfenced, so the runner puts back what changed on other cards'
   * branches at the end of the shift.
   */
  otherBranchesFenced?: boolean;
  /**
   * GWP-652: the folders `aom file read|list` may read in this session. Set only by an adapter whose commands all run inside
   * the runner's harness box with the shell limited to aom (the Codex CEO read box), so the box's masks apply to every read.
   * Absent: `aom file` is not available.
   */
  inBoxReadRoots?: string[];
}

export interface ChatStartInput {
  chatId: string;
  /** The user's message (one headless call per message). */
  message: string;
  /** Agent scratch dir, or the card worktree when the chat has a card in context (read only). */
  cwd: string;
  sandbox: Pick<Sandbox, 'home' | 'configDir' | 'scratch' | 'tmp' | 'cacheRoot'>;
  agent: AgentRuntimeSpec;
  /** AOM_IPC_URL, AOM_SHIFT_TOKEN (chat scoped), AOM_SHIFT_ID, AOM_SHIFT_ENV_FILE, PATH prefix, plus the sandbox env. */
  env: Record<string, string>;
  /** Previous runtime session of this conversation. */
  resumeSessionId?: string;
  /** Read-only folders: the project's own clones and its reference repositories on this workstation. */
  readDirs?: string[];
  /** A delegated child of a card shift: the same partly readable vault clones as its parent (`ShiftStartInput`). */
  scopedVaults?: ScopedVaultInput[];
  /** Directories of the agent toolchains sandboxed commands may read. */
  toolchainReadDirs?: string[];
  /** Tools are limited to reading (and the chat-scoped `aom` verbs). */
  readOnly: boolean;
  /**
   * An @mention that works (owner decision 2026-10-25): `cwd` is the card's working folder, writable, and the session's tools are
   * the agent's own permissions as the server cut them (edit, shell), under the shift policy. Claude Code only.
   */
  work?: boolean;
  /** The DevOps engineer's chat: the guard hook's inputs (no approved commands: off-workstation work goes through a request). */
  devopsGuard?: DevopsGuardInput;
  /**
   * quiet-approvals R1 [B2]: a DevOps request or chat turn inside the box: the builder profile (read, edit, shell, no web)
   * in the OS sandbox, which must be enforced (fail closed), with a private HOME and the subprocess scrub forced on.
   */
  devopsBox?: boolean;
  /** What the server told the agent about this conversation (card, project, M7: the intake). */
  context?: ChatContext;
  /** M7: the BA's intake chat: it may read the ticket with the user's Jira tool (MCP) configured on this workstation. */
  intake?: boolean;
  /** The Claude account of this chat (absent: `main`; chats always use main today). */
  account?: string;
  /** A turn of a discovery or boardroom session: the mock runtime plays a facilitator or the CEO from the turn's message. */
  sessionTurn?: {
    kind: 'discovery' | 'boardroom' | 'persona_chat';
    speakerKind: 'agent' | 'persona';
    personaKey?: string;
    /** What the turn is for (`facilitator`, `board_speaker`, ...): the direct-model runtime offers the tools it allows. */
    purpose?: string;
  };
  /**
   * The rendered instructions, for a runtime that takes them with the call instead of from a file in its config dir
   * (`instructionStyle 'tools'`: the direct-model runtime).
   */
  instructions?: string;
  /**
   * The rendered instructions for a `cli` runtime (Claude Code, Gemini, Codex, opencode): the adapter writes them into the
   * session's own place, so an overlapping session of the same agent never sees them. Without it the session gets none.
   */
  instructionsMarkdown?: string;
  /** See `ShiftStartInput.grantedSkills`. */
  grantedSkills?: GrantedSkill[];
  /** The playbooks this agent may start with `aom playbook run` (granted; absent or empty: none). */
  playbookGrants?: string[];
  /** See `ShiftStartInput.subagents`. */
  subagents?: NativeSubagent[];
  /** The direct-model runtime offers the `delegate` tool: the turn holds delegation targets. */
  delegate?: boolean;
  /** A narrower step cap than the runtime's own (a delegate's: `DELEGATE_LIMITS.maxSteps`). Only the direct-model runtime has steps. */
  maxSteps?: number;
  /** The organization of the chat or session turn: its provider key (not another organization's) is the one used. */
  orgId?: string;
  /**
   * A reviewer run on a PR-only repository: Claude Code then uses the reviewer policy of that run (read-only checkout,
   * no network, no git dir) instead of the chat settings. No MCP server, skill or subagent is written for it.
   */
  reviewRun?: ReviewerRun;
  logFile?: string;
}

/**
 * A CEO owner or order turn in the full-power profile (docs/design/ceo-front-door.md section 3.3): the Owner's own Claude
 * Code on his workstation, with his `~/.claude`, his home directory and no Guildwise sandbox.
 */
export interface OwnerTurnInput {
  chatId: string;
  mode: 'owner' | 'order';
  /** The full user message (context block, queue note and the message itself). */
  message: string;
  /** The conversation's fixed working directory (`--resume` keys sessions by it). */
  cwd: string;
  agent: AgentRuntimeSpec;
  /** AOM_IPC_URL, AOM_IPC_SOCKET, AOM_SHIFT_TOKEN, AOM_SHIFT_ID, AOM_CEO_TURN_DIR, AOM_SHIFT_ENV_FILE, PATH (runner bin first). */
  env: Record<string, string>;
  /** `<runner root>/ceo-turns/<chatId>`: holds ceo-brief.md, aom-permission.json, floor.json, guard.json. */
  turnDir: string;
  /**
   * `<runner root>/ceo-conversations/<agentId>/<threadId>`: the kept `config/` (transcript) and `work/` of an owner conversation.
   * Absent: both inside `turnDir` (order turns).
   */
  conversationDir?: string;
  resumeSessionId?: string;
  addDirs?: string[];
  logFile?: string;
  /**
   * `owner` turns only: `bypass` (explicit opt-in) runs Claude Code in `bypassPermissions`, `auto` (default) in the classifier mode with the desk
   * relay. An `order` turn always runs `auto`, whatever this says.
   */
  permissionMode?: 'bypass' | 'auto';
}

export interface RuntimeAdapter {
  readonly id: string;
  /**
   * How the runtime acts: `cli` (default) runs `aom ...` commands in a shell; `tools` has no shell and calls typed tools
   * (the direct-model runtime), so its instructions are rendered for tools and passed with `startChat` (`instructions`).
   */
  readonly instructionStyle?: 'cli' | 'tools';
  /** The adapter can serve the typed browser tool (`ShiftStartInput.browserMcp`). Absent: it cannot. */
  readonly browserMcp?: true;
  /** Probed at start and every 10 min. */
  capabilities(): Promise<RuntimeCapabilities>;
  /**
   * Path-limited edit: which enforcement an architect's or writer's shift would get here now (`pathLimitedEnforcement`, with the
   * exact inputs the shift start uses). Absent: the runtime does not run path-limited sessions (direct-model, mock).
   */
  pathLimitedEnforcement?(): Promise<PathLimitedEnforcement>;
  /**
   * True when the runtime's CLI and its shell reach the network only through the runner's egress proxy (the harness box), so a
   * declared local test service can be opened there as an exact proxy entry. Absent: false.
   */
  usesEgressProxy?(): boolean;
  /**
   * quiet-approvals [B2]: a runtime that builds the DevOps safety box (`devopsBox`) implements this: why the box cannot
   * start here, or null. A runtime without it never runs a DevOps request inside the box (it is held: fail closed).
   */
  boxMissing?(agent?: { model: string; orgId?: string; account?: string }): string | null;
  /**
   * GWP-566: why a DevOps release prep cannot get the outer box narrowed for it on this computer though the box starts
   * (Claude Code on macOS), or null. Absent: null. The route refuses the prep with it, before any yes.
   */
  prepBoxMissing?(): string | null;
  /**
   * GWP-600: why a woken CEO shift cannot get the read box on this computer with this runtime, or null. Absent: the runtime
   * never holds it (the shift runs restricted, as before).
   */
  ceoReadBoxMissing?(): string | null;
  /**
   * GWP-519: a runtime whose outer DevOps box is guarded by the runner's guard shell (opencode) implements this: why the guard
   * shell cannot run on this computer, or null. Claude Code (its own hook) does not. Fail closed: a reason refuses outer work.
   */
  guardShellMissing?(): string | null;
  /** GWP-519: what this runtime's outer DevOps box cannot provide yet, with the reason; absent: nothing is missing. */
  outerBoxLacks?(): { docker?: string; toolWrite?: string };
  /**
   * GWP-509: where the DevOps rule sees this runtime run here (Codex: the runner's harness sandbox or its own), for the
   * runner's checks before it routes or holds anything; absent: nothing to add. GWP-650: and the version of the binary a box
   * would start, for a runtime whose DevOps runs only on proven versions (Codex).
   */
  devopsEnvironment?(): Pick<RuntimeEnvironment, 'harness' | 'runtimeVersion'>;
  /**
   * Writes the instructions where a runtime reads them from a shared file (the mock). The CLI runtimes take them with the start
   * input (`instructionsMarkdown`) instead and implement this as a no-op.
   */
  writeInstructions(
    sandbox: Pick<Sandbox, 'home' | 'configDir' | 'scratch' | 'tmp' | 'cacheRoot'>,
    markdown: string,
  ): Promise<void>;
  start(input: ShiftStartInput): Promise<RuntimeSession>;
  /**
   * A cheap check that the runtime's login still works, made before a shift starts so the first shift after an expiry
   * is put back (`auth_expired`, no penalty) instead of crashing. Claude Code: reads the login's expiry and only when it
   * is near makes one minimal call (which also refreshes it). Absent: no login to check.
   */
  checkLogin?(account?: string): Promise<'ok' | 'expired' | 'unknown'>;
  /** May a shift run on this account now: known, signed in and not over its usage limit? (Claude Code.) Absent: always. */
  accountGate?(account: string): AccountGate;
  /**
   * Chat (docs/ARCHITECTURE.md section 14): one headless call per user message, streaming `delta` events, ending with
   * `session` (to resume next time), `usage`, `final` and `exit`.
   */
  startChat?(input: ChatStartInput): Promise<RuntimeSession>;
  /**
   * Is the chat session `sessionId` on this workstation, so `resumeSessionId` can continue it? False: the runner starts a new
   * session with the conversation history instead. Absent: assumed present.
   */
  hasSession?(input: { sandbox: Pick<Sandbox, 'configDir'>; cwd: string; sessionId: string }): boolean;
  /** The CEO's full-power turn (never used for a shift): only `ChatManager` calls it, after `selectChatProfile`. */
  startOwnerTurn?(input: OwnerTurnInput): Promise<RuntimeSession>;
}

/** gate-fixes-3: the toolchain write of an outer box (see `ShiftStartInput.toolchainWrite`). */
export interface ToolchainWrite {
  root: string;
  dir: string;
  pinned: string[];
}
