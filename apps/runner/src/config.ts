import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  CI_POSTGRES_VERSIONS,
  ClaudeAccountKeySchema,
  OfficeReasonSchema,
  ProviderAccountKeySchema,
  RelayKindSchema,
} from '@aom/shared';
import { z } from 'zod';
import { cliHint } from './policy/local-command.ts';

/** An additional Claude account of this workstation (docs/design/claude-accounts.md section 2.1). */
export const ClaudeAccountConfigSchema = z.object({
  key: ClaudeAccountKeySchema,
  /** Claude Code config dir; '~' allowed. Default '~/.claude-gw-<key>' (created when missing). */
  configDir: z.string().optional(),
  /** 'config_dir' (default) or 'token' (`secrets/claude-accounts/<key>.json` holds an oauth token or API key). */
  source: z.enum(['config_dir', 'token']).default('config_dir'),
});
export type ClaudeAccountConfig = z.infer<typeof ClaudeAccountConfigSchema>;

/**
 * A named login account of Codex or the Gemini CLI (S-A, docs/design/discovery-boardroom-registry.md): the CLI's own login kept in
 * a folder of its own. Codex: the folder is a `CODEX_HOME` (default `~/.codex-gw-<key>`, with `auth.json`). Gemini: the folder is
 * the account's `GEMINI_CLI_HOME` (default `~/.gemini-gw-<key>`, with `.gemini/` inside). The main account stays the owner's own
 * login (`loginDir`, else `~/.codex` / `~/.gemini`).
 */
export const LoginAccountConfigSchema = z.object({
  key: ProviderAccountKeySchema,
  /** The account's folder; '~' allowed. Default as above (created when missing, marked as runner-owned). */
  loginDir: z.string().optional(),
});
export type LoginAccountConfig = z.infer<typeof LoginAccountConfigSchema>;

export const ClaudeRuntimeConfigSchema = z.object({
  bin: z.string().default('claude'),
  /** `oauth`: `oauthToken` (from `claude setup-token`); `api_key`: `apiKey`; `default`: link `~/.claude/.credentials.json`. */
  authMode: z.enum(['oauth', 'api_key', 'default']).default('default'),
  oauthToken: z.string().optional(),
  apiKey: z.string().optional(),
  /**
   * M7, the BA's intake chat: the Jira tool of this workstation. `mcpConfig` is the path of an MCP config file (with the
   * Jira server and its credentials, which never leave this machine); `allowedTools` lists what the chat may use
   * without asking (`mcp__<server>`, `WebFetch`, ...). Without it the chat has no tools beyond `aom`, `gh` and reading.
   */
  /**
   * OS-level sandbox around the agent's shell (Claude Code's own: bubblewrap + socat on Linux/WSL2, Seatbelt on
   * macOS). `required` (default): the runtime is unavailable, and sessions refuse to start, without it.
   * `best_effort`: run unsandboxed when it cannot start. `off`: no sandbox (permission rules still apply).
   */
  sandbox: z.enum(['required', 'best_effort', 'off']).default('required'),
  /**
   * Linux/WSL2: start a session on a linked worktree inside a private mount view in which the main clone is a copy-on-write
   * overlay, so the sandbox's mount points never reach the host's `.git` (sandbox/main-clone-shield.ts). `auto` (default): on
   * when bwrap supports it, otherwise a warning and the leftover sweep is the only defence. `off`: never.
   */
  mainCloneShield: z.enum(['auto', 'off']).default('auto'),
  /**
   * Explicit acknowledgement that agents may run with no OS sandbox. `best_effort` on a platform that cannot sandbox
   * (native Windows) starts unsandboxed only with this set; without it the runtime reports itself unavailable.
   * `off` needs no flag (it is the opt-in). Default false.
   */
  allowUnsandboxed: z.boolean().default(false),
  /** Extra hosts agents' shell commands may reach (private package mirrors, an internal git host). */
  extraAllowedDomains: z.array(z.string()).default([]),
  /**
   * Extra toolchain directories sandboxed shell commands may read (e.g. ~/.dotnet, ~/.cargo, ~/.local/bin). The
   * read block hides /home from sandboxed commands; the Node install the runner itself runs on is re-opened
   * automatically. Never list a directory that holds credentials.
   */
  toolchainPaths: z.array(z.string()).default([]),
  /**
   * Sets CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1: Claude Code removes credentials from the environment of everything its
   * shell starts and, on Linux, isolates the PID namespace so `/proc/<pid>/environ` of other processes is unreadable.
   * It also removes AOM_SHIFT_TOKEN (Claude Code 2.1.251+); `aom` then reads it from the session's own 0600 file named
   * by AOM_SHIFT_ENV_FILE (session/shift-credential.ts), and the `aom` hooks (skill and subagent guards) get that path in
   * their command (claude-code.ts `hookPrefix`). On by default since 1.10.0 (R18-L, owner 2026-11-21); `false` opts out.
   * With it, Claude Code 2.1.330 mounts over more names in the working directory (`package.json`, lockfiles, `.env*`,
   * `scripts`, `.git/config.lock`, ...): the read-only placeholders and the stub filters cover them (sandbox-placeholders.ts).
   */
  scrubSubprocessEnv: z.boolean().default(true),
  /** Additional accounts besides the main one (today's credential); named by the key a project uses. */
  accounts: z.array(ClaudeAccountConfigSchema).default([]),
  intake: z
    .object({ mcpConfig: z.string().optional(), allowedTools: z.array(z.string()).default([]) })
    .optional(),
});

/**
 * Jira on this workstation, for posting approved updates (M8). The runner posts with the owner's own API token over
 * REST; the token stays in this file (mode 0600) and nowhere else. `email` + `apiToken` is Jira Cloud (basic auth);
 * `apiToken` alone is a personal access token (bearer) for Jira Data Center.
 */
export const JiraConfigSchema = z.object({
  baseUrl: z.string().min(1),
  email: z.string().optional(),
  apiToken: z.string().min(1),
});
export type JiraConfig = z.infer<typeof JiraConfigSchema>;

/**
 * The Codex CLI runtime (docs/RUNNER.md, "Codex CLI runtime"). Registered only when the `codex` binary is found: on PATH, or at
 * `bin`. Its OS sandbox is always on (no `off`), either the runner's harness sandbox (Linux) or Codex's own (macOS): the runtime is
 * unavailable where it does not run.
 */
export const CodexRuntimeConfigSchema = z.object({
  /** `false`: never register the runtime, even when `codex` is installed. */
  enabled: z.boolean().default(true),
  /** Path of the `codex` binary (`~` allowed). Absent: look for `codex` on PATH. */
  bin: z.string().optional(),
  /**
   * `login` (default): the owner's own `codex login` (ChatGPT sign-in or a stored API key) is copied into each agent's private
   * Codex home for a session and a refreshed login is handed back. `api_key`: `apiKey` is passed as CODEX_API_KEY and no
   * login file is read.
   */
  authMode: z.enum(['login', 'api_key']).default('login'),
  apiKey: z.string().optional(),
  /** The folder holding the owner's `auth.json` (`~` allowed). Default `$CODEX_HOME`, else `~/.codex`. */
  loginDir: z.string().optional(),
  /** Extra toolchain directories sandboxed shell commands may read (see the claude-code setting of the same name). */
  toolchainPaths: z.array(z.string()).default([]),
  /**
   * Where the sandbox comes from. `auto` (default): on Linux and WSL2 the runner's own bubblewrap sandbox and egress proxy around
   * the whole CLI, as for Gemini and opencode (R3c); elsewhere (macOS) Codex's own permission profile. `harness` / `native` force one.
   */
  sandbox: z.enum(['auto', 'harness', 'native']).optional(),
  /** More hosts the sandboxed CLI and its shell may reach (the harness sandbox's domain allow-list). */
  extraAllowedDomains: z.array(z.string()).optional(),
  /** Named login accounts besides the main one (`loginDir`/`~/.codex`); a project names one by its key. */
  accounts: z.array(LoginAccountConfigSchema).default([]),
});
export type CodexRuntimeConfig = z.infer<typeof CodexRuntimeConfigSchema>;

/**
 * The Gemini CLI runtime (docs/RUNNER.md, "Gemini CLI runtime"). Registered only when the `gemini` binary is found: on PATH, or
 * at `bin`, on Linux. It runs inside the runner's own bubblewrap sandbox, always on: the runtime is unavailable where that does not run.
 */
export const GeminiRuntimeConfigSchema = z.object({
  /** `false`: never register the runtime, even when `gemini` is installed. */
  enabled: z.boolean().default(true),
  /** Path of the `gemini` binary (`~` allowed). Absent: look for `gemini` on PATH. */
  bin: z.string().optional(),
  /**
   * `auto` (default): the owner's Google login when there is one (it is a subscription, not billed per token), else the stored
   * `google` key. `login`: only the login. `api_key`: only the stored key (workstation key over organization key).
   */
  authMode: z.enum(['auto', 'login', 'api_key']).default('auto'),
  /** The owner's `.gemini` folder (`~` allowed). Default `$GEMINI_CLI_HOME/.gemini`, else `~/.gemini`. */
  loginDir: z.string().optional(),
  /** Extra toolchain directories the agent's commands may read. */
  toolchainPaths: z.array(z.string()).default([]),
  /** More hosts the agent's commands may reach (the package registries are always allowed). */
  extraAllowedDomains: z.array(z.string()).default([]),
  /** Model ids besides the built-in ones, reported to the server so they can be picked. */
  models: z.array(z.string().min(1).max(120)).default([]),
  /** Named Google-login accounts besides the main one (`loginDir`/`~/.gemini`); a project names one by its key. */
  accounts: z.array(LoginAccountConfigSchema).default([]),
});
export type GeminiRuntimeConfig = z.infer<typeof GeminiRuntimeConfigSchema>;

/**
 * The opencode runtime (docs/RUNNER.md, "opencode runtime"). Registered only when the `opencode` binary is found: on PATH, or at
 * `bin`, on Linux. It runs in the runner's own bubblewrap sandbox; its providers are the keys held under Settings > AI accounts > Model keys.
 */
export const OpencodeRuntimeConfigSchema = z.object({
  /** `false`: never register the runtime, even when `opencode` is installed. */
  enabled: z.boolean().default(true),
  /** Path of the `opencode` binary (`~` allowed). Absent: look for `opencode` on PATH. */
  bin: z.string().optional(),
  /** Extra toolchain directories the agent's commands may read. */
  toolchainPaths: z.array(z.string()).default([]),
  /** More hosts the agent's commands may reach (the package registries are always allowed). */
  extraAllowedDomains: z.array(z.string()).default([]),
});
export type OpencodeRuntimeConfig = z.infer<typeof OpencodeRuntimeConfigSchema>;

export const MockRuntimeConfigSchema = z.object({
  enabled: z.boolean().default(false),
  /** Narrow the advertised capabilities (default: all). */
  capabilities: z.array(z.string()).optional(),
  /** Test only: report this sandbox state in `hello` (the mock runs nothing in an OS sandbox either way). */
  sandbox: z.enum(['enforced', 'unsandboxed', 'unavailable']).optional(),
  sandboxReason: z.string().optional(),
});

/**
 * Local policy for connecting integrations from the web (docs/design/integrations-page.md D8). `allowWeb` false refuses every
 * web-submitted credential and sign-in on this workstation (`aom-runner integrations allow-web off`). Machine-wide logins
 * (`~/.claude`, `gh`, MCP sign-ins) are changed from the web only by the machine's primary pairing.
 */
export const IntegrationsPolicyConfigSchema = z.object({
  allowWeb: z.boolean().default(true),
  machineScopeFromWeb: z.enum(['primary', 'never']).default('primary'),
});

/**
 * The CEO's full-power profile (docs/design/ceo-front-door.md section 3.2): a cap the machine owner holds against any server.
 * `aom-runner ceo full-power on` lets the Owner's own CEO chat run as his real Claude Code session on this machine.
 */
export const CeoConfigSchema = z.object({
  fullPower: z.boolean().default(false),
  /**
   * How the Owner's own CEO chat is permitted (docs/RUNNER.md "CEO full power"). `bypass` (explicit opt-in, `full-power on --bypass`): Claude Code's
   * `bypassPermissions` mode, so nothing is judged or prompted, like the Owner's own terminal; the deny floor, the hook, the
   * credential scrub and the audit still apply. `auto`: the earlier behaviour, Claude Code's auto-mode classifier plus the
   * desk relay `auto` (default, also `on --strict`) is the earlier behaviour. Standing-order turns always use `auto`.
   */
  ownerPermissions: z.enum(['bypass', 'auto']).default('auto'),
});

/**
 * Retention of the agents' `scratch/` folders (docs/RUNNER.md, "Scratch retention"). Pruned after every shift and by a
 * periodic sweep, only while the agent has no shift or chat running.
 */
export const ScratchConfigSchema = z.object({
  enabled: z.boolean().default(true),
  /** Top-level entries not touched for this many days are removed. */
  maxAgeDays: z.number().positive().default(3),
  /** Per-agent cap in bytes (default 10 GB, 0: no cap); the oldest entries go first. */
  maxBytes: z
    .number()
    .int()
    .nonnegative()
    .default(10 * 1024 ** 3),
  /** Top-level names never pruned. */
  keep: z.array(z.string().min(1)).default([]),
  /** Hours between the periodic scratch and worktree sweeps (also run at start). */
  sweepIntervalHours: z.number().positive().default(4),
});

/** Limits of `aom fetch-pinned`; a call may only lower them. */
export const FetchPinnedConfigSchema = z.object({
  enabled: z.boolean().default(true),
  /** Largest download in bytes (default 512 MiB). */
  maxBytes: z
    .number()
    .int()
    .positive()
    .default(512 * 1024 ** 2),
  /** One call's overall time limit in seconds (all its downloads together). */
  timeoutSec: z.number().positive().default(300),
});
export type FetchPinnedConfig = z.infer<typeof FetchPinnedConfigSchema>;

/** An inbound relay integration this workstation serves (`guildwise-runner relay add`). */
export const RelayIntegrationConfigSchema = z.object({
  id: z.uuid(),
  kind: RelayKindSchema,
  label: z.string().max(80).optional(),
});
export const RelayConfigSchema = z.object({
  integrations: z.array(RelayIntegrationConfigSchema).default([]),
  /** Where the `generic` handler writes events; default `<data dir>/relay/inbox`. */
  sinkDir: z.string().optional(),
});

/** The clamd address of a platform: a unix socket on Linux, TCP elsewhere (clamd has no unix socket on Windows or Homebrew). */
export function defaultClamdAddress(platform: NodeJS.Platform = process.platform): string {
  return platform === 'linux' ? '/var/run/clamav/clamd.ctl' : '127.0.0.1:3310';
}

/**
 * Optional malware scan of public form uploads (docs/RUNNER.md, "Malware scan of form uploads"). Off by default: when
 * off, nothing contacts clamd and uploads are written as before.
 */
export const UploadScanConfigSchema = z.object({
  enabled: z.boolean().default(false),
  /** The clamd address: a unix socket path, or host:port (IPv6 as [::1]:3310). */
  clamd: z.string().min(1).default(defaultClamdAddress()),
  timeoutMs: z.number().int().min(1000).max(300_000).default(30_000),
  /** Where infected files are kept. Default: `<data dir>/quarantine`. Must be outside every storage destination. */
  quarantineDir: z.string().min(1).optional(),
});
export type UploadScanConfig = z.infer<typeof UploadScanConfigSchema>;

/**
 * The typed browser tool (docs/RUNNER.md "Runner browser tool", "Typed tool"): the runtimes, and optionally the models
 * (an exact id, or a prefix ending in `*`), whose browser shifts get `aom browser` as a typed MCP tool as well. Off by
 * default (no runtime listed).
 */
export const BrowserMcpConfigSchema = z.object({
  runtimes: z.array(z.string().min(1)).default([]),
  /** Empty: every model of a listed runtime. */
  models: z.array(z.string().min(1)).default([]),
});
export type BrowserMcpConfig = z.infer<typeof BrowserMcpConfigSchema>;

/** Whether `browserMcp` switches the typed browser tool on for this runtime and model. */
export function browserMcpWanted(
  cfg: BrowserMcpConfig | undefined,
  runtime: string,
  model: string | undefined,
): boolean {
  if (!cfg?.runtimes.includes(runtime)) return false;
  if (cfg.models.length === 0) return true;
  if (!model) return false;
  return cfg.models.some((m) => (m.endsWith('*') ? model.startsWith(m.slice(0, -1)) : model === m));
}

/** The runner's start warnings: each runtime `browserMcp` lists whose adapter cannot serve the typed browser tool. */
export function browserMcpIgnored(
  cfg: BrowserMcpConfig | undefined,
  adapters: ReadonlyMap<string, { readonly browserMcp?: true }>,
): string[] {
  return (cfg?.runtimes ?? [])
    .filter((r) => adapters.get(r)?.browserMcp !== true)
    .map((r) => `browserMcp: ${r} cannot serve the typed browser tool; ignored`);
}

/** The `mergeCheck` block of config.json: the merge-check service's per-job limits (see `merge-check/limits.ts`). */
export const MergeCheckConfigSchema = z.object({
  cpus: z.number().int().positive().max(1024).optional(),
  memoryMb: z.number().int().positive().optional(),
  pids: z.number().int().positive().max(32_768).optional(),
  jobMinutes: z
    .number()
    .int()
    .positive()
    .max(24 * 60)
    .optional(),
  tmpfsMb: z.number().int().positive().optional(),
  concurrency: z.number().int().min(1).max(2).optional(),
});
export type MergeCheckConfig = z.infer<typeof MergeCheckConfigSchema>;

/**
 * The CPU priority of agent sessions (docs/RUNNER.md, "Session priority"): each session, and every process it starts,
 * runs `nice` this much nicer than the runner (0: off). The runner and its handoff checks keep their priority.
 */
export const SessionPriorityConfigSchema = z.object({
  nice: z.number().int().min(0).max(19).default(10),
  /** Linux: also lower the scheduler autogroup of each session (best effort; a session can reset it). */
  autogroup: z.boolean().default(true),
});
export type SessionPriorityConfig = z.infer<typeof SessionPriorityConfigSchema>;

export const RunnerConfigSchema = z.object({
  /** The typed browser tool's switch (`BrowserMcpConfigSchema`); off by default. */
  browserMcp: BrowserMcpConfigSchema.default({ runtimes: [], models: [] }),
  /**
   * quiet-approvals S6: the port bridge image for test services, pinned by its digest (`name@sha256:...`). Absent: test
   * services from a recipe are not started on this computer.
   */
  testServicesBridgeImage: z
    .string()
    .regex(/^[a-z0-9./_-]+@sha256:[0-9a-f]{64}$/)
    .optional(),
  /** CI runs: the test Postgres image per version, pinned by digest (absent: the official tag, resolved to its digest). */
  ciPostgresImages: z
    .partialRecord(z.enum(CI_POSTGRES_VERSIONS), z.string().regex(/^[a-z0-9./_-]+@sha256:[0-9a-f]{64}$/))
    .optional(),
  /** CI runs at once on this computer (they never take shift slots). */
  maxConcurrentCiRuns: z.number().int().min(1).max(8).default(2),
  /**
   * `office`: office work only (native Windows with no Linux feature). Only the API-key, model-only runtime runs: no coding
   * CLI, no sandbox, no repositories, no files and no shell. Setup writes it; rerunning setup in full mode sets `full` again.
   */
  mode: z.enum(['full', 'office']).default('full'),
  /** Why this PC cannot run the Linux feature (office mode only); shown on the workstations screen. */
  officeReason: OfficeReasonSchema.optional(),
  serverUrl: z.string().min(1),
  workstationId: z.string().min(1),
  runnerToken: z.string().min(1),
  repoRoots: z.array(z.string()).default([]),
  /**
   * Organization source folders: `{ [organizationId]: folder }`. Agents whose role may read the organization's code (the
   * architect) can read every git repository under the folder of their organization, read-only, secret files blocked.
   * Set with `aom-runner org-folder set`; the folder must sit inside one of `repoRoots` (never the home or data dir).
   * The server never learns the path.
   */
  orgSourceFolders: z.record(z.string(), z.string()).default({}),
  /**
   * Days a chat on a direct-model provider keeps its text on this workstation (`direct-chats/`). Older chats are deleted by a
   * pruning job (at start and every six hours); a deleted chat simply starts afresh when the person writes in it again. 0: keep forever.
   */
  directChatRetentionDays: z.number().int().min(0).max(3650).default(90),
  runtimes: z
    .object({
      'claude-code': ClaudeRuntimeConfigSchema.default(ClaudeRuntimeConfigSchema.parse({})),
      mock: MockRuntimeConfigSchema.optional(),
      codex: CodexRuntimeConfigSchema.optional(),
      gemini: GeminiRuntimeConfigSchema.optional(),
      opencode: OpencodeRuntimeConfigSchema.optional(),
    })
    .default({ 'claude-code': ClaudeRuntimeConfigSchema.parse({}) }),
  /** M8: credentials for posting approved updates to Jira (GitHub uses this machine's `gh` login). */
  jira: JiraConfigSchema.optional(),
  /** The CEO's full-power switch (see `CeoConfigSchema`). */
  ceo: CeoConfigSchema.default(CeoConfigSchema.parse({})),
  /** Integrations page policy (see `IntegrationsPolicyConfigSchema`). */
  integrations: IntegrationsPolicyConfigSchema.default(IntegrationsPolicyConfigSchema.parse({})),
  /**
   * The .NET install root agents use (`~` allowed). By default the runner picks the root with the most SDK versions
   * among `$DOTNET_ROOT`, `~/.dotnet`, `/usr/share/dotnet`, ... and the root behind `dotnet` on PATH.
   */
  dotnetRoot: z.string().optional(),
  maxConcurrentShifts: z.number().int().positive().default(4),
  /** Agent sessions and everything they start run at a lower CPU priority (see `SessionPriorityConfigSchema`). */
  sessionPriority: SessionPriorityConfigSchema.default(SessionPriorityConfigSchema.parse({})),
  /**
   * Low disk space (GB): below the warning limit the owner is told once, below the stop limit no new shift starts. The
   * owner's setting on Settings > Computers wins; defaults 15 / 5.
   */
  diskWarnGb: z.number().positive().optional(),
  diskStopGb: z.number().positive().optional(),
  /** Run a branch (#58): how many run environments this workstation holds at once, and the range allocated ports come from. */
  maxRunEnvironments: z.number().int().positive().default(3),
  runPortRange: z
    .object({ from: z.number().int().min(1024).max(65535), to: z.number().int().min(1024).max(65535) })
    .refine((r) => r.from <= r.to, { message: 'runPortRange.from must not exceed to' })
    .default({ from: 20000, to: 29999 }),
  vaultSyncIntervalSec: z.number().int().positive().default(300),
  /** Inbound webhook relay: the integrations this workstation serves (business mode). */
  relay: RelayConfigSchema.default(RelayConfigSchema.parse({})),
  /** Disk retention of the agents' scratch folders (see `ScratchConfigSchema`). */
  scratch: ScratchConfigSchema.default(ScratchConfigSchema.parse({})),
  /** `aom fetch-pinned` limits (see `FetchPinnedConfigSchema`). */
  fetchPinned: FetchPinnedConfigSchema.default(FetchPinnedConfigSchema.parse({})),
  /** Malware scan of public form uploads (see `UploadScanConfigSchema`). */
  uploadScan: UploadScanConfigSchema.default(UploadScanConfigSchema.parse({})),
  /**
   * Prepare a card worktree the runner creates (submodules at their pinned commits, the project's dependencies installed
   * in the run-step sandbox) before the agent starts. A kill switch: false leaves new worktrees as git checks them out.
   */
  prepareWorktrees: z.boolean().default(true),
  /**
   * Build a card worktree (the root build script of the detected stack, run-step sandbox) before a tester's shift of a
   * repository with an E2E suite, when its build inputs changed. False: the Test shift starts without building.
   */
  e2eBuild: z.boolean().default(true),
  /** The time limit of that build, in minutes. */
  e2eBuildTimeoutMin: z.number().int().min(1).max(60).default(15),
  /**
   * The worktree preparation installs offline, from the shared package store, with no network: it trusts the committed
   * lockfile (`pnpm_config_trust_lockfile`), because pnpm cannot re-verify a lockfile against its supply-chain policies
   * without the registry. False: such an install fails fast with a plain reason (and the checks then report the missing
   * tools). The packages come only from the store, which agents filled through online, verified installs.
   */
  prepTrustLockfile: z.boolean().default(true),
  /**
   * The maintenance permission: the largest tool folder (bytes) the runner copies as a restore point before a DevOps run
   * outside the box. Absent: 2 GiB. Over it no copy is kept and the folder cannot be put back.
   */
  maintenanceRestoreMaxBytes: z.number().int().positive().optional(),
  /**
   * How many unit runs of one handoff may run at once. Absent: half the CPUs (one on 2 CPUs or fewer), shared between the
   * handoffs running their checks at that moment. 1 runs them one after another. Always 1 when the checks have no sandbox
   * and network namespace of their own.
   */
  handoffChecksConcurrency: z.number().int().min(1).max(16).optional(),
  /**
   * A handoff check that times out while the load average (the larger of the 1- and 5-minute figures) is above this x the
   * cores counts as "the machine was overloaded": an environment problem, retried once after the load drops. Default 1.5.
   */
  handoffOverloadFactor: z.number().min(0.5).max(10).optional(),
  /** The longest an overloaded check timeout waits for the load to drop before its one retry (minutes; default 5; 0: at once). */
  handoffOverloadWaitMin: z.number().int().min(0).max(30).optional(),
  /**
   * Per-job limits of the merge-check service (`aom-runner merge-check serve`). Each value is clamped to the service's
   * totals (the unit's `CPUQuota` and `MemoryMax`); an absent value takes the default (the whole total for CPU and memory,
   * 120 minutes, 4096 processes, a 1 GiB /dev/shm, one job at a time).
   */
  mergeCheck: MergeCheckConfigSchema.optional(),
});
export type RunnerConfig = z.infer<typeof RunnerConfigSchema>;

export function loadConfig(path: string): RunnerConfig {
  if (!existsSync(path))
    throw new Error(`No Guildwise app settings at ${path}. Run \`${cliHint('pair')}\` first.`);
  return RunnerConfigSchema.parse(JSON.parse(readFileSync(path, 'utf8')));
}

/** Atomic write with mode 0600 (the file holds the runner token and possibly provider credentials). */
export function saveConfig(path: string, config: RunnerConfig): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  try {
    chmodSync(tmp, 0o600);
  } catch {
    // not supported on every platform
  }
  renameSync(tmp, path);
}

/** `AOM_RUNNER_MOCK=1` or `--mock` enable the mock runtime for this process without editing config.json. */
export function applyOverrides(config: RunnerConfig, opts: { mock?: boolean }): RunnerConfig {
  if (!opts.mock) return config;
  // AOM_RUNNER_MOCK_SANDBOX=unsandboxed|unavailable|enforced: test-only, makes the mock runtime report that state.
  const forced = process.env.AOM_RUNNER_MOCK_SANDBOX;
  const sandbox = MockRuntimeConfigSchema.shape.sandbox.safeParse(forced).data;
  return {
    ...config,
    runtimes: {
      ...config.runtimes,
      mock: {
        ...(config.runtimes.mock ?? {}),
        enabled: true,
        ...(sandbox ? { sandbox, sandboxReason: `test override: AOM_RUNNER_MOCK_SANDBOX=${sandbox}` } : {}),
      },
    },
  };
}
