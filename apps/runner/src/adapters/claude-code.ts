import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import {
  CARD_ATTACHMENTS_DIR,
  type ClaudeAccountInfo,
  DEVOPS_BOX_BACKENDS,
  devopsGuaranteeProblem,
  isPathLimitedEdit,
  MAIN_ACCOUNT,
  pathLimitedEditRefusal,
  type Usage,
} from '@aom/shared';
import { execa } from 'execa';
import type { z } from 'zod';
import { probeBwrap } from '../box/bwrap.ts';
import {
  type BoxLevel,
  boxConfigDir,
  CLAUDE_BOX_RO_DIRS,
  claudeBoxRoOverlays,
  resetBoxConfigDir,
  writeBoxSettings,
} from '../box/config-dir.ts';
import {
  type BoxDockerGate,
  boxGrantLines,
  cardWorktreeRoots,
  devopsGrantExtraDeny,
  devopsGuardConfig,
  guardFileFor,
  isDevopsPrep,
  type OpenedGrants,
  type OpenedToolchainWrite,
  openBoxGrants,
  openOuterToolchainWrite,
  PREP_WRITE_TEXT,
  pathSpellings,
  releasePrepBoxProblem,
  startBoxDockerGate,
  writeDevopsGuardFile,
} from '../box/devops-launch.ts';
import { type DockerProxy, startDockerProxy } from '../box/docker-proxy.ts';
import { impliedHosts, sshThroughProxy } from '../box/egress-allow.ts';
import { type GrantContext, openNamedFolder } from '../box/folder-check.ts';
import { guardCommandWords, writeStartupFreeShell } from '../box/guard-shell.ts';
import {
  type BedrockBoxAuth,
  type BoxPlanInput,
  bedrockModelCredential,
  bedrockRequestKeys,
  bedrockSourceFailure,
  boundDirsOf,
  boxedBackendEnv,
  boxedClaudeEnv,
  boxSandbox,
  boxWorkDirs,
  gatewayModelCredential,
  MODEL_UPSTREAM,
  type ModelCredential,
  type ModelProxyPlan,
  modelProxyPlan,
  vertexModelCredential,
} from '../box/launch.ts';
import {
  launchMacBox,
  launchMacScopedBox,
  macBoxMissing,
  macCeoReadBoxReads,
  macDevopsBoxMissing,
  macGitPointers,
  macHiddenReads,
  probeMacScopedBox,
} from '../box/macos-launch.ts';
import { MAC_SYSTEM_READ } from '../box/macos-profile.ts';
import { type BoxModelAudit, boxAuditOf, ledgerAuditOptions } from '../box/model-audit.ts';
import type { ModelCapture } from '../box/model-filter.ts';
import { ModelLedger } from '../box/model-ledger.ts';
import { sealBoxEnv } from '../box/tool-pins.ts';
import { BROWSER_MCP_SERVER, BROWSER_MCP_TOOL } from '../browser/mcp.ts';
import { leaseSkills, type SkillLease } from '../capabilities/live-skills.ts';
import { type GrantedSkill, skillsDirOf } from '../capabilities/materialize.ts';
import type { ClaudeRuntimeConfigSchema } from '../config.ts';
import { alwaysPathRefusal, type GuardConfig, pathSpellingReason } from '../devops/guard.ts';
import {
  AwsCredentialError,
  type AwsCredentialSource,
  type AwsSourceDeps,
  bedrockCredentialSource,
} from '../direct/aws-credentials.ts';
import { type FetchFn, GoogleTokenError, parseServiceAccount } from '../direct/google-sa.ts';
import type { BackendConfig, ProviderStore } from '../direct/store.ts';
import { holdSandboxRepo } from '../git/config-lock.ts';
import { holdWriters } from '../git/pushable-tips.ts';
import { discoverPluginMcpServers, mcpConfigFor, type PluginMcpServer } from '../mcp/plugins.ts';
import type { RunnerPaths } from '../paths.ts';
import { policyDir as localPolicyDir } from '../policy/store.ts';
import { probeAgentBoxWrites } from '../sandbox/agent-box-probe.ts';
import { harnessMounts, realShellPath, systemRoBinds } from '../sandbox/harness-sandbox.ts';
import { shieldCommand } from '../sandbox/main-clone-shield.ts';
import {
  harnessWriteScope,
  type PathLimitedEnforcement,
  pathLimitedEnforcement,
  scopedLauncherFor,
} from '../sandbox/path-limited.ts';
import {
  foldWriteProbe,
  leakMessage,
  probeKey,
  probeTargets,
  WriteProbeCache,
  type WriteProbeResult,
} from '../sandbox/write-probe.ts';
import { type WriteScope, writeScopeFor } from '../sandbox/write-scope.ts';
import { accountHome, toolchainsRoot } from '../toolchain/user-install.ts';
import { RUNNER_VERSION } from '../version.ts';
import { lookupBin } from './bin-lookup.ts';
import {
  type AgentCwdMode,
  backendModelAccess,
  closeScopedConfigDir,
  directModelAccess,
  openScopedConfigDir,
  type ScopedModelAccess,
  scopedClaudeEnv,
  scopedClaudeSandbox,
} from './claude-scoped-box.ts';
import {
  BRIDGE_PORT,
  harnessTestServices,
  launchInHarnessSandbox,
  probeDevopsBox,
  probeHarnessSandbox,
  SHELL_DOMAINS,
} from './harness-session.ts';

/** Path-limited edit: can the runner's sandbox start here (bubblewrap, then the harness sandbox's own self-test)? */
export function scopedBoxProbe(platform: NodeJS.Platform): { ok: boolean; reason: string } {
  const b = probeBwrap();
  return b.ok ? probeHarnessSandbox(platform) : { ok: false, reason: b.reason };
}

/** What decides whether a Claude Code session runs in the runner's agent box (`agentBoxMode`). */
export interface AgentBoxInput {
  /** A path-limited role's write scope (`pathLimitedScope`, `chatScope`). */
  scope: WriteScope | null;
  /** Absent: the scope alone decides (every other session keeps its launch path). */
  session?: {
    platform: NodeJS.Platform;
    /** The runtime's OS-sandbox state (`sandboxStatus`): `off` and "unsandboxed by choice" keep today's path. */
    sandbox: SandboxStateName;
    /** Any DevOps session (unboxed work, the read-only scan, a DevOps box): it has its own launch path. */
    devops: boolean;
    /** The session may write in its working folder (the role edits and the session is not read-only). */
    edits: boolean;
  };
}

/**
 * Whether a Claude Code session runs in the runner's agent box, and how its working folder is bound there. `null`: the
 * session keeps its own launch path. A path-limited role's write scope boxes it with that scope on every platform. On Linux,
 * with the OS sandbox enforced, every other session that is not DevOps work runs in the box too: the whole working folder
 * writable when the session edits, read-only otherwise.
 */
export function agentBoxMode(i: AgentBoxInput): AgentCwdMode | null {
  if (i.scope) return { kind: 'scope', scope: i.scope };
  const s = i.session;
  if (!s || s.platform !== 'linux' || s.sandbox !== 'enforced' || s.devops) return null;
  return s.edits ? { kind: 'writable' } : { kind: 'readOnly' };
}

/**
 * The box's shell runs only `aom` for a role without the `shell` tool, a read-only mention and a CEO turn (its shell is
 * for `aom` alone in every launch path).
 */
export function agentBoxAomOnly(i: { tools: string[]; chat: boolean; work: boolean; ceo: boolean }): boolean {
  return i.ceo || !i.tools.includes('shell') || (i.chat && !i.work);
}

/**
 * Whether a boxed session's own web fetches may reach any public host (the egress proxy's `publicWeb` mode): only a role with
 * the `web` tool and without the `shell` tool, whose shell runs only `aom`. Every other session keeps the allow-list.
 */
export function agentBoxPublicWeb(i: { tools: string[]; aomOnlyShell: boolean }): boolean {
  return i.aomOnlyShell && i.tools.includes('web') && !i.tools.includes('shell');
}

/** GWP-443: the backend part of a boxed session's environment (model pins only); the backend's credential never enters. */
function boxedBackendSessionEnv(
  env: Record<string, string>,
  bk: { env: Record<string, string> },
): Record<string, string> {
  delete env.ANTHROPIC_AUTH_TOKEN;
  return boxedBackendEnv(bk.env);
}

/**
 * Cloud credential variables that never enter a box (GWP-521, GWP-522 for Google; defence in depth: none is ever put there).
 * `AWS_CONTAINER_*` by prefix.
 */
const BOX_CLOUD_CREDENTIAL_ENV = [
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'AWS_BEARER_TOKEN_BEDROCK',
  'AWS_PROFILE',
  'AWS_DEFAULT_PROFILE',
  'AWS_ROLE_ARN',
  'AWS_ROLE_SESSION_NAME',
  'AWS_SHARED_CREDENTIALS_FILE',
  'AWS_CONFIG_FILE',
  'AWS_WEB_IDENTITY_TOKEN_FILE',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'GOOGLE_OAUTH_ACCESS_TOKEN',
  'CLOUDSDK_AUTH_ACCESS_TOKEN',
  'CLOUDSDK_AUTH_ACCESS_TOKEN_FILE',
  'CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE',
];

/**
 * The environment of a boxed Claude Code (the Linux and the macOS box alike): the command's, the model through the route
 * (`boxedClaudeEnv`), `extra` (the Docker gatekeeper), no Claude credential, a backend session's model pins, the plan's own
 * variables last, and no cloud credential whatever came before.
 */
export function boxedModelEnv(
  cmdEnv: Record<string, string>,
  plan: ModelProxyPlan,
  port: number,
  bk?: { env: Record<string, string> },
  extra: Record<string, string> = {},
): Record<string, string> {
  const env: Record<string, string> = { ...cmdEnv, ...boxedClaudeEnv(plan, port), ...extra };
  delete env.ANTHROPIC_API_KEY;
  delete env.CLAUDE_CODE_OAUTH_TOKEN;
  if (bk) Object.assign(env, boxedBackendSessionEnv(env, bk));
  Object.assign(env, plan.env);
  for (const k of Object.keys(env))
    if (BOX_CLOUD_CREDENTIAL_ENV.includes(k) || k.startsWith('AWS_CONTAINER_')) delete env[k];
  return env;
}

/** GWP-443: the refusal of a DevOps session on a backend model that would not run in the runner-built box. */
export const devopsBackendUnboxed = (what: string): string =>
  devopsGuaranteeProblem(
    ['approval', 'worktrees', 'grants'],
    `${what} on a backend model would run outside the Guildwise app's safety box, which alone carries the backend's model calls; DevOps requests run in the box`,
  );

export { ceoReadBoxFallback } from './ceo-read-box.ts';

import { ceoReadBoxFallback, isCeoReadBoxShift } from './ceo-read-box.ts';

/** The agent a box is judged for (its model picks the credential the proxy carries). */
type BoxAgent = { model: string; orgId?: string; account?: string };

type BackendSession = NonNullable<ReturnType<ClaudeCodeAdapter['backendSession']>>;

/** The card worktrees (`worktrees/<project>/<card>`): the roots a container may bind as a whole. */
export { cardWorktreeRoots } from '../box/devops-launch.ts';

/** The fallback message (S10): this computer has no credential the model proxy can carry for boxed DevOps work. */
export const NEEDS_API_KEY =
  'needs an API key for DevOps on this computer (the safety box never holds your Claude login, and none was found here)';

import { reviewerPolicy } from '../review/reviewer-sandbox.ts';
import {
  agentTmpDir,
  agentTmpRoot,
  CACHE_ENV_KEYS,
  DOTNET_SHM_DIR,
  usablePnpmLockDirs,
  userNugetPackages,
} from '../sandbox/sandbox.ts';
import { SHIFT_ENV_POINTER, sessionEnvDirOf } from '../session/shift-credential.ts';
import { copySessionTranscript } from '../sessions/registry.ts';
import { selfCommand } from '../shims.ts';
import { detectionRoots } from '../toolchain/registry.ts';
import { versionAtLeast } from '../toolchain/version.ts';
import { type AccountCredential, type ClaudeAccount, ClaudeAccountRegistry } from './claude-accounts.ts';
import {
  type ClaudeAuthMonitor,
  type HarvestVerdict,
  harvestAgentCredentials,
  isAuthFailureText,
  type LoginOrigin,
  loginExpiresAt,
  loginOrigin,
  prepareAgentCredentials,
  probeClaudeLogin,
  REFRESH_WINDOW_MS,
  readCredentials,
  withLock,
} from './claude-auth.ts';
import {
  backendOfModel,
  backendProcessEnv,
  backendRoleProblem,
  removeVertexKey,
  stampBackendUsage,
  writeVertexKey,
} from './claude-backend.ts';
import { LoginKeeper, realTimer } from './claude-login-keeper.ts';
import {
  agentBoxPermissions,
  agentEnv,
  buildCeoReadBoxSettings,
  buildCeoSettings,
  buildChatSettings,
  buildDevopsBoxSettings,
  buildDevopsChatSettings,
  buildMentionWorkSettings,
  buildShiftSettings,
  type ClaudePolicyContext,
  type ClaudeSettings,
  consultShiftSettings,
  DEPLOY_ASK_ALLOW,
  DEVOPS_INHERITED_ENV,
  forRunnerBox,
  gitDirsOf,
  isReadOnlyWorktreeRole,
  type LaunchSettings,
  type SandboxMode,
  type SandboxState,
  type SandboxStateName,
  sandboxMissing,
  sandboxState,
  serverToolsFor,
  shadowedWrites,
  splitOwnRepository,
  toolchainReadPaths,
  withBoxWorkDirs,
} from './claude-policy.ts';
import {
  type OwnSessionDir,
  openOwnSessionDir,
  SESSION_SETTINGS_DIR,
  writeAgentWideSettings,
  writeFileAtomic,
  writeOwnSettings,
} from './claude-session-settings.ts';
import { ClaudeStreamParser } from './claude-stream-parser.ts';
import { agentsDocument, NATIVE_SUBAGENT_ENV, readNativeSubagentUsage } from './claude-subagents.ts';
import {
  type ClaudeUsageMonitor,
  detectUsageLimit,
  formatLimitTime,
  probeClaudeUsage,
  type UsageProbeResult,
} from './claude-usage-limit.ts';
import {
  ACCOUNT_REMOVED,
  CROSSED_SIGN_OUT,
  dropSignedOutCopies,
  harvestBlocked,
  mainSignedOut,
  noteMainSignedIn,
  setCopyGeneration,
  signOutGeneration,
} from './login-copies.ts';
import { spawnSession } from './process-session.ts';
import { createSandboxPlaceholders } from './sandbox-placeholders.ts';
import { START_FAILURE, startFailure } from './start-failure.ts';
import type {
  AccountGate,
  ChatStartInput,
  DevopsGuardInput,
  NativeSubagent,
  OwnerTurnInput,
  RuntimeAdapter,
  RuntimeCapabilities,
  RuntimeSession,
  ShiftStartInput,
  ToolchainWrite,
} from './types.ts';

type ClaudeConfig = z.infer<typeof ClaudeRuntimeConfigSchema>;

export interface ClaudeCommand {
  bin: string;
  args: string[];
  env: Record<string, string>;
  /** The prompt, when it is too big for argv (see `MAX_ARGV_PROMPT_BYTES`): sent on stdin instead. */
  stdin?: string;
}

export const BASH_DEFAULT_TIMEOUT_MS = 300_000;
/**
 * A card shift's default shell timeout: `aom question --wait` waits up to 10 minutes for a peer's answer inside one
 * Bash call, so the default must outlast it (11 minutes). The hard cap below stays 15 minutes.
 */
export const CARD_BASH_DEFAULT_TIMEOUT_MS = 660_000;
export const BASH_MAX_TIMEOUT_MS = 900_000;

/**
 * Linux refuses a single argument over 128 KiB (MAX_ARG_STRLEN) and the whole command line over a fraction of the
 * stack limit: spawn fails with E2BIG. A card with a long history (handoffs, review comments, thread) renders a prompt
 * that big, so past this size `claude -p` reads the prompt from stdin instead.
 */
export const MAX_ARGV_PROMPT_BYTES = 64 * 1024;

/**
 * Claude Code's own auto memory is off in every session the runner starts: the runner keeps its own (agent profiles,
 * handoffs, standing orders), the memory section costs about 800 tokens of every session and its writes are refused by
 * the session's policy anyway. The documented switch (code.claude.com/docs/en/memory), set for Claude Code 2.1.332; an
 * older Claude Code ignores a variable it does not know. Only the spawned process gets it: no settings file is written.
 */
export const AUTO_MEMORY_OFF_ENV = { CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' } as const;

/**
 * The complete environment of the agent process (it is spawned without inheriting the runner's own): an allow-list of
 * harmless variables, the session's variables, and the one provider credential this runtime is configured with.
 */
export function sessionEnv(
  input: Pick<ShiftStartInput, 'env' | 'sandbox'> & {
    agent?: Pick<ShiftStartInput['agent'], 'isDevops'>;
    devopsGuard?: Pick<NonNullable<ShiftStartInput['devopsGuard']>, 'readOnlyScan'>;
    /** quiet-approvals [B2]: inside the box: a private HOME, no ssh agent or Docker, and the scrub forced on. */
    devopsBox?: boolean;
    kind?: ShiftStartInput['kind'];
    promptCacheTtl?: ShiftStartInput['promptCacheTtl'];
    /** The agent loads its granted skills natively: Claude Code's own bundled skills are switched off. */
    nativeSkills?: boolean;
  },
  cfg: ClaudeConfig,
  parent: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  // A scan is a DevOps shift but works inside the OS sandbox with the agent's private HOME: no ssh agent, Docker
  // socket or user runtime dir is handed to it (SSH_AUTH_SOCK would let the shell sign in to a server).
  const devops =
    input.agent?.isDevops === true && input.devopsGuard?.readOnlyScan !== true && input.devopsBox !== true;
  const provider: Record<string, string> = {};
  if (cfg.authMode === 'oauth' && cfg.oauthToken) provider.CLAUDE_CODE_OAUTH_TOKEN = cfg.oauthToken;
  else if (cfg.authMode === 'api_key' && cfg.apiKey) provider.ANTHROPIC_API_KEY = cfg.apiKey;
  const extra: Record<string, string> = {
    CLAUDE_CONFIG_DIR: input.sandbox.configDir,
    HOME: input.sandbox.home,
    USERPROFILE: input.sandbox.home,
    // Claude Code's own temp root and the TMPDIR of its sandboxed shell (default /tmp/claude): private and writable.
    CLAUDE_CODE_TMPDIR: input.sandbox.tmp,
    // Per-command limits Claude Code honours: a default of 5 min and a hard cap of 15 min, so an agent cannot pass
    // timeout=3600000 (or a background task) to park a hanging test run for an hour.
    BASH_DEFAULT_TIMEOUT_MS: String(
      input.kind === 'card' ? CARD_BASH_DEFAULT_TIMEOUT_MS : BASH_DEFAULT_TIMEOUT_MS,
    ),
    BASH_MAX_TIMEOUT_MS: String(BASH_MAX_TIMEOUT_MS),
    // Short shifts (a question, the CEO, DevOps, QA steps) make a few calls and end: the 1-hour cache write of a
    // subscription costs twice the input price and is never read again. Verified against claude 2.1.302 (the variable
    // is in its binary next to ENABLE_PROMPT_CACHING_1H / FORCE_PROMPT_CACHING_5M).
    ...(input.promptCacheTtl ? { CLAUDE_CODE_PROMPT_CACHE_TTL: input.promptCacheTtl } : {}),
    ...(input.nativeSkills ? { CLAUDE_CODE_DISABLE_BUNDLED_SKILLS: '1' } : {}),
    ...AUTO_MEMORY_OFF_ENV,
  };
  // Opt-in: Claude Code strips credentials from what Bash and MCP children see and isolates their PID namespace.
  // The DevOps engineer is unsandboxed and works as the user: their HOME (docker, ssh, kube configs) and the agent
  // variables docker/ssh/kubectl rely on; the Claude config dir stays the agent's own. Env scrubbing (which isolates
  // the PID namespace and strips credentials from Bash) would break that, so it is skipped.
  if (devops) {
    const home = homedir();
    extra.HOME = home;
    extra.USERPROFILE = home;
    for (const k of DEVOPS_INHERITED_ENV) {
      const v = parent[k];
      if (v !== undefined) extra[k] = v;
    }
  } else if (cfg.scrubSubprocessEnv || input.devopsBox === true) extra.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB = '1';
  // input.env carries the agent's private HOME (sandboxEnv); the DevOps HOME above must win over it. DevOps also keeps
  // the user's own package caches: the shared sandbox caches and .NET settings are for sandboxed agents.
  const sessionVars = { ...input.env };
  if (devops) for (const k of CACHE_ENV_KEYS) delete sessionVars[k];
  return agentEnv(
    devops
      ? { ...sessionVars, HOME: extra.HOME as string, USERPROFILE: extra.USERPROFILE as string }
      : sessionVars,
    provider,
    parent,
    extra,
  );
}

/**
 * The start of every `aom` hook command (skill and subagent guards). With the scrub on (the 1.10.0 default) Claude Code
 * strips AOM_SHIFT_TOKEN from what its hooks inherit, so a hook reads the session's 0600 env file instead: its path is
 * written into the command (`AOM_SHIFT_ENV_FILE=...`), whatever the hook inherits. And the hook runs in the agent's config
 * dir, not the worktree: the scrub leaves an empty `package.json` mount point there, and a Node started with a preload
 * (`tsx` when the runner runs from source) refuses an empty package.json in its working directory.
 */
export function hookPrefix(configDir: string, env: Record<string, string | undefined>): string {
  const quote = (w: string) => `'${w.replace(/'/g, `'\\''`)}'`;
  const file = env[SHIFT_ENV_POINTER];
  return `cd ${quote(configDir)} && ${file ? `${SHIFT_ENV_POINTER}=${quote(file)} ` : ''}`;
}

/**
 * The typed browser tool's `mcp.json` entry (docs/RUNNER.md "Typed tool"): the runner's own `aom browser-mcp`, started by
 * Claude Code like the guard hooks (`hookPrefix`: the config dir and the session env file's path). Never the shift token:
 * only the env file's path is written, and the file is the session's 0600 one.
 */
export function browserMcpServerEntry(
  configDir: string,
  env: Record<string, string | undefined>,
): Record<string, { command: string; args: string[] }> {
  const quote = (w: string) => `'${w.replace(/'/g, `'\\''`)}'`;
  const aom = [...selfCommand('aom'), 'browser-mcp'].map(quote).join(' ');
  return {
    [BROWSER_MCP_SERVER]: { command: '/bin/sh', args: ['-c', `${hookPrefix(configDir, env)}exec ${aom}`] },
  };
}

/**
 * With the scrub on, an agent's Bash cannot write package.json, the lockfiles or node_modules/.bin (Claude Code 2.1.330), so
 * a package install fails with "Read-only file system". This PreToolUse hook (plain shell, no node start per call) refuses
 * an install command up front and says how to ask DevOps instead (owner 2026-11-21).
 */
export const INSTALL_REDIRECT_MESSAGE =
  'Package installs do not run in your shell (it cannot write package.json, the lockfiles or node_modules/.bin). Ask DevOps to run it in your worktree: `aom devops install <npm|pnpm|yarn|bun>` for the locked dependencies, `aom devops install <tool> add <pkg>[@range]... [--dev]` or `aom devops install <tool> remove <pkg>...`. It answers when done; then carry on.';
export const INSTALL_COMMAND_RE =
  '(^|[;&|(]|&&|\\|\\||"command": *")[[:space:]]*(npm|pnpm|yarn|bun)[[:space:]]+(install|i|ci|add|remove|rm|uninstall|un)([[:space:]]|"|$)';

export function addInstallRedirect(settings: ClaudeSettings): void {
  const quote = (w: string) => `'${w.replace(/'/g, `'\\''`)}'`;
  const command = `grep -qE ${quote(INSTALL_COMMAND_RE)} && { printf '%s\\n' ${quote(INSTALL_REDIRECT_MESSAGE)} >&2; exit 2; }; exit 0`;
  settings.hooks = {
    ...(settings.hooks ?? {}),
    PreToolUse: [
      ...(settings.hooks?.PreToolUse ?? []),
      { matcher: 'Bash', hooks: [{ type: 'command' as const, command, timeout: 5 }] },
    ],
  };
}

/**
 * p3 card 8 (d): a write spelled with `~`, `$HOME` or `${HOME}` in a runner-built box lands in the private box home and is
 * lost. This PreToolUse hook (plain shell, like `addInstallRedirect`) refuses it up front (exit 2) with the runner's "write
 * the full path" message (`pathSpellingReason`):
 * - Write/Edit/NotebookEdit with such a path, in both boxes;
 * - inner box only: Bash where `>`, `>>`, `tee`, `mkdir` or `touch` (whole words) is followed by such a word.
 * Reads (`cat ~/a`) and a copy FROM `~` (`cp ~/a /x`) pass. The input is only grepped and printed with `printf '%s'`,
 * never evaluated. A hint, not a boundary: the box and the guard decide.
 */
export const TILDE_FILE_TOOL_RE =
  '"(file_path|notebook_path)"[[:space:]]*:[[:space:]]*"(~|\\$HOME|\\$\\{HOME\\})(/[^"]*)?"';
export const TILDE_BASH_WRITE_RE =
  '(>|(^|[^[:alnum:]_.-])(tee|mkdir|touch)([[:space:]]+-[^[:space:]]*)*)[[:space:]]*(\\\\?["\'])?(~|\\$HOME|\\$\\{HOME\\})(/[^"[:space:];|&)<>\\\\\']*)?([[:space:]"\';|&)<>\\\\]|$)';
const TILDE_WORD_RE = '(~|\\$HOME|\\$\\{HOME\\})(/[^"[:space:];|&)<>\\\\\']*)?';

export function addTildeWriteHint(
  settings: ClaudeSettings,
  o: { level: 'inner' | 'outer'; boxHome: string; realHome: string },
): void {
  const quote = (w: string) => `'${w.replace(/'/g, `'\\''`)}'`;
  const W = '\u0001';
  const A = '\u0002';
  const tail =
    o.level === 'inner'
      ? ' To write in a folder outside the box, ask `aom devops-outside --write <full path>`; a plain write error raises no step.'
      : '';
  const msg = `${pathSpellingReason(W, A, o.boxHome, o.realHome)}${tail}`;
  const [p0 = '', rest = ''] = msg.split(W);
  const [p1 = '', p2 = ''] = rest.split(A);
  const home = o.realHome.replace(/\/+$/, '');
  const command = (re: string) =>
    [
      'in=$(cat)',
      `w=$(printf '%s' "$in" | grep -oE ${quote(re)} | head -n 1 | grep -oE ${quote(TILDE_WORD_RE)} | head -n 1)`,
      '[ -n "$w" ] || exit 0',
      `case "$w" in '\${HOME}'*) r=\${w#'\${HOME}'};; '$HOME'*) r=\${w#'$HOME'};; *) r=\${w#'~'};; esac`,
      `printf '%s' ${quote(p0)} "$w" ${quote(p1)} ${quote(home)}"$r" ${quote(p2)} >&2`,
      `printf '\\n' >&2`,
      'exit 2',
    ].join('; ');
  settings.hooks = {
    ...(settings.hooks ?? {}),
    PreToolUse: [
      ...(settings.hooks?.PreToolUse ?? []),
      {
        matcher: 'Write|Edit|NotebookEdit',
        hooks: [{ type: 'command' as const, command: command(TILDE_FILE_TOOL_RE), timeout: 5 }],
      },
      ...(o.level === 'inner'
        ? [
            {
              matcher: 'Bash',
              hooks: [{ type: 'command' as const, command: command(TILDE_BASH_WRITE_RE), timeout: 5 }],
            },
          ]
        : []),
    ],
  };
}

/** Whether this call loads the agent's granted skills natively (and so cannot use `--disable-slash-commands`). */
export const nativeSkills = (input: {
  grantedSkills?: unknown[] | undefined;
  agent?: { isDevops?: boolean };
}): boolean => !!input.grantedSkills?.length && input.agent?.isDevops !== true;

/**
 * gate-fixes-1 F1: writes a runner-built box's launch-only settings (`--settings`) into its own folder beside the config dir
 * (bound read-only in the box, like the guard's). Returns the file, or undefined when there are none.
 */
export function writeLaunchSettings(dir: string, launch: LaunchSettings | undefined): string | undefined {
  if (!launch) return undefined;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, 'settings.json');
  writeFileAtomic(file, `${JSON.stringify(launch, null, 2)}\n`);
  return file;
}

/** A session's own files the command points at (all in its per-session folder; absent: the box and pure-test defaults). */
export interface ClaudeCommandFiles {
  /** gate-fixes-1 F1 / GWP-49: the session's own settings (`--settings`). */
  launchSettings?: string;
  /** The session's native subagents (`--agents`). */
  agentsFile?: string;
  /** The session's own MCP servers (`--mcp-config`); default `<configDir>/mcp.json`. */
  mcpFile?: string;
  /** The session's own instructions (`--append-system-prompt-file`). */
  instructionsFile?: string;
  /** The CLI version `capabilities()` detected; decides `--system-prompt-snapshot`. */
  cliVersion?: string;
}

/** The session's own instructions file of a per-session folder. */
export const INSTRUCTIONS_FILE = 'instructions.md';

/**
 * First Claude Code version that accepts `--system-prompt-snapshot`. Claude Code's CHANGELOG.md lists it under 2.1.267
 * ("Added `--system-prompt-snapshot off` to render the system prompt fresh on every request ...",
 * https://raw.githubusercontent.com/anthropics/claude-code/v2.1.267/CHANGELOG.md). The CLI reference
 * (https://code.claude.com/docs/en/cli-reference) says "Requires Claude Code v2.1.257 or later". We take the later of the
 * two: an older CLI exits with "unknown option" (seen on 2.1.221), while a version below this one only loses the flag.
 */
export const SYSTEM_PROMPT_SNAPSHOT_MIN_VERSION = '2.1.267';

/** Oldest Claude Code the runner drives at all. */
export const CLAUDE_MIN_VERSION = '2.1';
/** Oldest Claude Code with the permission/sandbox settings the runner writes (blockReadsOutsideWorkingDirectories). */
export const CLAUDE_SANDBOX_MIN_VERSION = '2.1.257';

/** Does this Claude Code version meet the runner's minimum for this sandbox mode? */
export function claudeVersionSupported(version: string, sandbox: SandboxMode): boolean {
  if (!versionAtLeast(version, CLAUDE_MIN_VERSION)) return false;
  return sandbox === 'off' || versionAtLeast(version, CLAUDE_SANDBOX_MIN_VERSION);
}

const warnStderr = (m: string): void => {
  process.stderr.write(`WARN claude: ${m}\n`);
};

/**
 * GWP-77: the instructions travel per process as an appended system prompt (Claude Code re-reads the shared user CLAUDE.md
 * after compaction, so a file in the shared config dir would reach a running session). Snapshots off: a resumed chat turn sends
 * this launch's text, not the first launch's recorded prompt. The snapshot flag goes only to a CLI known to accept it: below
 * SYSTEM_PROMPT_SNAPSHOT_MIN_VERSION, or with no detected version, the file flag goes alone (same system prompt text).
 */
export function instructionArgs(
  file: string | undefined,
  cliVersion: string | undefined,
  warn: (m: string) => void = warnStderr,
): string[] {
  if (!file) return [];
  const args = ['--append-system-prompt-file', file];
  if (cliVersion === undefined)
    warn(
      `Claude Code version unknown: starting without --system-prompt-snapshot off (needs ${SYSTEM_PROMPT_SNAPSHOT_MIN_VERSION} or newer)`,
    );
  else if (versionAtLeast(cliVersion, SYSTEM_PROMPT_SNAPSHOT_MIN_VERSION))
    args.push('--system-prompt-snapshot', 'off');
  return args;
}

/**
 * A backend session's `--model` (GWP-560): the backend's own model id (`bedrock:<id>` and `vertex:<id>` give `<id>`), never
 * the prefixed name, which Bedrock and Vertex AI do not know. Unchanged without a backend session.
 */
export function withBackendModel<T extends { agent: { model: string } }>(
  input: T,
  bk?: { model: string },
): T {
  return bk ? { ...input, agent: { ...input.agent, model: bk.model } } : input;
}

/** The exact argv/env of docs/ARCHITECTURE.md section 12.2. Pure; unit tested. */
export function buildClaudeCommand(
  input: ShiftStartInput,
  cfg: ClaudeConfig,
  /** gate-fixes-1 F1: a runner-built box's host-only settings file (`--settings`, read-only in the box). */
  opts: ClaudeCommandFiles = {},
): ClaudeCommand {
  const viaStdin = Buffer.byteLength(input.prompt) > MAX_ARGV_PROMPT_BYTES;
  const args = [
    '-p',
    ...(viaStdin ? [] : [input.prompt]),
    '--output-format',
    'stream-json',
    '--verbose',
    '--model',
    input.agent.model,
  ];
  if (input.agent.effort) args.push('--effort', input.agent.effort);
  args.push(
    '--permission-mode',
    'dontAsk',
    // Only the agent's own settings file (in its CLAUDE_CONFIG_DIR): a cloned repository's .claude/settings*.json
    // must not loosen the permission rules or the sandbox.
    '--setting-sources',
    'user',
    ...(opts.launchSettings ? ['--settings', opts.launchSettings] : []),
    ...instructionArgs(opts.instructionsFile, opts.cliVersion),
    '--strict-mcp-config',
    '--mcp-config',
    opts.mcpFile ?? join(input.sandbox.configDir, 'mcp.json'),
  );
  // No skills: the account's synced skills (anthropic-skills:*) and the bundled ones add ~10K tokens of descriptions
  // to every first call and no agent uses them (verified with claude 2.1.302: the init message lists 0 skills). An agent
  // with granted skills gets them natively instead (`nativeSkills`): the flag is dropped, the granted ones are written into
  // its private config dir, and a PreToolUse hook (`aom skill-guard`) refuses every other skill.
  if (!nativeSkills(input)) args.push('--disable-slash-commands');
  // A scan's clones are NOT `--add-dir`s: Claude Code opens every added directory whole to the sandbox, which would
  // undo the per-file masks (`.git/config`, `.env`) of the scan sandbox. The Read tool reads them anyway (no
  // working-directory block in the DevOps settings; the secret rules deny the settings files).
  if (input.devopsGuard?.readOnlyScan !== true)
    for (const d of [...input.addDirs, ...(input.readDirs ?? [])]) args.push('--add-dir', d);
  if (input.subagents?.length)
    args.push('--agents', opts.agentsFile ?? join(input.sandbox.configDir, AGENTS_FILE));
  if (input.resumeSessionId) args.push('--resume', input.resumeSessionId);
  return {
    bin: cfg.bin,
    args,
    env: sessionEnv(
      {
        env: input.env,
        sandbox: input.sandbox,
        agent: { isDevops: input.agent.isDevops },
        ...(input.devopsGuard?.readOnlyScan ? { devopsGuard: { readOnlyScan: true } } : {}),
        ...(input.devopsBox ? { devopsBox: true } : {}),
        ...(nativeSkills(input) ? { nativeSkills: true } : {}),
        ...(input.kind ? { kind: input.kind } : {}),
        ...(input.promptCacheTtl ? { promptCacheTtl: input.promptCacheTtl } : {}),
      },
      cfg,
    ),
    ...(viaStdin ? { stdin: input.prompt } : {}),
  };
}

/**
 * The read-only copy of a card's attachments (`<agent tmp>/card-attachments`, filled by the runner), when it exists: the
 * built-in file tools may read it although it lies outside the worktree.
 */
export function cardAttachmentDirs(sandbox: { tmp: string }): string[] {
  const dir = join(sandbox.tmp, CARD_ATTACHMENTS_DIR);
  return existsSync(dir) ? [dir] : [];
}

/** `claude -p <message> --resume <id> --output-format stream-json --verbose --include-partial-messages` (section 14). */
export function buildClaudeChatCommand(
  input: ChatStartInput,
  cfg: ClaudeConfig,
  opts: ClaudeCommandFiles = {},
): ClaudeCommand {
  const viaStdin = Buffer.byteLength(input.message) > MAX_ARGV_PROMPT_BYTES;
  const args = [
    '-p',
    ...(viaStdin ? [] : [input.message]),
    '--output-format',
    'stream-json',
    '--verbose',
    '--include-partial-messages',
    '--model',
    input.agent.model,
  ];
  if (input.agent.effort) args.push('--effort', input.agent.effort);
  args.push(
    '--permission-mode',
    'dontAsk',
    '--setting-sources',
    'user',
    ...(opts.launchSettings ? ['--settings', opts.launchSettings] : []),
    ...instructionArgs(opts.instructionsFile, opts.cliVersion),
    '--strict-mcp-config',
    '--mcp-config',
    opts.mcpFile ?? join(input.sandbox.configDir, 'mcp.json'),
  );
  if (!nativeSkills(input)) args.push('--disable-slash-commands');
  for (const d of input.readDirs ?? []) args.push('--add-dir', d);
  if (input.subagents?.length)
    args.push('--agents', opts.agentsFile ?? join(input.sandbox.configDir, AGENTS_FILE));
  if (input.resumeSessionId) args.push('--resume', input.resumeSessionId);
  // G-Q1: the DevOps agent's chat works as the user like its shifts (real HOME, no sandbox); other chats stay sandboxed
  return {
    bin: cfg.bin,
    args,
    env: sessionEnv(
      {
        env: input.env,
        sandbox: input.sandbox,
        agent: { isDevops: input.agent.isDevops },
        ...(input.devopsBox ? { devopsBox: true } : {}),
        ...(nativeSkills(input) ? { nativeSkills: true } : {}),
      },
      cfg,
    ),
    ...(viaStdin ? { stdin: input.message } : {}),
  };
}

/** The native subagents' definitions, in the agent's private config dir (`--agents <file>`). */
export const AGENTS_FILE = 'agents.json';

export const OWNER_BRIEF_FILE = 'ceo-brief.md';
export const OWNER_MCP_FILE = 'aom-permission.json';
export const OWNER_FLOOR_FILE = 'floor.json';
export const PERMISSION_TOOL = 'mcp__aom_permission__ask';

/**
 * The CEO's full-power turn (docs/design/ceo-front-door.md section 3.3, permissions per section 14.1): the Owner's own Claude
 * Code. His real `~/.claude` loads (user, project and local settings, skills, plugins and his MCP servers), HOME is the real
 * one, there is no sandbox, no `--strict-mcp-config`, no `--disable-slash-commands` and no `CLAUDE_CONFIG_DIR` override.
 * The Owner's own chat runs in `auto` (the classifier plus the desk relay) unless he opted in with `full-power on --bypass`
 * (`ceo.ownerPermissions = 'bypass'`: `bypassPermissions`, nothing judged or prompted, like his terminal); a standing-order turn always runs `auto`, and a permission it lacks
 * goes to the permission relay (a desk question). The deny floor (`floor.json`) still wins in both modes: deny rules are
 * evaluated before the mode. `Bash(aom:*)` is always allowed. Pure; unit tested.
 */
export function buildClaudeOwnerTurnCommand(
  input: OwnerTurnInput,
  cfg: ClaudeConfig,
  parent: NodeJS.ProcessEnv = process.env,
): ClaudeCommand {
  const viaStdin = Buffer.byteLength(input.message) > MAX_ARGV_PROMPT_BYTES;
  const args = [
    '-p',
    ...(viaStdin ? [] : [input.message]),
    '--output-format',
    'stream-json',
    '--verbose',
    '--include-partial-messages',
    '--model',
    input.agent.model,
  ];
  if (input.agent.effort) args.push('--effort', input.agent.effort);
  args.push(
    '--setting-sources',
    'user,project,local',
    '--append-system-prompt-file',
    join(input.turnDir, OWNER_BRIEF_FILE),
    '--permission-mode',
    ownerPermissionFlag(input),
    '--permission-prompt-tool',
    PERMISSION_TOOL,
    '--mcp-config',
    join(input.turnDir, OWNER_MCP_FILE),
    '--settings',
    join(input.turnDir, OWNER_FLOOR_FILE),
    '--allowedTools',
    'Bash(aom:*)',
    ...DEPLOY_ASK_ALLOW,
  );
  for (const d of input.addDirs ?? []) args.push('--add-dir', d);
  if (input.resumeSessionId) args.push('--resume', input.resumeSessionId);
  const provider: Record<string, string> = {};
  if (cfg.authMode === 'oauth' && cfg.oauthToken) provider.CLAUDE_CODE_OAUTH_TOKEN = cfg.oauthToken;
  else if (cfg.authMode === 'api_key' && cfg.apiKey) provider.ANTHROPIC_API_KEY = cfg.apiKey;
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(parent)) if (v !== undefined) env[k] = v;
  const home = homedir();
  Object.assign(env, { HOME: home, USERPROFILE: home }, input.env, provider);
  // Without the classifier or the relay in front of the shell, the runner's provider credential must not be readable by it
  // (`env`, `printenv`): Claude Code strips Anthropic and cloud-provider credentials from the subprocesses it starts.
  // The scrub also removes credential-named variables such as AOM_SHIFT_TOKEN from the Bash children, so `aom` refills
  // them from the file named by AOM_SHIFT_ENV_FILE (see session/shift-credential.ts).
  if (ownerBypasses(input)) env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB = '1';
  return { bin: cfg.bin, args, env, ...(viaStdin ? { stdin: input.message } : {}) };
}

/**
 * quiet-approvals S12: the environment of a boxed full-power turn: the session's own variables and the private config dir and
 * HOME; nothing inherited from the runner (its HOME, its credentials, its DOCKER_HOST, ...).
 */
export function ownerBoxEnv(
  turnEnv: Record<string, string>,
  dirs: { configDir: string; home: string },
): Record<string, string> {
  const keep: Record<string, string> = {};
  for (const k of ['PATH', 'LANG', 'LC_ALL', 'TERM', 'TZ']) if (turnEnv[k]) keep[k] = turnEnv[k] as string;
  for (const [k, v] of Object.entries(turnEnv)) if (k.startsWith('AOM_')) keep[k] = v;
  if (turnEnv.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB) keep.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB = '1';
  return { ...keep, HOME: dirs.home, USERPROFILE: dirs.home, CLAUDE_CONFIG_DIR: dirs.configDir };
}

/** Only the Owner's own chat can run without prompts; a standing-order turn (nobody watching) keeps the classifier and the relay. */
export const ownerBypasses = (input: Pick<OwnerTurnInput, 'mode' | 'permissionMode'>): boolean =>
  input.mode === 'owner' && input.permissionMode === 'bypass';

const ownerPermissionFlag = (input: Pick<OwnerTurnInput, 'mode' | 'permissionMode'>): string =>
  ownerBypasses(input) ? 'bypassPermissions' : 'auto';

/**
 * Tests and CI must never start a real Claude session (it spends tokens and can touch the machine). In mock mode
 * (`AOM_RUNNER_MOCK=1`) or under a test runner this is true unless the opt-in smoke test (`AOM_CLAUDE_SMOKE=1`) runs.
 */
export function realClaudeBlocked(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.AOM_CLAUDE_SMOKE === '1') return false;
  return env.AOM_RUNNER_MOCK === '1' || env.NODE_ENV === 'test' || env.VITEST !== undefined;
}

export class RealClaudeBlockedError extends Error {
  constructor() {
    super(
      'refusing to start a real Claude Code session: AOM_RUNNER_MOCK=1 or a test environment is active (agents must use the mock runtime)',
    );
    this.name = 'RealClaudeBlockedError';
  }
}

/**
 * The runtime configuration for one account: `base` with the account's own credential laid over it. A config-dir account
 * has none (`authMode: 'default'`), so no token variable reaches its sessions; the main account's token never leaks into it.
 */
export function accountClaudeConfig(base: ClaudeConfig, credential: AccountCredential): ClaudeConfig {
  const { oauthToken: _o, apiKey: _k, ...rest } = base;
  return {
    ...rest,
    authMode: credential.authMode,
    ...(credential.oauthToken ? { oauthToken: credential.oauthToken } : {}),
    ...(credential.apiKey ? { apiKey: credential.apiKey } : {}),
  };
}

/** `RuntimeInfoSchema.accounts` allows 20. */
const MAX_REPORTED_ACCOUNTS = 20;

export { GUARD_DIR, guardFileFor } from '../box/devops-launch.ts';

export class ClaudeCodeAdapter implements RuntimeAdapter {
  readonly id = 'claude-code';
  /** Serves the typed browser tool when the supervisor asks (`ShiftStartInput.browserMcp`). */
  readonly browserMcp = true as const;

  constructor(
    private readonly cfg: ClaudeConfig,
    private readonly paths?: RunnerPaths,
    /** Test hook: simulate the platform and PATH the sandbox check sees (unset in the app: `process.platform`). */
    private readonly host: {
      platform?: NodeJS.Platform;
      pathVar?: string;
      /** Test hook: the plugin MCP servers of this machine (default: read from the Claude Code home). */
      mcpServers?: () => PluginMcpServer[];
      /** Test hook: the user's real home (where `.claude/.credentials.json` lives; default: this user's). */
      home?: string;
      /** The Claude login state of this runner (expiry detection, pause and resume); see claude-auth.ts. */
      auth?: ClaudeAuthMonitor;
      /** Test hook: the login probe (default: `claude auth status`, then one minimal `claude -p`). */
      probe?: () => Promise<'ok' | 'expired' | 'unknown'>;
      /** The subscription's usage-limit state of this runner (pause until the limit resets); see claude-usage-limit.ts. */
      usage?: ClaudeUsageMonitor;
      /** Test hook: the usage probe (default: one minimal `claude -p` on the cheapest model). */
      usageProbe?: () => Promise<UsageProbeResult>;
      /** Test hook: the clock and the zone used to read and show reset times. */
      now?: () => Date;
      zone?: string;
      /**
       * Test hook: `false` keeps every session that is not path-limited on its own launch path (the tests of that path, which
       * macOS and an unsandboxed start still use). Default: `agentBoxMode` decides.
       */
      agentBox?: false;
      /** Test hook: the write check of the agent box (default: `probeAgentBoxWrites`, a real shell in the box). */
      writeProbe?: typeof probeAgentBoxWrites;
      /** Test hook: the login keeper's timer (default: an unref'd `setTimeout`). */
      setTimer?: (ms: number, fn: () => void) => () => void;
      /** The credential in force (secrets/claude.json over config.json); read at every session start. */
      credentials?: () => Pick<ClaudeConfig, 'authMode' | 'oauthToken' | 'apiKey'> | undefined;
      /** The Claude accounts of this workstation (main + additional); without it only `main` exists. */
      accounts?: ClaudeAccountRegistry;
      /** The provider credentials of this workstation: the Bedrock, Vertex and gateway backends read theirs here. */
      providers?: ProviderStore;
      /** Test hook (runner-bare-bin [A11]): the model upstream of the boxes' route (a fake API on 127.0.0.1). */
      modelUpstream?: string;
      /**
       * Test hook: the boxes' egress proxy may reach loopback (the fake API), and `onDeny` sees each refusal as it happens.
       * Never passed by registry.ts.
       */
      proxyTest?: {
        allowPrivate: true;
        resolve?: (host: string) => Promise<string>;
        onDeny?: (host: string) => void;
      };
      /** Test hook (B6): what each boxed model request used, refused or stripped; it never changes the verdict. */
      modelCapture?: ModelCapture;
      /** Test hook (gate-fixes-3 B-1): runs right after the outer box's writer entry is added, before the pins are read. */
      afterToolchainWriter?: () => void;
      /** Test hook: the sandbox probe of a path-limited session (default: bubblewrap and the harness sandbox). */
      scopedProbe?: () => { ok: boolean; reason: string };
      /** Test hook: the checked Claude Code binary of a path-limited session (default: `boxedBin`). Never passed by registry.ts. */
      scopedBin?: () => { path: string; real: string };
      /** Test hook: the harness launch of a path-limited session (default: `launchInHarnessSandbox`). */
      launch?: typeof launchInHarnessSandbox;
      /** Test hook: the Seatbelt probe of a path-limited session on macOS (default: `probeMacScopedBox`). */
      seatbeltProbe?: () => { ok: boolean; reason: string };
      /** Test hook: the Seatbelt launch of a path-limited session on macOS (default: `launchMacScopedBox`). */
      macLaunch?: typeof launchMacScopedBox;
      /** Test hook: why the macOS Seatbelt box cannot start here (default: `macBoxMissing()`, then a real start of the DevOps box, `probeMacDevopsBox`). Never passed by registry.ts. */
      macBoxMissing?: () => string | null;
      /**
       * Test hook (GWP-522): the fetch a boxed Vertex route mints its access token with, and a token endpoint other than Google's
       * (a fake on 127.0.0.1). Never passed by registry.ts.
       */
      googleToken?: { fetch: FetchFn; allowTokenUri?: boolean; now?: () => number };
      /** Test hook (GWP-560): the header a boxed Bedrock route takes its bearer in (default `BEDROCK_BOX_AUTH`). Never passed by registry.ts. */
      bedrockAuth?: BedrockBoxAuth;
      /**
       * Test hook (GWP-561): how a Bedrock profile or role source gets its keys (a fake AWS CLI, a fake STS on 127.0.0.1, a
       * clock). Never passed by registry.ts.
       */
      awsCredentials?: Omit<AwsSourceDeps, 'sessionRef'>;
    } = {},
  ) {
    this.registry =
      host.accounts ??
      new ClaudeAccountRegistry({
        home: host.home ?? homedir(),
        ...(paths ? { root: paths.root } : {}),
        accounts: () => [],
        mainCredential: () => this.live,
        ...(host.auth ? { mainAuth: host.auth } : {}),
        ...(host.usage ? { mainUsage: host.usage } : {}),
        ...(host.now ? { now: host.now } : {}),
        ...(host.zone ? { zone: host.zone } : {}),
      });
  }

  /** The accounts (main first). Built here when the runner did not hand one in (unit tests, the CLI). */
  readonly registry: ClaudeAccountRegistry;
  /** By agent config dir: where the login copied in at prepare came from (for the account check of its harvest). */
  private readonly loginOrigins = new Map<string, LoginOrigin>();
  /** Renews a shared login while a boxed session that uses it runs (the boxed CLI cannot renew it itself). */
  readonly loginKeeper = new LoginKeeper({
    now: () => this.nowDate().getTime(),
    expiresAt: (key) => {
      const src = this.registry.get(key)?.canonicalFile();
      return src && existsSync(src) ? loginExpiresAt(readCredentials(src)) : 0;
    },
    renew: (key) => this.renewUnderLock(key),
    setTimer: (ms, fn) => (this.host.setTimer ?? realTimer)(ms, fn),
    windowMs: REFRESH_WINDOW_MS,
  });

  /** Holds the account's shared login fresh for a boxed session; the returned function releases it. */
  private holdLogin(cred: ModelCredential | null, accountKey?: string): () => void {
    if (cred?.kind !== 'login') return () => undefined;
    return this.loginKeeper.hold(this.account(accountKey).key);
  }

  /** The account a session runs on (`main` when none is named); throws for a key this workstation does not know. */
  private account(key: string | undefined): ClaudeAccount {
    const a = this.registry.get(key ?? MAIN_ACCOUNT);
    if (!a) throw startFailure(START_FAILURE.accountMissing, `account_missing:${key}`);
    return a;
  }

  /**
   * GWP-462: a plain Claude model on the main account of a workstation with no Claude sign-in at all fails here, before
   * `claude` is spawned, with a clear reason, instead of Claude's own "Not logged in · Please run /login".
   */
  assertClaudeSignIn(bk: unknown, account: ClaudeAccount): void {
    // positive evidence only: a configured token or key, one in the environment, an apiKeyHelper or the machine login
    if (bk || !account.main || account.mainHoldsCredential()) return;
    throw startFailure(
      START_FAILURE.signIn,
      'claude_not_signed_in: this computer has no Claude sign-in; sign in, or turn on "Run every agent on this computer on one backend and model" under Computers',
    );
  }

  /** The command inside the main-clone shield when it applies (sandbox/main-clone-shield.ts); DevOps outside a box is never shielded. */
  private shielded<C extends { bin: string; args: string[] }>(
    cmd: C,
    cwd: string,
    devops: boolean,
  ): Promise<C & { wrapped?: true }> {
    if (devops) return Promise.resolve(cmd);
    return shieldCommand(cmd, {
      gitDirs: gitDirsOf(cwd),
      cwd,
      mainCloneShield: this.cfg.mainCloneShield,
      sandboxMode: this.cfg.sandbox,
    });
  }

  /** The runtime configuration an account's sessions run with (see `accountClaudeConfig`). */
  private liveFor(a: ClaudeAccount): ClaudeConfig {
    return a.main ? this.live : accountClaudeConfig(this.cfg, a.credential());
  }

  /**
   * Before a shift: may it run on this account? Says why not otherwise. The runner's supervisor turns the answer into
   * `runtime_unavailable` (account_missing), `usage_limited` or `auth_expired`, each with the account key.
   */
  accountGate(key: string): AccountGate {
    const a = this.registry.get(key);
    if (!a) return { state: 'missing' };
    if (a.auth.state !== 'ok') return { state: 'login', login: a.auth.state === 'none' ? 'none' : 'expired' };
    if (a.usage.state === 'limited') {
      const until = a.usage.limitedUntil;
      return {
        state: 'limited',
        ...(until
          ? { limitedUntil: until, label: formatLimitTime(new Date(until), this.nowDate(), this.host.zone) }
          : {}),
      };
    }
    return { state: 'ok' };
  }

  /**
   * The configuration in force right now: `cfg` with the credential a provider supplies (`secrets/claude.json`, written
   * by the Integrations page or `aom-runner auth`) laid over it. Read at every session start, so a new token needs no
   * restart of the runner.
   */
  private get live(): ClaudeConfig {
    const c = this.host.credentials?.();
    return c ? { ...this.cfg, ...c } : this.cfg;
  }

  private realHome(): string {
    return this.host.home ?? homedir();
  }

  /** The OS this runner's boxes are built for: the test hook when set, else this computer's. */
  private platform(): NodeJS.Platform {
    return this.host.platform ?? process.platform;
  }

  private pluginServers(): PluginMcpServer[] {
    return (this.host.mcpServers ?? (() => discoverPluginMcpServers()))();
  }

  private assertCanRun(): void {
    const sb = this.sandboxStatus();
    if (sb.state === 'unavailable')
      throw startFailure(START_FAILURE.privateSpace, `the Claude Code sandbox is unavailable: ${sb.reason}`);
  }

  /** A "Scan with DevOps" needs the OS sandbox enforced; `off` and "unsandboxed by choice" do not count. */
  private assertScanSandbox(): void {
    const missing = sandboxMissing(this.platform(), this.host.pathVar);
    if (missing)
      throw new Error(
        `A scan runs inside the OS private space and this computer cannot provide it: ${missing}. Install bubblewrap and socat (apt install bubblewrap socat), or run the Guildwise app in WSL2/Linux/macOS; then scan again.`,
      );
  }

  /**
   * quiet-approvals [B2] (fail closed): a DevOps request inside the box needs the OS sandbox this platform provides,
   * whatever the runner's sandbox mode says; otherwise it does not start (the runner holds it as `devops.task`).
   */
  boxMissing(agent?: BoxAgent): string | null {
    // macOS: the boxes are Seatbelt profiles applied by the runner (S5)
    const platform = this.platform();
    if (platform === 'darwin') return this.macDevopsBoxMissing() ?? this.boxModelMissing(agent);
    const missing = sandboxMissing(platform, this.host.pathVar);
    if (missing) return missing;
    const bw = probeBwrap();
    if (!bw.ok) return bw.reason;
    const hs = probeHarnessSandbox(platform);
    if (!hs.ok) return hs.reason;
    // gate-fixes-5 (S5): the DevOps box itself, with its read-only root (also the CEO full-power turn)
    const db = probeDevopsBox(platform);
    if (!db.ok) return db.reason;
    return this.boxModelMissing(agent);
  }

  /**
   * GWP-443: the model the box's proxy can carry for this agent: a backend model needs that backend set up here (a gateway
   * today; the others name the guarantees), any other model this computer's Claude credential.
   */
  private boxModelMissing(agent?: BoxAgent): string | null {
    const b = agent ? backendOfModel(agent.model) : null;
    if (!b) return this.modelCredential() ? null : NEEDS_API_KEY;
    if (!DEVOPS_BOX_BACKENDS.includes(b.backend))
      return `the safety box cannot carry a ${b.backend} credential yet (it never enters the box)`;
    // an ARN (an application inference profile) has a `/` the route's path check refuses
    if (b.backend === 'bedrock' && b.model.includes('/'))
      return 'the safety box carries Bedrock model and inference profile ids, not ARNs, for now';
    const cfg = this.host.providers?.getBackend(b.backend, agent?.orgId, agent?.account);
    if (!cfg)
      return `${b.backend} is not set up on this computer: add its credentials under Settings > AI accounts > Model keys`;
    // GWP-522: checked offline (no token is minted before routing)
    if (b.backend === 'vertex' && !parseServiceAccount(cfg.fields.serviceAccountJson))
      return 'the Vertex AI service account key on this computer cannot be used';
    return null;
  }

  private assertBox(agent?: BoxAgent): void {
    const missing = this.boxMissing(agent);
    if (missing)
      throw startFailure(
        START_FAILURE.privateSpace,
        `the safety box for DevOps cannot start on this computer: ${missing}`,
      );
  }

  /** Effective OS-sandbox state of this runtime (see `sandboxState`). */
  sandboxStatus(): SandboxState {
    return foldWriteProbe(
      sandboxState(this.cfg, this.platform(), this.host.pathVar),
      this.writeProbe,
      this.cfg.sandbox === 'best_effort' && this.cfg.allowUnsandboxed === true,
    );
  }

  /** The last write probe result of this runtime's box (`sandbox/write-probe.ts`): a leak folds into `sandboxStatus`. */
  private writeProbe: WriteProbeResult | undefined;

  recordWriteProbe(r: WriteProbeResult): void {
    if (r.state === 'leaked') process.stderr.write(`WARN private space: ${leakMessage(r)}\n`);
    else if (r.state === 'failed')
      process.stderr.write(`WARN private space: the write check could not run: ${r.reason}\n`);
    this.writeProbe = r;
  }

  /** The version whose write check ran last (a new version is checked again) and when a failed run may be tried again. */
  private writeProbeFor: { version: string; retryAt: number } | undefined;

  /**
   * The write check of the agent box for this Claude Code version (at runner start and at the first report of a new
   * version): a real shell in the box tries to write outside the session's folders. One result per runtime, CLI version and
   * runner version, kept in `<runner root>/state/write-probe.json`; a run that could not finish is tried again after 10
   * minutes. Only where sessions go into the box (Linux, sandbox enforced).
   */
  async checkWrites(version: string): Promise<void> {
    const platform = this.host.platform ?? process.platform;
    const root = this.paths?.root;
    if (platform !== 'linux' || !root || this.host.agentBox === false) return;
    if (sandboxState(this.cfg, platform, this.host.pathVar).state !== 'enforced') return;
    const now = this.nowDate().getTime();
    const last = this.writeProbeFor;
    if (last?.version === version && (this.writeProbe?.state !== 'failed' || now < last.retryAt)) return;
    this.writeProbeFor = { version, retryAt: now + 10 * 60_000 };
    const key = probeKey({
      runtime: this.id,
      cliVersion: version,
      runnerVersion: RUNNER_VERSION,
      mode: 'agent-box',
    });
    const home = this.realHome();
    const tc = toolchainsRoot(home);
    let cliDir: string | undefined;
    try {
      cliDir = dirname(this.boxedBin().real);
    } catch {
      cliDir = undefined;
    }
    const r = await new WriteProbeCache(root).ensure(key, () =>
      (this.host.writeProbe ?? probeAgentBoxWrites)({
        workRoot: join(root, 'state', 'write-probe-work'),
        targets: probeTargets({
          accountHome: home,
          runnerRoot: root,
          toolchainsRoot: tc,
          ...(cliDir ? { cliInstallDir: cliDir } : {}),
        }),
        toolchainReadDirs: [tc],
        runtime: 'Claude Code',
        version,
      }),
    );
    this.recordWriteProbe(r);
  }

  /**
   * The session's own settings (GWP-49): its whole policy goes into a file of its own (`--settings`), in a folder under the
   * config dir that only this session uses. The agent's shared `settings.json` (watched by Claude Code and applied live) then
   * holds only what every session shares, so no other session can change this one's rules. Fails closed: with no file of its
   * own the session does not start.
   */
  private openSessionSettings(configDir: string, sessionId: string): OwnSessionDir {
    try {
      return openOwnSessionDir(configDir, sessionId);
    } catch (err) {
      throw new Error(
        `could not write the session's own Claude settings: ${(err as NodeJS.ErrnoException).code ?? 'error'}`,
      );
    }
  }

  private writeSessionSettings(configDir: string, own: OwnSessionDir, settings: ClaudeSettings): string {
    try {
      writeAgentWideSettings(configDir);
      return writeOwnSettings(own, settings);
    } catch (err) {
      throw new Error(
        `could not write the session's own Claude settings: ${(err as NodeJS.ErrnoException).code ?? 'error'}`,
      );
    }
  }

  /** What this session may touch (see claude-policy.ts); without runner paths (unit tests) the data dir is unknown. */
  private policy(
    input: Pick<ShiftStartInput, 'env' | 'sandbox'> & {
      addDirs?: string[];
      readDirs?: string[];
      scopedVaults?: Array<{ dir: string; keep: string }>;
      toolchainReadDirs?: string[];
      extraAllowedDomains?: string[];
      testServiceDomains?: string[];
      devopsGuard?: { access?: { allowInstall: boolean; allowedPaths: string[] } };
    },
    cwd: string,
    /** A chat never writes: the repository metadata of its worktree is read-only there, not a writable dir. */
    chat = false,
    guardHookCommand?: string,
    readOnlyScan = false,
  ): ClaudePolicyContext {
    const root = this.paths?.root ?? dirname(dirname(input.sandbox.home));
    const script = selfCommand('aom').at(-1);
    const nugetFallbackDir = userNugetPackages(this.realHome());
    const sessionEnvDir = sessionEnvDirOf(input.env.AOM_SHIFT_ENV_FILE, root);
    return {
      runnerRoot: root,
      ...(sessionEnvDir ? { sessionEnvDir } : {}),
      agentDir: dirname(input.sandbox.home),
      cwd,
      addDirs: input.addDirs ?? [],
      gitDirs: chat ? [] : gitDirsOf(cwd),
      readDirs: input.readDirs ?? [],
      ...(input.scopedVaults?.length ? { scopedVaults: input.scopedVaults } : {}),
      aomReadPaths: [this.paths?.bin ?? join(root, 'bin'), ...(script ? [dirname(script)] : [])],
      ...(input.env.AOM_IPC_SOCKET ? { ipcSocket: input.env.AOM_IPC_SOCKET } : {}),
      ...(input.env.AOM_IPC_URL ? { ipcUrl: input.env.AOM_IPC_URL } : {}),
      realHome: this.realHome(),
      accountDirs: this.registry.list().flatMap((a) => (a.configDir ? [a.configDir] : [])),
      mode: this.cfg.sandbox,
      extraAllowedDomains: [...this.cfg.extraAllowedDomains, ...(input.extraAllowedDomains ?? [])],
      ...(input.testServiceDomains?.length ? { testServiceDomains: input.testServiceDomains } : {}),
      toolchainReadPaths: toolchainReadPaths([
        ...(this.cfg.toolchainPaths ?? []),
        ...(input.toolchainReadDirs ?? []),
      ]),
      sharedCacheDir: input.sandbox.cacheRoot ?? join(root, 'cache'),
      ...(nugetFallbackDir ? { nugetFallbackDir } : {}),
      ...(this.platform() === 'linux'
        ? { dotnetShmDir: DOTNET_SHM_DIR, pnpmLockDirs: usablePnpmLockDirs() }
        : {}),
      otherAgentTmps: this.paths ? otherAgentTmps(this.paths, dirname(input.sandbox.home)) : [],
      ...(guardHookCommand ? { guardHookCommand } : {}),
      ...(readOnlyScan ? { readOnlyScan: true } : {}),
      // T2: no agent reads or writes the local authority's folder
      policyDir: localPolicyDir(),
      // T10: the DevOps engineer's Edit and Write tools reach only its own folders and what the switches open
      ...(input.devopsGuard?.access
        ? {
            devopsWriteRoots: [
              tmpdir(),
              '/tmp',
              '/var/tmp',
              ...input.devopsGuard.access.allowedPaths.filter(
                (p) =>
                  isAbsolute(p) &&
                  alwaysPathRefusal(p, {
                    home: this.realHome(),
                    policyRoot: localPolicyDir(),
                    worktrees: join(root, 'worktrees'),
                    runnerRoot: root,
                  }) === null,
              ),
              ...(input.devopsGuard.access.allowInstall ? detectionRoots(this.realHome()) : []),
            ],
          }
        : {}),
    };
  }

  /**
   * The DevOps guard (devops/guard.ts): writes the hook's configuration into the agent's config dir and returns the hook
   * command and the file's path (the hook finds it through `AOM_DEVOPS_GUARD`). Nothing without runner paths (unit tests).
   */
  private devopsGuard(
    configDir: string,
    guard: DevopsGuardInput | undefined,
    kind: 'shift' | 'chat',
    sandbox?: { home: string; scratch: string; tmp: string },
    /**
     * gate-fixes-1 F3: how this session reaches Docker. `outer`: the runner-built outer box, where Docker exists only as the
     * gatekeeper's socket (`docker`: it starts) and only the switch opens it. `none`: a DevOps request session outside any
     * box (the backend-model fallback), which never gets Docker. Absent: as before.
     */
    dockerRoute?: { kind: 'outer'; docker: boolean } | { kind: 'none' },
    /** gate-fixes-3 (c): the toolchain write the outer box really got (its fds opened), else absent. */
    toolchainWrite?: ToolchainWrite | null,
    /** gate-fixes-5: the outer box's write grants (opened Always folders join `writeRoots`) and the guard's `pathGrant`. */
    grants?: { dirs: string[]; pathGrant: NonNullable<GuardConfig['pathGrant']> },
  ): { command: string; file: string; cfg: GuardConfig } | undefined {
    const cfg = this.guardConfigFor(guard, kind, sandbox, dockerRoute, toolchainWrite, grants);
    if (!cfg) return undefined;
    const file = writeDevopsGuardFile(configDir, cfg, kind);
    return { command: this.guardCommand(), file, cfg };
  }

  /** The hook command of the DevOps guard (GWP-665: started without the variables that make node load other code). */
  private guardCommand(): string {
    const quote = (w: string) => `'${w.replace(/'/g, `'\\''`)}'`;
    return guardCommandWords(selfCommand('aom')).map(quote).join(' ');
  }

  /** gate-fixes-5: the DevOps guard's configuration (pure: nothing is written). See `devopsGuard`. */
  private guardConfigFor(
    guard: DevopsGuardInput | undefined,
    kind: 'shift' | 'chat',
    sandbox?: { home: string; scratch: string; tmp: string },
    dockerRoute?: { kind: 'outer'; docker: boolean } | { kind: 'none' },
    toolchainWrite?: ToolchainWrite | null,
    grants?: { dirs: string[]; pathGrant: NonNullable<GuardConfig['pathGrant']> },
  ): GuardConfig | undefined {
    return devopsGuardConfig({
      paths: this.paths,
      realHome: this.realHome(),
      guard,
      kind,
      ...(sandbox ? { sandbox } : {}),
      ...(dockerRoute ? { dockerRoute } : {}),
      ...(toolchainWrite !== undefined ? { toolchainWrite } : {}),
      ...(grants ? { grants } : {}),
    });
  }

  /**
   * gate-fixes-5 (S7): folders outside the home folder a write grant never opens: the real node prefix and the runner's
   * own install (both spellings).
   */
  private grantExtraDeny(): string[] {
    return devopsGrantExtraDeny();
  }

  /**
   * gate-fixes-5 (F1): the outer box's write grant folders, opened by checked fd (Linux):
   * (a) Allow once: re-derived from the shift's approved commands by the guard itself (never a path from the server);
   * (b) Always: the narrowed `allowedPaths`.
   * Each one passes `openGrantFolder` (the ceiling, the deny lists, the plan's own folders, no link, own, not writable by
   * others, no git) and is made if missing. Parents first, nested duplicates dropped, at most `MAX_GRANTS`.
   */
  private openGrants(
    input: ShiftStartInput,
    cfg: GuardConfig | undefined,
    ctx: GrantContext,
    alwaysPaths: readonly string[] = input.devopsGuard?.access?.allowedPaths ?? [],
  ): OpenedGrants {
    return openBoxGrants(input, cfg, ctx, alwaysPaths, this.paths?.root);
  }

  /**
   * gate-fixes-5: the folders the outer box's plan shows by path (before any grant fd): every mount destination (its own
   * folders, the read-only binds, the masks), the system binds, the toolchain read folders and the guarded tool roots. A
   * write grant never overlaps one of them.
   */
  private grantAvoid(
    input: ShiftStartInput,
    o: { configDir: string; tmp: string; guardDir: string; launchDir: string; root: string; bin: string },
  ): string[] {
    const pc = this.policy(input, input.cwd, false);
    const plan = boxSandbox({
      level: 'outer',
      requestDir: input.cwd,
      configDir: o.configDir,
      tmp: o.tmp,
      aomReadPaths: pc.aomReadPaths,
      plumbingReadPaths: [o.guardDir, o.launchDir, ...(input.boxReadOnly ?? [])],
      claudeBin: o.bin,
      toolchainReadDirs: pc.toolchainReadPaths ?? [],
      cloneDirs: input.readDirs ?? [],
      ...(input.env.AOM_IPC_SOCKET ? { ipcSocket: input.env.AOM_IPC_SOCKET } : {}),
      outer: {
        devopsTools: join(o.root, 'devops-tools'),
        cardWorktrees: join(o.root, 'worktrees'),
        realHome: this.realHome(),
      },
    });
    const tc = toolchainsRoot(accountHome());
    return [
      ...new Set([
        ...harnessMounts(plan).map((m) => m.dest),
        ...plan.readonly,
        ...plan.writable,
        o.configDir,
        o.tmp,
        input.cwd,
        ...systemRoBinds(),
        ...(pc.toolchainReadPaths ?? []),
        ...(input.toolchainReadDirs ?? []),
        tc,
        ...(input.toolchainWrite ? [input.toolchainWrite.root] : []),
      ]),
    ];
  }

  /** gate-fixes-5: the runner's lines on the write grants, added to the session's instructions. */
  private grantLines(g: OpenedGrants | undefined, boxHome: string, unavailable?: string): string {
    return boxGrantLines(g, boxHome, this.realHome(), unavailable);
  }

  /**
   * gate-fixes-3: every spelling of a path under the account home the guard may see: as given (passwd home), its real path,
   * and under the home the guard resolves `~` with.
   */
  private spellings(p: string): string[] {
    return pathSpellings(p, this.realHome());
  }

  /** A start that failed after the guard file was written leaves nothing behind. */
  private dropGuardFile(
    input: { agent: { isDevops?: boolean }; sandbox: { configDir: string } },
    kind: 'shift' | 'chat',
    ref: string | undefined,
  ): void {
    if (!input.agent.isDevops || !ref) return;
    try {
      rmSync(guardFileFor(input.sandbox.configDir, kind, ref), { force: true });
    } catch {
      // nothing to remove
    }
  }

  private warnedTruncated = false;
  /** The version the last `capabilities()` probe parsed (undefined: not probed or the probe failed). */
  private cliVersion: string | undefined;

  /** The accounts as reported in hello / runtimes.report: at most `MAX_REPORTED_ACCOUNTS` (main first), so validation never fails. */
  private accountInfos(): ClaudeAccountInfo[] {
    const all = this.registry.infos();
    if (all.length <= MAX_REPORTED_ACCOUNTS) return all;
    if (!this.warnedTruncated) {
      this.warnedTruncated = true;
      process.stderr.write(
        `claude-code: ${all.length} accounts are configured; only the first ${MAX_REPORTED_ACCOUNTS} (main first, then by key) are reported to the server\n`,
      );
    }
    return all.slice(0, MAX_REPORTED_ACCOUNTS);
  }

  async capabilities(): Promise<RuntimeCapabilities> {
    const caps = ['shell', 'edit', 'web', 'mcp', 'skills', 'sandbox_config', 'resume'];
    // Reported unavailable in mock/test mode so the server never picks it for an agent (it also refuses to start).
    if (realClaudeBlocked())
      return { runtime: this.id, version: 'blocked', available: false, capabilities: [] };
    let sb = this.sandboxStatus();
    // The top-level fields describe the main account (older servers read only these); `available` below asks whether
    // ANY account can take a shift, and the server picks per account from `accounts`.
    const main = this.registry.main;
    const expired = main.auth.state === 'expired';
    const limited = main.usage.state === 'limited';
    const reportsMonitors = this.host.auth !== undefined || this.host.accounts !== undefined;
    const reportsUsage = this.host.usage !== undefined || this.host.accounts !== undefined;
    const anyUsable = this.registry.anyUsable();
    const sandbox = {
      sandbox: sb.state,
      sandboxReason: sb.reason,
      ...(reportsMonitors ? { auth: expired ? ('expired' as const) : ('ok' as const) } : {}),
      ...(reportsUsage
        ? {
            usage: limited ? ('limited' as const) : ('ok' as const),
            ...(limited && main.usage.limitedUntil
              ? {
                  limitedUntil: main.usage.limitedUntil,
                  limitedLabel: formatLimitTime(
                    new Date(main.usage.limitedUntil),
                    this.nowDate(),
                    this.host.zone,
                  ),
                }
              : {}),
          }
        : {}),
      ...(this.host.accounts ? { accounts: this.accountInfos() } : {}),
    };
    // Credentials for Bedrock, Vertex or a gateway: agents on those models need no Claude login.
    const backends = this.host.providers?.reportBackends() ?? [];
    try {
      const r = await execa(this.cfg.bin, ['--version'], { reject: false, timeout: 10_000, stdin: 'ignore' });
      const m = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(String(r.stdout));
      if (r.exitCode !== 0 || !m) {
        this.cliVersion = undefined;
        return { runtime: this.id, version: 'unknown', available: false, capabilities: [], ...sandbox };
      }
      this.cliVersion = m[0];
      // the write check of this version's box (once per version); a leak changes the sandbox state reported below
      try {
        await this.checkWrites(m[0]);
      } catch (err) {
        this.recordWriteProbe({
          state: 'failed',
          reason: err instanceof Error ? err.message : String(err),
          checkedAt: this.nowDate().toISOString(),
        });
      }
      sb = this.sandboxStatus();
      sandbox.sandbox = sb.state;
      sandbox.sandboxReason = sb.reason;
      // The permission/sandbox settings used below need 2.1.257 (blockReadsOutsideWorkingDirectories).
      let ok = claudeVersionSupported(m[0], this.cfg.sandbox);
      // `unavailable`: required and missing, or best_effort without the allowUnsandboxed acknowledgement.
      if (sb.state === 'unavailable') ok = false;
      // No account can take a shift (every login expired or never completed, or every usage limit hit): the runtime is
      // paused until a probe works (backlog #73). One usable account keeps it available.
      if (!anyUsable && backends.length === 0) ok = false;
      return {
        runtime: this.id,
        version: m[0],
        available: ok,
        capabilities: ok ? caps : [],
        ...sandbox,
        ...(backends.length ? { backends } : {}),
      };
    } catch {
      this.cliVersion = undefined;
      return { runtime: this.id, version: 'unknown', available: false, capabilities: [], ...sandbox };
    }
  }

  /**
   * The agent's granted skills (`grantedSkills`, absent: leave the folder alone): leases them into `<config dir>/skills`
   * (`leaseSkills`: the folder holds exactly the live sessions' grants, so nothing of an earlier shift stays, another live
   * session's skills are never changed, and the account's own skills are never copied in), and adds the
   * allow-list hook that refuses every other `Skill` call (the account's synced skills and plugins load natively otherwise).
   * Returns the input with only the skills that were written.
   */
  private prepareSkills<
    T extends { grantedSkills?: GrantedSkill[]; agent: { isDevops?: boolean }; env: Record<string, string> },
  >(dir: string, ownDir: string, input: T, settings: ClaudeSettings, onLease: (l: SkillLease) => void): T {
    if (input.grantedSkills === undefined || input.agent.isDevops) return input;
    // The folder is shared by the agent's sessions and hot-reloaded: it holds the union of the live sessions' skills.
    const lease = leaseSkills({
      destRoot: skillsDirOf(dir),
      trustedRoot: dir,
      sessionsRoot: join(dir, SESSION_SETTINGS_DIR),
      ownDir,
      skills: input.grantedSkills,
      warn: (m) => process.stderr.write(`WARN skills: ${m}\n`),
    });
    onLease(lease);
    const written = lease.granted;
    const kept = input.grantedSkills.filter((g) => written.includes(g.name));
    if (kept.length === 0) return { ...input, grantedSkills: [] };
    const file = join(ownDir, 'skill-guard.json');
    writeFileSync(file, `${JSON.stringify({ allowed: written })}\n`, { mode: 0o600 });
    const quote = (w: string) => `'${w.replace(/'/g, `'\\''`)}'`;
    // Claude Code lets the call through when a hook fails in any way but exit 2 (the command is not found: 127, it crashed). The
    // `|| exit 2` makes every failure of the guard, a missing `aom` included, a refusal. A hook that is killed at its time
    // limit still counts as failed-open, so the guard has its own 7 s deadline below the 10 s limit and denies by itself; the
    // deny rules below are the second line for names we can list.)
    const command = `${hookPrefix(dir, input.env)}AOM_SKILL_GUARD=${quote(file)} ${[...selfCommand('aom'), 'skill-guard'].map(quote).join(' ')} || exit 2`;
    settings.hooks = {
      PreToolUse: [
        ...(settings.hooks?.PreToolUse ?? []),
        { matcher: 'Skill', hooks: [{ type: 'command' as const, command, timeout: 10 }] },
      ],
    };
    settings.permissions.deny = [
      ...new Set([
        ...settings.permissions.deny,
        'Skill(anthropic-skills:*)',
        // every skill the accounts on this workstation have of their own and the agent was not granted
        ...this.accountSkillNames()
          .filter((n) => !written.includes(n))
          .map((n) => `Skill(${n})`),
      ]),
    ];
    return { ...input, grantedSkills: kept };
  }

  /**
   * Native subagents (the `Agent` tool). Claude Code lets the model start its own subagent types (`general-purpose`, `Explore`,
   * ...) whatever the permission mode says (verified with claude 2.1.309), on the parent's model and outside every grant. So
   * the tool is removed for every agent that has no delegation target (a deny rule), and for one that has, only its granted
   * targets are defined (`--agents`), kept in the foreground (the parent waits for each), and a PreToolUse hook (`aom
   * subagent-guard`) refuses every other type and asks the server before each granted one. The DevOps engineer and the CEO keep
   * their own behaviour.
   */
  private prepareSubagents<
    T extends {
      subagents?: NativeSubagent[];
      agent: { isDevops?: boolean; roleKey: string };
      env: Record<string, string>;
    },
  >(dir: string, ownDir: string, input: T, settings: ClaudeSettings): T {
    if (input.agent.isDevops || input.agent.roleKey === 'ceo') return input;
    const subs = input.subagents ?? [];
    if (subs.length === 0) {
      settings.permissions.deny = [...new Set([...settings.permissions.deny, 'Agent', 'Task'])];
      return input;
    }
    writeFileSync(join(ownDir, AGENTS_FILE), `${JSON.stringify(agentsDocument(subs))}\n`, { mode: 0o600 });
    const guardFile = join(ownDir, 'subagent-guard.json');
    // the running calls leave their start here (the time limit's clock); the session's own folder, empty at its start
    const liveDir = join(ownDir, 'subagent-live');
    mkdirSync(liveDir, { recursive: true, mode: 0o700 });
    const limits = Object.fromEntries(
      subs.filter((x) => x.timeoutSec).map((x) => [x.name, x.timeoutSec as number]),
    );
    writeFileSync(
      guardFile,
      `${JSON.stringify({
        allowed: Object.fromEntries(subs.map((x) => [x.name, x.handle])),
        ...(Object.keys(limits).length ? { limits, stateDir: liveDir } : {}),
      })}\n`,
      { mode: 0o600 },
    );
    const quote = (w: string) => `'${w.replace(/'/g, `'\\''`)}'`;
    // `|| exit 2`: any failure of the guard, a missing `aom` included, is a refusal (a hook that fails any other way lets the call through)
    const pre = hookPrefix(dir, input.env);
    const command = `${pre}AOM_SUBAGENT_GUARD=${quote(guardFile)} ${[...selfCommand('aom'), 'subagent-guard'].map(quote).join(' ')} || exit 2`;
    const aom = (verb: string) => [...selfCommand('aom'), verb].map(quote).join(' ');
    // R3c, the time limit of one call: every tool call is checked against the start markers, but only when a call is running (the
    // shell test costs nothing; the node process starts only then). The end of an `Agent` call removes its marker. Fail closed.
    // Fails closed: a folder that is gone, or a deadline hook that cannot even start, refuses the tool call (exit 2). The hook itself
    // answers with a decision, so its own failures are refusals too (aom subagent-deadline).
    const deadline = `[ -d ${quote(liveDir)} ] || exit 2; [ -n "$(ls -A ${quote(liveDir)} 2>/dev/null)" ] || exit 0; ${pre}AOM_SUBAGENT_GUARD=${quote(guardFile)} ${aom('subagent-deadline')} || exit 2`;
    const done = `${pre}AOM_SUBAGENT_GUARD=${quote(guardFile)} ${aom('subagent-done')} || exit 0`;
    settings.hooks = {
      PreToolUse: [
        ...(settings.hooks?.PreToolUse ?? []),
        { matcher: 'Agent|Task', hooks: [{ type: 'command' as const, command, timeout: 10 }] },
        ...(Object.keys(limits).length
          ? [{ matcher: '*', hooks: [{ type: 'command' as const, command: deadline, timeout: 10 }] }]
          : []),
      ],
      ...(Object.keys(limits).length
        ? {
            PostToolUse: [
              { matcher: 'Agent|Task', hooks: [{ type: 'command' as const, command: done, timeout: 10 }] },
            ],
          }
        : {}),
    };
    settings.permissions.allow = [
      ...new Set([...settings.permissions.allow, ...subs.map((x) => `Agent(${x.name})`)]),
    ];
    // the second line, for the types we can name; the hook is the allow-list for the rest
    settings.permissions.deny = [
      ...new Set([
        ...settings.permissions.deny,
        // not a bare `Task`: that is the old name of the same tool and would remove it for the granted types too
        ...['general-purpose', 'Explore', 'Plan', 'statusline-setup', 'claude-code-guide'].map(
          (n) => `Agent(${n})`,
        ),
      ]),
    ];
    return { ...input, env: { ...input.env, ...NATIVE_SUBAGENT_ENV, AOM_SUBAGENT_GUARD: guardFile } };
  }

  /** Names of the skills in the accounts' own skills folders (`<config dir>/skills/*`): what can be listed is denied outright. */
  private accountSkillNames(): string[] {
    const dirs = [
      join(homedir(), '.claude', 'skills'),
      ...this.registry.list().flatMap((a) => (a.configDir ? [join(a.configDir, 'skills')] : [])),
    ];
    const names = new Set<string>();
    for (const d of dirs) {
      try {
        for (const n of readdirSync(d)) if (/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(n)) names.add(n);
      } catch {
        // no such folder
      }
    }
    return [...names].sort();
  }

  /**
   * GWP-77: instructions travel with the start input (`instructionsMarkdown`) into the session's own folder; nothing shared is
   * written, so an overlapping session of the same agent never sees another session's text.
   */
  async writeInstructions(_sandbox: { configDir: string }, _markdown: string): Promise<void> {}

  /**
   * Writes the session's own instructions (0600) and removes the shared `CLAUDE.md` an earlier version left: Claude Code would
   * load it as well (and re-read it after compaction). Returns the file, or undefined when the start carried none.
   */
  private writeSessionInstructions(
    dir: string,
    ownDir: string,
    markdown: string | undefined,
  ): string | undefined {
    rmSync(join(dir, 'CLAUDE.md'), { force: true });
    if (markdown === undefined) return undefined;
    const file = join(ownDir, INSTRUCTIONS_FILE);
    writeFileAtomic(file, markdown);
    return file;
  }

  /**
   * A session whose model names a backend (`bedrock:<id>`): the credential of this workstation (its own, else the organization's),
   * the environment that points the claude process at it, and the cleanup. Throws when the role cannot take a backend credential or
   * the backend is not set up here. The credential reaches only this agent's claude process.
   */
  private backendSession(
    agent: {
      model: string;
      roleKey: string;
      isDevops?: boolean;
      workstationOverride?: { backend: string; model: string } | undefined;
    },
    sessionRef: string,
    orgId?: string,
    /** The project's account for this backend (S-A): a named account of this workstation, or `org`. Absent: main. */
    account?: string,
    /**
     * GWP-522: a session in the runner-built box. Its Vertex key is never written to a file: the box's model route mints the
     * access token from `config` in runner memory.
     */
    o: { boxed?: boolean } = {},
  ):
    | {
        model: string;
        backend: NonNullable<ReturnType<typeof backendOfModel>>['backend'];
        source: 'org' | 'workstation';
        env: Record<string, string>;
        /** The credential at session start (the region and endpoint of a boxed Bedrock route come from it). */
        config: BackendConfig;
        cleanup: () => void;
      }
    | undefined {
    const b = backendOfModel(agent.model);
    if (!b) return undefined;
    const role = backendRoleProblem(agent);
    if (role) throw new Error(`runtime_role_refused: ${role}`);
    const cred = this.host.providers?.getBackend(b.backend, orgId, account);
    if (!cred)
      throw startFailure(
        account && account !== 'main' ? START_FAILURE.accountMissing : START_FAILURE.apiKey,
        account && account !== 'main'
          ? `${b.backend} has no account ${account} on this computer: add it under Settings, AI accounts, Model keys`
          : `${b.backend} is not set up on this computer: add its credentials under Settings > AI accounts > Model keys (or ask an Owner or Admin to share the organization's)`,
      );
    let vertexKeyFile: string | undefined;
    if (b.backend === 'vertex' && !o.boxed)
      vertexKeyFile = writeVertexKey(
        this.paths?.secrets ?? join(homedir(), '.aom-runner', 'secrets'),
        sessionRef,
        cred.fields.serviceAccountJson ?? '',
      );
    return {
      model: b.model,
      backend: b.backend,
      source: cred.source,
      env: backendProcessEnv(cred, b.model, vertexKeyFile ? { vertexKeyFile } : {}),
      config: cred,
      cleanup: () => removeVertexKey(vertexKeyFile),
    };
  }

  /**
   * GWP-443: the credential the box's model proxy adds (never put into the box): the backend's for a backend model (a gateway
   * today), else this computer's Claude credential. A backend the box cannot carry is refused, naming the guarantees.
   */
  private boxCredential(input: ShiftStartInput, bk?: BackendSession): ModelCredential {
    if (bk) {
      // GWP-521: the key material is read again from the store for each request (temporary credentials); GWP-561: a profile
      // or role source gets and renews its keys in runner memory, per session
      if (bk.backend === 'bedrock')
        return bedrockModelCredential(
          bk.config,
          bk.model,
          () => this.host.providers?.getBackend('bedrock', input.orgId, input.account),
          this.bedrockSource(bk.config, input.shiftId, 'could not start the DevOps box on Bedrock'),
        );
      // GWP-522: the access token is minted and refreshed from the service account in runner memory, per session
      if (bk.backend === 'vertex') {
        const g = this.host.googleToken;
        return vertexModelCredential(bk.config, bk.model, g?.fetch ?? ((url, init) => fetch(url, init)), {
          ...(g?.allowTokenUri ? { allowTokenUri: true } : {}),
          ...(g?.now ? { now: g.now } : {}),
        });
      }
      const gw = bk.backend === 'gateway' ? gatewayModelCredential(bk.env, bk.source) : null;
      if (!gw)
        throw new Error(
          `runtime_role_refused: ${devopsGuaranteeProblem(['approval', 'worktrees', 'grants'], `the Guildwise app's safety box cannot carry a ${bk.backend} credential yet, and it never enters the box: use a Claude model or a gateway`)}`,
        );
      return gw;
    }
    const cred = this.modelCredential(input.account);
    if (!cred) throw startFailure(START_FAILURE.apiKey, NEEDS_API_KEY);
    return cred;
  }

  /**
   * GWP-522: `boxCredential`, with a Vertex access token minted once before the box starts, so a refused or unreachable key
   * fails the start with a clear reason (fail closed) instead of every model call.
   */
  private async boxCredentialReady(input: ShiftStartInput, bk?: BackendSession): Promise<ModelCredential> {
    const cred = this.boxCredential(input, bk);
    if (cred.kind === 'vertex')
      try {
        await cred.tokens.token();
      } catch (err) {
        const why = err instanceof GoogleTokenError ? err.message : 'the access token could not be minted';
        throw new Error(`could not start the DevOps box on Vertex AI: ${why}`);
      }
    // GWP-561: a profile or role source gets its first keys before the box starts (an expired SSO login fails the start)
    if (cred.kind === 'bedrock' && cred.renewing)
      try {
        await bedrockRequestKeys(cred);
      } catch (err) {
        throw new Error(`could not start the DevOps box on Bedrock: ${(err as Error).message}`);
      }
    return cred;
  }

  /**
   * GWP-561: the renewing source of a Bedrock credential (an AWS profile or a role), or null for stored keys. A source that
   * cannot be built fails the start with `what`, naming the source.
   */
  private bedrockSource(cfg: BackendConfig, sessionRef: string, what: string): AwsCredentialSource | null {
    try {
      return bedrockCredentialSource(cfg, { ...this.host.awsCredentials, sessionRef });
    } catch (err) {
      throw new Error(
        `${what}: Bedrock credentials: ${err instanceof AwsCredentialError ? err.message : 'the credential source cannot be used'}`,
      );
    }
  }

  /**
   * GWP-561: an unboxed or path-limited Bedrock session on a profile or role source gets the source's keys once, at its start,
   * in its process env (as stored keys are); they are not renewed during the session. A failing source fails the start.
   */
  private async bedrockStartKeys(bk: BackendSession | undefined, sessionRef: string): Promise<void> {
    if (bk?.backend !== 'bedrock') return;
    const source = this.bedrockSource(bk.config, sessionRef, 'could not start on Bedrock');
    if (!source) return;
    try {
      const keys = await source.credentials();
      bk.env = backendProcessEnv(bk.config, bk.model, { bedrockKeys: keys });
    } catch (err) {
      throw new Error(`could not start on Bedrock: ${bedrockSourceFailure(source, err)}`);
    }
  }

  /** The usage of a boxed session, from the proxy's ledger; a backend session's is stamped as its unboxed one is. */
  private boxUsage(u: Usage, bk?: BackendSession): Usage {
    return bk ? stampBackendUsage(u, { backend: bk.backend, model: bk.model, source: bk.source }) : u;
  }

  /** The runtime configuration of a backend session: no Claude token of this workstation reaches it. */
  private noClaudeToken(cfg: ClaudeConfig): ClaudeConfig {
    const { oauthToken: _o, apiKey: _k, ...rest } = cfg;
    return { ...rest, authMode: 'default' };
  }

  async start(input: ShiftStartInput): Promise<RuntimeSession> {
    if (realClaudeBlocked()) throw new RealClaudeBlockedError();
    // The DevOps engineer runs without the OS sandbox, so a missing bwrap/socat does not stop it. A scan is the exception:
    // it runs inside the sandbox or not at all (fail closed, whatever the runner's sandbox mode says).
    // the box is judged for the agent's own model: a backend model needs that backend here, not this computer's Claude key
    if (input.devopsBox)
      this.assertBox({
        model: input.agent.model,
        ...(input.orgId ? { orgId: input.orgId } : {}),
        ...(input.account ? { account: input.account } : {}),
      });
    else if (input.agent.isDevops && input.devopsGuard?.readOnlyScan === true) this.assertScanSandbox();
    else if (!input.agent.isDevops) this.assertCanRun();
    // path-limited edit (architect, writer): the runner's sandbox with a write scope, or a refusal naming the guarantee
    // (never an unconfined start); decided before any credential file is written
    const scope = this.pathLimitedScope(input);
    // every other Linux session runs in the runner's box too (or is refused when that box cannot start here)
    const box = agentBoxMode({
      scope,
      session: {
        ...this.agentBoxSession(),
        devops: !!(
          input.agent.isDevops ||
          input.devopsBox ||
          input.boxRequestId ||
          input.kind === 'devops' ||
          input.kind === 'release_prep'
        ),
        // the same rule as the shift policy: a role that edits or commits has a writable worktree
        edits:
          !isReadOnlyWorktreeRole(input.agent.permissions) &&
          input.kind !== 'consult' &&
          input.kind !== 'ceo',
      },
    });
    if (box && box.kind !== 'scope') this.assertAgentBox();
    // a backend model (Bedrock, Vertex, a gateway) has no Claude login: its `account` names a credential of the backend, not a Claude account
    const account = this.account(backendOfModel(input.agent.model) ? undefined : input.account);
    // GWP-443: a DevOps engineer on a backend model runs only in the runner-built box (its request shifts), never outside it
    if (
      (input.agent.isDevops || input.agent.roleKey === 'devops') &&
      backendOfModel(input.agent.model) &&
      !(input.agent.isDevops && input.boxRequestId)
    )
      throw new Error(`runtime_role_refused: ${devopsBackendUnboxed('this DevOps shift')}`);
    const boxed = !!(input.agent.isDevops && input.boxRequestId);
    const bk = this.backendSession(input.agent, input.shiftId, input.orgId, input.account, { boxed });
    this.assertClaudeSignIn(bk, account);
    // The Vertex key file exists from here on: whatever fails before the process runs (and so before its exit hook can remove
    // the file) removes it.
    try {
      // GWP-561: a boxed session's route gets the keys itself; any other gets them once, now
      if (!boxed) await this.bedrockStartKeys(bk, input.shiftId);
      // GWP-600: a woken CEO shift reads in the runner's read box; any failure starts today's restricted profile instead
      if (isCeoReadBoxShift(input)) {
        try {
          return await this.startCeoReadBox(input, account, bk);
        } catch (err) {
          process.stderr.write(
            `WARN CEO read box: ${err instanceof Error ? err.message : String(err)}; the shift runs restricted\n`,
          );
          input = ceoReadBoxFallback(input);
        }
      }
      return await this.startShiftSession(input, account, bk, box ?? undefined);
    } catch (err) {
      bk?.cleanup();
      this.dropGuardFile(input, 'shift', input.devopsGuard?.sessionRef);
      throw err;
    }
  }

  /** The inputs of the enforcement decision, one place for the shift start and the runtime report (they must not drift). */
  private pathLimitedInput() {
    const platform = this.platform();
    return {
      runtime: 'claude-code' as const,
      platform,
      probe: () => this.host.scopedProbe?.() ?? scopedBoxProbe(platform),
      seatbeltProbe: () => this.host.seatbeltProbe?.() ?? probeMacScopedBox(platform),
    };
  }

  /** The platform and sandbox state the agent box decision reads (`agentBoxMode`). */
  private agentBoxSession(): { platform: NodeJS.Platform; sandbox: SandboxStateName } {
    return {
      platform: this.host.platform ?? process.platform,
      // the test hook's own-path sessions read as "not enforced": the scope alone decides for them
      sandbox: this.host.agentBox === false ? 'unsandboxed' : this.sandboxStatus().state,
    };
  }

  /**
   * The runner's box must start here for a session `agentBoxMode` puts there: otherwise the session is refused with the
   * reason (never started in another sandbox instead). Decided before any credential file is written.
   */
  private assertAgentBox(): void {
    const p = this.pathLimitedInput().probe();
    if (!p.ok)
      throw startFailure(
        START_FAILURE.privateSpace,
        `the Guildwise app's private space for Claude Code cannot start on this computer: ${p.reason}`,
      );
  }

  /** What an architect's or writer's shift would get here now (the runtime report). */
  async pathLimitedEnforcement(): Promise<PathLimitedEnforcement> {
    return pathLimitedEnforcement(this.pathLimitedInput());
  }

  /**
   * Path-limited edit (docs/RUNNER.md): the write scope of an architect's or writer's card shift, or a thrown
   * `runtime_role_refused: path-limited edit cannot be enforced on this workstation: <reason>` (macOS, no working sandbox, a
   * scope too large). Null for every other session (unchanged).
   */
  pathLimitedScope(
    input: Pick<ShiftStartInput, 'agent' | 'cwd' | 'kind' | 'writeScopeGlobs' | 'devopsBox' | 'boxRequestId'>,
  ): WriteScope | null {
    const a = input.agent;
    const platform = this.platform();
    return harnessWriteScope({
      pathLimited:
        !a.isDevops &&
        !input.devopsBox &&
        !input.boxRequestId &&
        input.kind !== 'devops' &&
        input.kind !== 'ceo' &&
        a.permissions.allowedTools.includes('edit') &&
        isPathLimitedEdit(a),
      ...this.pathLimitedInput(),
      cwd: input.cwd,
      globs: input.writeScopeGlobs ?? a.permissions.writableGlobs ?? [],
      warn: (m) => process.stderr.write(`WARN path-limited edit: ${m}\n`),
    });
  }

  /**
   * runner-bare-bin (blocker 1): the Claude Code binary of every boxed start. A bare `bin` ("claude", the default) is looked up
   * on the runner process's own PATH (never the agent PATH, which DevOps can extend), then its real path is checked (R2: not
   * under a folder a box or agent writes; R3: nobody but this user or root can change it or a folder above it). The real path
   * is what the box binds (its folder, read-only) and runs, exactly as an absolute `bin` would. Fails closed with the reason.
   */
  private boxedBin(): { path: string; real: string } {
    const r = lookupBin(this.cfg.bin, this.host.pathVar ?? process.env.PATH ?? '', {
      forbiddenRoots: [
        ...(this.paths ? [this.paths.root] : []),
        toolchainsRoot(),
        agentTmpRoot(),
        tmpdir(),
        '/tmp',
        '/var/tmp',
        '/dev/shm',
      ],
      uid: typeof process.geteuid === 'function' ? process.geteuid() : null,
    });
    if (!r.ok) throw new Error(`could not start claude-code: ${r.reason}`);
    return { path: r.path, real: r.real };
  }

  /** runner-bare-bin (B2): the session's model ledger, and the route options that feed it. */
  private modelRoute(
    serverTools: 'none' | 'web_search',
    audit?: BoxModelAudit,
  ): { ledger: ModelLedger; upstream: string; opts: Parameters<typeof modelProxyPlan>[2] } {
    const ledger = new ModelLedger(ledgerAuditOptions(audit));
    return {
      ledger,
      upstream: this.host.modelUpstream ?? MODEL_UPSTREAM,
      opts: {
        serverTools,
        observe: ledger.observer(),
        ...(this.host.modelCapture ? { capture: this.host.modelCapture } : {}),
        ...(this.host.bedrockAuth ? { bedrockAuth: this.host.bedrockAuth } : {}),
      },
    };
  }

  /**
   * quiet-approvals phase B: the credential the model proxy adds for a boxed session (never put into the box), or null
   * when this computer has none the proxy can carry.
   */
  modelCredential(accountKey?: string): ModelCredential | null {
    const account = this.account(accountKey);
    const cfg = this.liveFor(account);
    if (cfg.authMode === 'api_key' && cfg.apiKey) return { kind: 'api_key', apiKey: cfg.apiKey };
    if (cfg.authMode === 'oauth' && cfg.oauthToken) return { kind: 'oauth_token', token: cfg.oauthToken };
    const file = account.main
      ? join(this.realHome(), '.claude', '.credentials.json')
      : account.canonicalFile();
    if (!file || !existsSync(file)) return null;
    const key = account.key;
    return account.usesSharedLogin()
      ? { kind: 'login', credentialsFile: file, renew: () => this.loginKeeper.renewNow(key) }
      : { kind: 'login', credentialsFile: file };
  }

  /** GWP-566: throws when a DevOps release prep cannot get the outer box narrowed for it (never runs it elsewhere). */
  private refusePrepOutsideBox(input: ShiftStartInput): void {
    const problem = releasePrepBoxProblem(input);
    if (problem) throw new Error(`runtime_role_refused: ${devopsGuaranteeProblem(['approval'], problem)}`);
  }

  /**
   * quiet-approvals phase B (D7 (b)): a DevOps session in a box the runner builds (inner: the builder-like profile; outer:
   * the DevOps profile), Claude Code's own sandbox off, a fresh config dir per level and request (S9), the model through
   * the proxy (S10). Fails closed: no bubblewrap, no harness sandbox or no credential the proxy can carry throws.
   */
  private async startBoxedSession(
    input: ShiftStartInput,
    account: ClaudeAccount,
    /** A backend model (a gateway): its model calls go through the box's model route, its credential never into the box. */
    bk?: BackendSession,
  ): Promise<RuntimeSession> {
    const level: BoxLevel = input.devopsBox ? 'inner' : 'outer';
    // GWP-566: a release prep: the outer box without credentials, grants, tool folder or Docker; backstop before anything opens
    const prep = isDevopsPrep(input) ? input.releasePrepBox : undefined;
    if (isDevopsPrep(input)) this.refusePrepOutsideBox(input);
    // runner-bare-bin: the binary first, before any config dir, guard, Docker proxy or launch
    const bin = this.boxedBin();
    const platform = this.platform();
    if (platform === 'darwin') {
      // GWP-584: a release prep gets the Seatbelt profile narrowed for it (no git sign-in, no write to the `.git` pointer)
      return this.startMacBoxedSession(input, account, level, bin, bk, prep);
    }
    const bw = probeBwrap();
    const noBox = (reason: string) =>
      startFailure(
        START_FAILURE.privateSpace,
        `the DevOps safety box cannot start on this computer: ${reason}`,
      );
    if (!bw.ok) throw noBox(bw.reason);
    const hs = probeHarnessSandbox(platform);
    if (!hs.ok) throw noBox(hs.reason);
    const db = probeDevopsBox(platform);
    if (!db.ok) throw noBox(db.reason);
    const cred = await this.boxCredentialReady(input, bk);
    const requestId = input.boxRequestId as string;
    const agentDir = dirname(input.sandbox.home);
    const configDir = boxConfigDir(agentDir, level, requestId);
    const tmp = join(input.sandbox.tmp, requestId);
    mkdirSync(tmp, { recursive: true, mode: 0o700 });
    const root = this.paths?.root ?? dirname(dirname(agentDir));
    // the outer box keeps the DevOps guard (T2, T9, T10 as built: defence in depth). Its file sits beside the config dir,
    // read-only in the box, so the session cannot rewrite its own guard.
    const guardDir = `${configDir}.guard`;
    rmSync(guardDir, { recursive: true, force: true });
    const launchDir = `${configDir}.launch`;
    rmSync(launchDir, { recursive: true, force: true });
    // GWP-665: the runner's read-only folder beside the config dir (the startup-free shell, the tool config files), per start
    const roDir = `${configDir}.ro`;
    rmSync(roDir, { recursive: true, force: true });
    // REVIEW S2 (R5-B1 rule 4): a Desk folder grant inside the ceiling is bound by the fd the runner checked
    const nl = {
      home: this.realHome(),
      policyRoot: localPolicyDir(),
      worktrees: join(root, 'worktrees'),
      runnerRoot: root,
    };
    // gate-fixes-3 (B1, REVIEW B-1): the writer entry FIRST, then the pinned subroots read fresh. Under the writer lock,
    // `toolchain approve` either sees this entry and refuses, or pinned before it and that pin is read here (read-only).
    const tcw: OpenedToolchainWrite | null =
      level === 'outer' && !prep
        ? openOuterToolchainWrite(input.toolchainWrite, {
            platform,
            shiftId: input.shiftId,
            policyDir: localPolicyDir(),
            nl,
            ...(this.host.afterToolchainWriter ? { afterWriter: this.host.afterToolchainWriter } : {}),
          })
        : null;
    const dropWriter = () => tcw?.release();
    const closeTc = () => {
      for (const f of tcw?.folders.splice(0) ?? []) f.close();
    };
    // gate-fixes-5 (F1): the write grant folders (Allow once and Always), opened before the guard is written: the guard
    // gets exactly the Always folders the box binds, and the plan's folders are known (the grant never overlaps one)
    const opened: Array<{ fd: number; real: string; close(): void; writable?: boolean }> = [];
    let grants: ReturnType<ClaudeCodeAdapter['openGrants']> | undefined;
    let grantContext: GrantContext | undefined;
    let grantDirs: string[] = [];
    const boxHome = join(configDir, 'home');
    let guard: ReturnType<ClaudeCodeAdapter['devopsGuard']>;
    let policyCtx: ReturnType<ClaudeCodeAdapter['policy']>;
    try {
      let pathGrant: NonNullable<GuardConfig['pathGrant']> | undefined;
      if (prep) {
        // GWP-566: no grant folder; the release work (the cwd) is the box's only writable work folder, never recorded
        pathGrant = { roots: [], boxHome, deny: this.grantExtraDeny(), unavailable: PREP_WRITE_TEXT };
      } else if (level === 'outer') {
        const extraDeny = this.grantExtraDeny();
        pathGrant = {
          roots: (input.ceilingRoots ?? []).flatMap((r) => this.spellings(r)),
          boxHome,
          deny: extraDeny,
        };
        grantContext = {
          roots: input.ceilingRoots ?? [],
          nl,
          avoid: this.grantAvoid(input, { configDir, tmp, guardDir, launchDir, root, bin: bin.real }),
          accountHome: accountHome(),
          extraDeny,
        };
        const base = this.guardConfigFor(
          input.devopsGuard,
          'shift',
          input.sandbox,
          { kind: 'outer', docker: !!input.dockerGate },
          tcw?.write ?? null,
          { dirs: [], pathGrant },
        );
        if (base) {
          // p8: the outer box opens the same Always list as the inner one (allowedPaths plus the remembered folders)
          grants = this.openGrants(
            input,
            base,
            grantContext,
            input.alwaysWriteFolders ?? input.devopsGuard?.access?.allowedPaths ?? [],
          );
          opened.push(...grants.always, ...grants.once);
        }
      } else if (input.alwaysWriteFolders?.length && platform === 'linux') {
        // Rework 2 (AC3): the inner box binds the remembered "Always" folders (same checks, no once folders: it has no
        // approved commands), so the next request writes there without leaving the box
        grantContext = {
          roots: input.ceilingRoots ?? [],
          nl,
          avoid: this.grantAvoid(input, { configDir, tmp, guardDir, launchDir, root, bin: bin.real }),
          accountHome: accountHome(),
          extraDeny: this.grantExtraDeny(),
        };
        grants = this.openGrants(input, undefined, grantContext, input.alwaysWriteFolders);
        opened.push(...grants.always);
      }
      // gate-fixes-6: the folders the box opened read-write (once and Always), by their real paths: the guard, Claude's
      // Edit/Write tools and the runner's messages all use exactly these
      grantDirs =
        level === 'outer' ? [...(grants?.always ?? []), ...(grants?.once ?? [])].map((f) => f.real) : [];
      guard =
        level === 'outer'
          ? this.devopsGuard(
              guardDir,
              input.devopsGuard,
              'shift',
              input.sandbox,
              { kind: 'outer', docker: !!input.dockerGate },
              tcw?.write ?? null,
              pathGrant ? { dirs: grantDirs, pathGrant } : undefined,
            )
          : undefined;
      if (level === 'outer' && !guard)
        throw new Error('the DevOps guard could not be attached to the outer box');
      if (guard) input = { ...input, env: { ...input.env, AOM_DEVOPS_GUARD: guard.file } };
      // T10: Claude's own Edit and Write reach exactly the folders the box opened (gate-fixes-6: once and Always)
      const access = input.devopsGuard?.access;
      const forPolicy =
        level === 'outer' && access && input.devopsGuard
          ? {
              ...input,
              devopsGuard: {
                ...input.devopsGuard,
                access: { ...access, allowedPaths: grantDirs },
              },
            }
          : input;
      policyCtx = this.policy(forPolicy, input.cwd, false, guard?.command);
      if (level === 'outer' || grants)
        input = {
          ...input,
          instructionsMarkdown: `${input.instructionsMarkdown}${this.grantLines(grants, boxHome, prep ? PREP_WRITE_TEXT : undefined)}`,
        };
    } catch (err) {
      for (const f of opened.splice(0)) f.close();
      closeTc();
      dropWriter();
      throw err;
    }
    // R4-B2: Docker only through the gatekeeper; its socket sits in a runner-owned folder, read-only in the box.
    // devops-box-access: Docker and the Desk folders start before the settings (the plan binds them); from here until the
    // spawn, a throw closes both.
    let docker: BoxDockerGate | undefined;
    const closeFds = () => {
      for (const f of opened.splice(0)) f.close();
      closeTc();
    };
    const closeDocker = async () => {
      if (!docker) return;
      const d = docker;
      docker = undefined;
      await d.close();
    };
    let launch: Awaited<ReturnType<typeof launchInHarnessSandbox>> | undefined;
    try {
      // REVIEW S5: a card worktree is only ever bound read-only into a container (devops-launch.ts)
      if (level === 'outer' && input.dockerGate)
        docker = await startBoxDockerGate(input.dockerGate, {
          cwd: input.cwd,
          worktrees: join(root, 'worktrees'),
        });
      // gate-fixes-5: the write grant fds (opened above) come first, after the path mounts; gate-fixes-3 (R2-3, S6): the toolchain fds come after every Desk folder grant, so a later grant covering the tool
      // folder can never re-open a pinned version read-write (bubblewrap applies the fd binds in this order)
      if (tcw) opened.push(...tcw.folders.splice(0));
      const baseSettings =
        level === 'inner'
          ? buildDevopsBoxSettings(input.agent.permissions, policyCtx, { ...input.sandbox, configDir })
          : buildShiftSettings(
              input.agent.permissions,
              policyCtx,
              { ...input.sandbox, configDir },
              'devops',
              true,
            );
      // the box is the boundary: Claude Code's own sandbox is off inside it (never nested); gate-fixes-1 F1: the inner
      // box fences only the file tools, by a launch-only key in a read-only folder beside the config dir
      const rb = forRunnerBox(baseSettings, level);
      // p3 card 8 (d): a `~` write gets the runner's "write the full path" hint, not a generic denial
      addTildeWriteHint(rb.settings, { level, boxHome, realHome: this.realHome() });
      const launchFile = writeLaunchSettings(launchDir, rb.launch);
      resetBoxConfigDir(configDir, {
        settings: rb.settings,
        mcp: { mcpServers: {} },
        instructions: input.instructionsMarkdown,
        ...(input.resumeSessionId ? { keepSession: input.resumeSessionId } : {}),
      });
      mkdirSync(join(configDir, 'home'), { recursive: true, mode: 0o700 });
      mkdirSync(roDir, { mode: 0o700 });
      // devops-box-access: the plan first (its folders exist now), then the settings list exactly what it binds
      const planInput: BoxPlanInput = {
        level,
        requestDir: input.cwd,
        ...(opened.length
          ? {
              fdBinds: opened.map((f, i) => ({
                fdIndex: 3 + i,
                real: f.real,
                writable: f.writable !== false,
              })),
            }
          : {}),
        configDir,
        tmp,
        aomReadPaths: policyCtx.aomReadPaths,
        plumbingReadPaths: [
          ...(guard ? [guardDir] : []),
          ...(launchFile ? [launchDir] : []),
          roDir,
          ...(docker ? [docker.dir] : []),
          ...(input.boxReadOnly ?? []),
        ],
        claudeBin: bin.real,
        toolchainReadDirs: policyCtx.toolchainReadPaths ?? [],
        // GWP-566: release prep reads its clone (the worktree's objects and admin dir) read-only
        cloneDirs: [...new Set([...(input.readDirs ?? []), ...(prep ? [prep.clone] : [])])],
        ...(input.env.AOM_IPC_SOCKET ? { ipcSocket: input.env.AOM_IPC_SOCKET } : {}),
        ...(level === 'outer'
          ? {
              outer: {
                devopsTools: join(root, 'devops-tools'),
                cardWorktrees: join(root, 'worktrees'),
                realHome: this.realHome(),
                ...(prep ? { releasePrep: true as const } : {}),
              },
            }
          : {}),
      };
      const boxPlan = boxSandbox(planInput);
      const bound = new Set(boundDirsOf(boxPlan));
      const settings = withBoxWorkDirs(
        rb.settings,
        boxWorkDirs(planInput, (p) => bound.has(p), systemRoBinds()),
      );
      writeBoxSettings(configDir, settings);
      // GWP-665: the runner's files (settings.json, mcp.json, CLAUDE.md) and the code folders (shell snapshots, skills,
      // plugins, ...) read-only for the turn: no command changes what Claude Code reads or sources before the next Bash call
      const sealedPlan = { ...boxPlan, roOverlays: claudeBoxRoOverlays(configDir) };
      // B1: web search only where the session's settings allow it (the outer box); B2: the ledger outside the box
      const mr = this.modelRoute(level === 'outer' ? 'web_search' : 'none', this.auditOf(input));
      const plan = modelProxyPlan(cred, mr.upstream, mr.opts);
      const boxSb = { ...input.sandbox, configDir, home: join(configDir, 'home'), tmp };
      // devops-box-access: no --add-dir; the settings list the folders (the box's own, never a separate list)
      const cmd = buildClaudeCommand(
        { ...withBackendModel(input, bk), sandbox: boxSb, addDirs: [], readDirs: [] },
        this.noClaudeToken(this.liveFor(account)),
        launchFile ? { launchSettings: launchFile } : {},
      );
      const env = boxedModelEnv(cmd.env, plan, BRIDGE_PORT, bk, docker ? docker.env : {});
      // REVIEW S3: git over ssh goes through the egress proxy too (only to the project's own remotes and deploy targets)
      // GWP-566: release prep never pushes and has no ssh path at all
      if (level === 'outer' && !prep) env.GIT_SSH_COMMAND = sshThroughProxy(BRIDGE_PORT);
      sealBoxEnv(env, {
        roDir,
        boxHome,
        shell: writeStartupFreeShell(roDir, realShellPath()),
        writable: [configDir, tmp, input.cwd],
        keepPath: level === 'outer' ? [join(root, 'devops-tools')] : [],
      });
      launch = await launchInHarnessSandbox({
        routes: [plan.route],
        // S5: no direct line to any model service; the model only through the route
        cliHosts: [],
        ...(this.host.proxyTest ? { proxyTest: this.host.proxyTest } : {}),
        extraHosts: [
          ...this.cfg.extraAllowedDomains,
          ...(level === 'outer' ? (input.outerEgress?.hosts ?? []) : []),
          // gate-fixes-3 (b, S1): GitHub's download hosts, outer box only, and only when the toolchain write grant was
          // really opened (the "download tools" tick and the folder checks): a dropped grant gets no hosts either
          ...(level === 'outer' && tcw
            ? impliedHosts([
                ...SHELL_DOMAINS,
                ...this.cfg.extraAllowedDomains,
                ...(input.outerEgress?.hosts ?? []),
              ])
            : []),
        ],
        // Rework 2 (REVIEW B4): names only at public addresses (resolved at every connect); private only for literals
        ...(level === 'outer' && input.outerEgress?.endpoints.length
          ? { publicEndpoints: input.outerEgress.endpoints }
          : {}),
        ...(level === 'outer' && input.outerEgress?.privateEndpoints.length
          ? { privateEndpoints: input.outerEgress.privateEndpoints }
          : {}),
        sandbox: sealedPlan,
        // the install is bound by its real folder: start it by its checked real path (a ~/.local/bin link is not in the box)
        cmd: { bin: bin.real, args: cmd.args, env },
      });
      mkdirSync(join(root, 'devops-tools'), { recursive: true, mode: 0o700 });
      const parser = new ClaudeStreamParser();
      const l = launch;
      const dk = docker;
      // gate-fixes-2 S13: a folder the box binds writable that lies in a git clone makes this session a writer there
      const releaseWriters = await holdWriters(opened.filter((f) => f.writable !== false).map((f) => f.real));
      let releaseLogin = () => {};
      const session = spawnSession({
        otherBranchesFenced: true,
        bin: l.command.bin,
        args: l.command.args,
        cwd: input.cwd,
        env: l.command.env,
        inheritEnv: false,
        ...(opened.length ? { extraFds: opened.map((f) => f.fd) } : {}),
        ...(cmd.stdin !== undefined ? { input: cmd.stdin } : {}),
        parseLine: (line) => parser.parseLine(line),
        // B2, S6: usage, login and limits from the proxy's ledger, never from what the box prints
        usage: () => this.boxUsage(mr.ledger.usage(), bk),
        authFailure: () => mr.ledger.authFailed,
        usageLimit: () => mr.ledger.usageLimit(),
        contextTokens: () => parser.contextTokens(),
        logFile: input.logFile,
        exitError: () => (parser.resultError ? `claude result: ${parser.resultError}` : undefined),
        onExit: async () => {
          // the box's launch file and settings are per request: gone with the session (the transcript stays for --resume)
          rmSync(launchDir, { recursive: true, force: true });
          rmSync(roDir, { recursive: true, force: true });
          rmSync(join(configDir, 'settings.json'), { force: true });
          // S5: what the box asked for and was refused (host names only), for the owner's diagnosis
          const denied = l.proxy.denied();
          if (denied.length)
            process.stderr.write(
              `WARN DevOps box (${level}): egress refused for ${denied.slice(0, 20).join(', ')}\n`,
            );
          // the per-session bearer dies with the proxy (revoked at the session's end)
          releaseLogin();
          await l.cleanup();
          bk?.cleanup();
          await releaseWriters();
          tcw?.release();
          await dk?.close();
        },
      });
      // the runner keeps a shared login fresh while the box runs (released in onExit)
      releaseLogin = this.holdLogin(cred, input.account);
      // the session owns Docker and the launch from here (closed in onExit)
      docker = undefined;
      launch = undefined;
      // B5: the guard the runner wrote, kept in memory for the runner's own judgement of a blocked command
      return guard
        ? Object.assign(session, {
            guardConfig: guard.cfg,
            ...(grantContext ? { grantContext } : {}),
            ...(grantDirs.length ? { grantFolders: grantDirs } : {}),
          })
        : session;
    } catch (err) {
      await launch?.cleanup();
      await closeDocker();
      dropWriter();
      rmSync(roDir, { recursive: true, force: true });
      throw err;
    } finally {
      // the child holds its own copies of the fds after spawn
      closeFds();
    }
  }

  /** runner-bare-bin (S7): the ledger's audit sink of a boxed DevOps shift (absent without one); shared with opencode. */
  private auditOf(input: ShiftStartInput): BoxModelAudit | undefined {
    return boxAuditOf(input);
  }

  /**
   * Why the DevOps Seatbelt box cannot start here, or null: `sandbox-exec` must exist, and a real start of both levels must
   * run a program and keep its writes inside (`probeMacDevopsBox`, cached), so a Mac that cannot start the box never begins
   * a shift. The test hook replaces both.
   */
  private macDevopsBoxMissing(): string | null {
    if (this.host.macBoxMissing) return this.host.macBoxMissing();
    return macBoxMissing() ?? macDevopsBoxMissing();
  }

  /** quiet-approvals S5: the same session on macOS, in the Seatbelt profile of its level (unit-tested; Mac QA required). */
  private async startMacBoxedSession(
    input: ShiftStartInput,
    account: ClaudeAccount,
    level: BoxLevel,
    bin: { path: string; real: string },
    bk?: BackendSession,
    /** GWP-584: a DevOps release prep: its worktree and the clone it reads (outer level only). */
    prep?: { worktree: string; clone: string },
  ): Promise<RuntimeSession> {
    const missing = this.macDevopsBoxMissing();
    if (missing)
      throw startFailure(
        START_FAILURE.privateSpace,
        `the DevOps safety box cannot start on this computer: ${missing}`,
      );
    const cred = await this.boxCredentialReady(input, bk);
    const requestId = input.boxRequestId as string;
    const agentDir = dirname(input.sandbox.home);
    const configDir = boxConfigDir(agentDir, level, requestId);
    const tmp = join(input.sandbox.tmp, requestId);
    mkdirSync(tmp, { recursive: true, mode: 0o700 });
    const root = this.paths?.root ?? dirname(dirname(agentDir));
    // the outer box keeps the DevOps guard, its file read-only beside the config dir (as on Linux)
    const guardDir = `${configDir}.guard`;
    rmSync(guardDir, { recursive: true, force: true });
    const launchDir = `${configDir}.launch`;
    rmSync(launchDir, { recursive: true, force: true });
    // gate-fixes-5: no write grant on macOS yet: the guard refuses such a write clearly (never a silent ghost)
    const unavailable = prep ? PREP_WRITE_TEXT : 'writing outside the box is not available on macOS yet';
    const guard =
      level === 'outer'
        ? this.devopsGuard(
            guardDir,
            input.devopsGuard,
            'shift',
            input.sandbox,
            { kind: 'outer', docker: !!input.dockerGate },
            undefined,
            {
              dirs: [],
              pathGrant: {
                roots: [],
                unavailable,
                boxHome: join(configDir, 'home'),
                deny: this.grantExtraDeny(),
              },
            },
          )
        : undefined;
    if (level === 'outer' && !guard)
      throw new Error('the DevOps guard could not be attached to the outer box');
    if (guard) input = { ...input, env: { ...input.env, AOM_DEVOPS_GUARD: guard.file } };
    const policyCtx = this.policy(
      level === 'outer' && input.devopsGuard?.access
        ? {
            ...input,
            devopsGuard: { ...input.devopsGuard, access: { ...input.devopsGuard.access, allowedPaths: [] } },
          }
        : input,
      input.cwd,
      false,
      guard?.command,
    );
    if (level === 'outer')
      input = {
        ...input,
        instructionsMarkdown: `${input.instructionsMarkdown}${this.grantLines(undefined, join(configDir, 'home'), unavailable)}`,
      };
    const baseSettings =
      level === 'inner'
        ? buildDevopsBoxSettings(input.agent.permissions, policyCtx, { ...input.sandbox, configDir })
        : buildShiftSettings(
            input.agent.permissions,
            policyCtx,
            { ...input.sandbox, configDir },
            'devops',
            true,
          );
    const rb = forRunnerBox(baseSettings, level);
    const launchFile = writeLaunchSettings(launchDir, rb.launch);
    resetBoxConfigDir(configDir, {
      settings: rb.settings,
      mcp: { mcpServers: {} },
      instructions: input.instructionsMarkdown,
      ...(input.resumeSessionId ? { keepSession: input.resumeSessionId } : {}),
    });
    const home = join(configDir, 'home');
    mkdirSync(home, { recursive: true, mode: 0o700 });
    // GWP-665: the runner's read-only folder beside the config dir (the startup-free shell, the tool config files)
    const roDir = `${configDir}.ro`;
    rmSync(roDir, { recursive: true, force: true });
    mkdirSync(roDir, { mode: 0o700 });
    // devops-box-access: the plan first; the settings list what the profile lets the session read (Seatbelt checks the
    // resolved path, so a folder that exists is a folder it shows)
    const planInput: BoxPlanInput = {
      level,
      requestDir: input.cwd,
      configDir,
      tmp,
      aomReadPaths: policyCtx.aomReadPaths,
      plumbingReadPaths: [...(guard ? [guardDir] : []), ...(launchFile ? [launchDir] : []), roDir],
      claudeBin: bin.real,
      toolchainReadDirs: policyCtx.toolchainReadPaths ?? [],
      cloneDirs: [...new Set([...(input.readDirs ?? []), ...(prep ? [prep.clone] : [])])],
      ...(level === 'outer'
        ? {
            outer: {
              devopsTools: join(root, 'devops-tools'),
              cardWorktrees: join(root, 'worktrees'),
              realHome: this.realHome(),
              ...(prep ? { releasePrep: true as const } : {}),
            },
          }
        : {}),
    };
    const sb = boxSandbox(planInput);
    writeBoxSettings(
      configDir,
      withBoxWorkDirs(rb.settings, boxWorkDirs(planInput, existsSync, MAC_SYSTEM_READ)),
    );
    // GWP-665: as the Linux overlays, by a Seatbelt write deny (path-based: a recreated name matches again)
    const sealed = claudeBoxRoOverlays(configDir).map((o) => o.dest);
    const denyWrite = {
      files: sealed.filter((p) => !CLAUDE_BOX_RO_DIRS.some((d) => p === join(configDir, d))),
      dirs: sealed.filter((p) => CLAUDE_BOX_RO_DIRS.some((d) => p === join(configDir, d))),
    };
    const mr = this.modelRoute(level === 'outer' ? 'web_search' : 'none', this.auditOf(input));
    const plan = modelProxyPlan(cred, mr.upstream, mr.opts);
    const cmd = buildClaudeCommand(
      {
        ...withBackendModel(input, bk),
        sandbox: { ...input.sandbox, configDir, home, tmp },
        addDirs: [],
        readDirs: [],
      },
      this.noClaudeToken(this.liveFor(account)),
      launchFile ? { launchSettings: launchFile } : {},
    );
    // R4-B2 on macOS too: Docker Desktop (or another daemon) only through the gatekeeper
    let docker: { proxy: DockerProxy; dir: string; socket: string } | undefined;
    if (level === 'outer' && input.dockerGate) {
      const gdir = mkdtempSync(join(tmpdir(), 'aom-dk-'));
      const socket = join(gdir, 'docker.sock');
      const proxy = await startDockerProxy({
        socketPath: socket,
        upstream: input.dockerGate.upstream,
        policy: {
          instance: input.dockerGate.instance,
          bindRoots: [input.cwd],
          roBindRoots: cardWorktreeRoots(join(root, 'worktrees')),
          containerEgress: input.dockerGate.containerEgress,
          ...(input.dockerGate.owner ? { owner: input.dockerGate.owner } : {}),
        },
      });
      docker = { proxy, dir: gdir, socket };
    }
    const launch = await launchMacBox({
      profile: {
        ...(docker ? { dockerSocket: docker.socket } : {}),
        level,
        home: this.realHome(),
        readPaths: [...sb.readonly, ...sb.readDirs],
        writePaths: [sb.cwd, sb.home, sb.tmp, ...sb.writable],
        denyWrite,
        ...(prep ? { releasePrep: { gitPointers: macGitPointers(input.cwd) } } : {}),
        ...(input.env.AOM_IPC_SOCKET ? { ipcSocket: input.env.AOM_IPC_SOCKET } : {}),
      },
      routes: [plan.route],
      // S5: no direct line to a model service (the route's upstream is reachable through the route only)
      allowedHosts: [...this.cfg.extraAllowedDomains],
      cmd: { bin: bin.real, args: cmd.args, env: cmd.env },
    });
    const env = boxedModelEnv(
      launch.command.env,
      plan,
      launch.port,
      bk,
      docker ? { DOCKER_HOST: `unix://${docker.socket}` } : {},
    );
    // GWP-665: the tool pins and the startup-free bash (Claude Code on macOS would start zsh, which reads ~/.zshenv)
    sealBoxEnv(env, {
      roDir,
      boxHome: home,
      shell: writeStartupFreeShell(roDir, '/bin/bash'),
      writable: [configDir, tmp, input.cwd],
      keepPath: level === 'outer' ? [join(root, 'devops-tools')] : [],
    });
    const parser = new ClaudeStreamParser();
    let releaseLogin = () => {};
    const session = spawnSession({
      bin: launch.command.bin,
      args: launch.command.args,
      cwd: input.cwd,
      env,
      inheritEnv: false,
      ...(cmd.stdin !== undefined ? { input: cmd.stdin } : {}),
      parseLine: (l) => parser.parseLine(l),
      usage: () => this.boxUsage(mr.ledger.usage(), bk),
      authFailure: () => mr.ledger.authFailed,
      usageLimit: () => mr.ledger.usageLimit(),
      contextTokens: () => parser.contextTokens(),
      logFile: input.logFile,
      exitError: () => (parser.resultError ? `claude result: ${parser.resultError}` : undefined),
      onExit: async () => {
        rmSync(launchDir, { recursive: true, force: true });
        rmSync(roDir, { recursive: true, force: true });
        rmSync(join(configDir, 'settings.json'), { force: true });
        releaseLogin();
        await launch.cleanup();
        bk?.cleanup();
        if (docker) {
          await docker.proxy.close().catch(() => undefined);
          rmSync(docker.dir, { recursive: true, force: true });
        }
      },
    });
    // the runner keeps a shared login fresh while the box runs (released in onExit)
    releaseLogin = this.holdLogin(cred, input.account);
    return guard ? Object.assign(session, { guardConfig: guard.cfg }) : session;
  }

  private async startShiftSession(
    input: ShiftStartInput,
    account: ReturnType<ClaudeCodeAdapter['account']>,
    bk: ReturnType<ClaudeCodeAdapter['backendSession']>,
    /** The whole claude process runs in the runner's box with the working folder bound this way (`agentBoxMode`). */
    box?: AgentCwdMode,
  ): Promise<RuntimeSession> {
    // quiet-approvals phase B: a DevOps request session runs in the box the runner builds (fail closed)
    // GWP-443: a backend DevOps session goes into the same box (its model calls through the box's route); a backend the box
    // cannot carry is refused there, naming the guarantees, never run outside the box
    // GWP-566: a DevOps release prep runs only in the outer box narrowed for it; one that cannot get it is refused
    if (isDevopsPrep(input)) this.refusePrepOutsideBox(input);
    if (input.boxRequestId && input.agent.isDevops) return this.startBoxedSession(input, account, bk);
    // path-limited edit: the box gets a config dir of its own, never the agent's shared one (other sessions' transcripts and
    // settings, a chat's private login copy); only its own transcript goes back to the agent's dir when the session ends
    let closeScoped = () => {};
    // the session id Claude reports in its stream (bound once the parser exists): the one transcript that leaves the box
    let ownSession: () => string | undefined = () => undefined;
    if (box) {
      const agentConfigDir = input.sandbox.configDir;
      const scopedDir = openScopedConfigDir({
        agentDir: dirname(input.sandbox.home),
        agentConfigDir,
        sessionRef: input.shiftId,
        cwd: input.cwd,
        ...(input.resumeSessionId ? { resumeSessionId: input.resumeSessionId } : {}),
      });
      const cwd = input.cwd;
      closeScoped = () => closeScopedConfigDir(scopedDir, agentConfigDir, { cwd, sessionId: ownSession() });
      input = { ...input, sandbox: { ...input.sandbox, configDir: scopedDir } };
    }
    const dir = input.sandbox.configDir;
    await mkdir(dir, { recursive: true });
    const guard =
      input.agent.isDevops && !input.devopsBox
        ? this.devopsGuard(
            dir,
            input.devopsGuard,
            'shift',
            input.sandbox,
            // gate-fixes-1 F3: a DevOps request on the unboxed fallback never reaches Docker (no gatekeeper there)
            input.boxRequestId ? { kind: 'none' } : undefined,
          )
        : undefined;
    if (input.agent.isDevops && input.kind === 'release_prep' && !guard)
      throw new Error(
        'the DevOps guard could not be attached to this release prep shift (no guard settings or no paths of the Guildwise app)',
      );
    if (guard) input = { ...input, env: { ...input.env, AOM_DEVOPS_GUARD: guard.file } };
    // A role that edits or commits must not get its own main clone as a read-only folder: that bind would cover the
    // writable git dir (GWP-86). Read-only roles and DevOps keep their folders unchanged.
    let ownRepoDirs: string[] = [];
    if (!input.agent.isDevops && !isReadOnlyWorktreeRole(input.agent.permissions)) {
      const split = splitOwnRepository(input.readDirs ?? [], input.cwd, gitDirsOf(input.cwd));
      ownRepoDirs = split.ownRepoDirs;
      input = { ...input, readDirs: split.readDirs };
    }
    const settings = input.devopsBox
      ? buildDevopsBoxSettings(input.agent.permissions, this.policy(input, input.cwd, false), input.sandbox)
      : input.kind === 'consult'
        ? // A consultation is advice only: the read-only chat policy (Read/Glob/Grep, `aom` only, Edit only in scratch,
          // git verbs denied, the checkout's repository metadata read-only), whatever the role's own tools are.
          consultShiftSettings(this.policy(input, input.cwd, true), input.sandbox)
        : buildShiftSettings(
            input.agent.permissions,
            {
              ...this.policy(
                input,
                input.cwd,
                false,
                guard?.command,
                input.devopsGuard?.readOnlyScan === true,
              ),
              ...(ownRepoDirs.length ? { ownRepoDirs } : {}),
            },
            input.sandbox,
            input.agent.roleKey,
            input.agent.isDevops,
          );
    // the agent box is the boundary; Claude Code's own sandbox is off inside it (never nested), and only its file tools are fenced
    if (box) {
      delete settings.sandbox;
      settings.permissions = agentBoxPermissions(settings.permissions);
    }
    if (settings.sandbox)
      for (const d of shadowedWrites(settings.sandbox.filesystem, input.cwd))
        process.stderr.write(
          `WARN private space: ${d} hides a writable path (denyWrite is bound after allowWrite)\n`,
        );
    const own = this.openSessionSettings(dir, input.shiftId);
    let lease: SkillLease | undefined;
    // the lease goes after the own dir: its manifest is gone, so only what no live session holds is removed; safe to call twice
    // (a failed start runs it from the catch below and may have run it from the exit hook already)
    let ended = false;
    const end = () => {
      if (ended) return;
      ended = true;
      own.remove();
      lease?.release();
      closeScoped();
    };
    try {
      input = this.prepareSkills(dir, own.dir, input, settings, (l) => {
        lease = l;
      });
      input = this.prepareSubagents(dir, own.dir, input, settings);
      if (this.cfg.scrubSubprocessEnv && !input.agent.isDevops) addInstallRedirect(settings);
      // the typed browser tool: one allow rule and one runner server; grants, deny rules and the sandbox stay as they are
      const browserTool =
        input.browserMcp && !input.agent.isDevops ? browserMcpServerEntry(dir, input.env) : undefined;
      if (browserTool)
        settings.permissions.allow = [...new Set([...settings.permissions.allow, BROWSER_MCP_TOOL])];
      const sessionSettings = this.writeSessionSettings(dir, own, settings);
      // A read-only worktree (reviewer): Claude Code's sandbox must find its protected dotfile names already there.
      const dropPlaceholders = settings.sandbox?.filesystem.denyWrite.includes(input.cwd)
        ? createSandboxPlaceholders(input.cwd, input.shiftId)
        : () => {};
      const used = this.writeMcpConfig(
        own.dir,
        input.agent.permissions.allowedTools,
        input.agent.isDevops ? undefined : input.mcpServers,
        undefined,
        browserTool,
      );
      const instructionsFile = this.writeSessionInstructions(dir, own.dir, input.instructionsMarkdown);
      // A backend session has no Claude login: nothing of the account's credentials is copied into its config dir.
      // A path-limited box never holds the Claude login either: the model route adds it outside the box.
      if (bk || box) rmSync(join(dir, '.credentials.json'), { force: true });
      else await this.linkCredentials(dir, used, account.key);

      const cmd = buildClaudeCommand(
        // the card repository metadata is readable (never through a rule that makes it read-only for the commit)
        {
          ...input,
          ...(bk ? { agent: { ...input.agent, model: bk.model } } : {}),
          readDirs: [
            ...new Set([
              ...(input.readDirs ?? []),
              ...gitDirsOf(input.cwd),
              ...cardAttachmentDirs(input.sandbox),
            ]),
          ],
        },
        bk ? this.noClaudeToken(this.liveFor(account)) : this.liveFor(account),
        {
          launchSettings: sessionSettings,
          agentsFile: join(own.dir, AGENTS_FILE),
          mcpFile: join(own.dir, 'mcp.json'),
          ...(instructionsFile ? { instructionsFile } : {}),
          ...(this.cliVersion ? { cliVersion: this.cliVersion } : {}),
        },
      );
      if (bk) Object.assign(cmd.env, bk.env);
      const parser = new ClaudeStreamParser();
      ownSession = () => parser.sessionId;
      const hooks = bk ? {} : this.sessionHooks(dir, parser, account, !box);
      if (box) {
        return await this.spawnInAgentBox(input, {
          cmd,
          dir,
          ownDir: own.dir,
          cwdMode: box,
          aomOnlyShell:
            box.kind !== 'scope' &&
            agentBoxAomOnly({
              tools: input.agent.permissions.allowedTools,
              chat: false,
              work: false,
              ceo: input.kind === 'ceo' || input.agent.roleKey === 'ceo',
            }),
          bk,
          parser,
          hooks,
          end,
          serverTools: serverToolsFor(settings),
        });
      }
      // The sandbox's mount points never reach the main clone (shield), and what does is swept when the clone's last session ends.
      const shielded = await this.shielded(cmd, input.cwd, input.agent.isDevops === true);
      const releaseRepo = holdSandboxRepo(gitDirsOf(input.cwd));
      // GWP-538: other cards' branches are fenced only inside the shield (Linux) or by Seatbelt (macOS)
      const otherBranchesFenced = !!shielded.wrapped || this.platform() === 'darwin';
      return Object.assign(
        spawnSession({
          bin: shielded.bin,
          args: shielded.args,
          ...(shielded.wrapped ? { agentWrapped: true } : {}),
          cwd: input.cwd,
          env: cmd.env,
          inheritEnv: false,
          ...(cmd.stdin !== undefined ? { input: cmd.stdin } : {}),
          parseLine: (l) => parser.parseLine(l),
          usage: () =>
            bk
              ? stampBackendUsage(parser.usage(), { backend: bk.backend, model: bk.model, source: bk.source })
              : parser.usage(),
          contextTokens: () => parser.contextTokens(),
          nativeSubagentUsage: () =>
            input.subagents?.length ? readNativeSubagentUsage(dir, parser.sessionId) : [],
          logFile: input.logFile,
          exitError: () => (parser.resultError ? `claude result: ${parser.resultError}` : undefined),
          ...hooks,
          onExit: async (r) => {
            try {
              await ('onExit' in hooks ? hooks.onExit?.(r) : undefined);
            } finally {
              dropPlaceholders();
              releaseRepo();
              bk?.cleanup();
              if (guard) rmSync(guard.file, { force: true });
              end();
            }
          },
        }),
        { otherBranchesFenced },
      );
    } catch (err) {
      end();
      throw err;
    }
  }

  /**
   * Path-limited edit on Linux (and macOS: the same plan in the runner's Seatbelt box; Bedrock and Vertex refused there): the
   * whole claude process in the runner's harness sandbox. The working folder is read-only
   * except the write scope; the model through an egress-proxy route (direct Anthropic and gateways, local models included),
   * Bedrock and Vertex by their own hosts with the credential kept from the commands claude starts. Fails closed.
   */
  private async spawnInAgentBox(
    input: ShiftStartInput | ChatStartInput,
    s: {
      cmd: ClaudeCommand;
      dir: string;
      ownDir: string;
      /** How the working folder is bound in the box. */
      cwdMode: AgentCwdMode;
      bk: ReturnType<ClaudeCodeAdapter['backendSession']>;
      parser: ClaudeStreamParser;
      hooks: Partial<ReturnType<ClaudeCodeAdapter['sessionHooks']>>;
      end: () => void;
      /** A chat in the box: no test services; only a working mention commits. */
      chat?: boolean;
      /** The box's shell runs only `aom` (`agentBoxAomOnly`). */
      aomOnlyShell?: boolean;
      /** The server tools the model route admits (`serverToolsFor` the session's settings). */
      serverTools: 'none' | 'web_search';
    },
  ): Promise<RuntimeSession> {
    const { cmd, bk, parser, hooks } = s;
    const platform = this.platform();
    const seatbelt = scopedLauncherFor(platform) === 'seatbelt';
    // macOS has no second sandbox for the shell: a signing backend's credential would be readable by the agent's commands
    if (seatbelt && bk && bk.backend !== 'gateway') {
      bk.cleanup();
      throw new Error(
        `runtime_role_refused: ${pathLimitedEditRefusal("the backend credential cannot be kept from the agent's commands in the private space on macOS")}`,
      );
    }
    const bin = this.host.scopedBin?.() ?? this.boxedBin();
    // the model access for a given bridge port (macOS: the port is known only once the bridge listens; the same stand-in)
    let accessFor: (port: number) => ScopedModelAccess;
    // the shared login is kept fresh by the runner while the session runs (held once the launch stands)
    let holdLogin = (): (() => void) => () => {};
    if (bk) {
      const nonce = randomBytes(24).toString('base64url');
      accessFor = (port) =>
        backendModelAccess({ backend: bk.backend, source: bk.source, env: bk.env, bridgePort: port, nonce });
    } else {
      const cred = this.modelCredential(input.account);
      if (!cred)
        throw new Error(
          `runtime_role_refused: ${pathLimitedEditRefusal('no Claude credential the Guildwise app can carry to the model was found here')}`,
        );
      const mr = this.modelRoute(s.serverTools, 'boxAudit' in input ? this.auditOf(input) : undefined);
      const plan = modelProxyPlan(cred, mr.upstream, mr.opts);
      accessFor = (port) => directModelAccess(plan, port);
      holdLogin = () => this.holdLogin(cred, input.account);
    }
    const access = accessFor(BRIDGE_PORT);
    const policy = this.policy(input, input.cwd, false);
    const root = this.paths?.root ?? dirname(dirname(input.sandbox.home));
    const nuget = userNugetPackages(this.realHome());
    const linux = platform === 'linux';
    const sandbox = scopedClaudeSandbox({
      cwd: input.cwd,
      cwdMode: s.cwdMode,
      movesBranch: input.agent.roleKey === 'builder',
      sandbox: input.sandbox,
      ownDir: s.ownDir,
      claudeBin: bin.real,
      aomReadPaths: policy.aomReadPaths.length ? policy.aomReadPaths : [this.paths?.bin ?? join(root, 'bin')],
      toolchainReadDirs: policy.toolchainReadPaths ?? [],
      readonly: [
        ...(('addDirs' in input ? input.addDirs : undefined) ?? []),
        ...cardAttachmentDirs(input.sandbox),
        ...access.hiddenFiles,
      ],
      readDirs: input.readDirs ?? [],
      // a card shift: Claude's own sandbox is off here, so the box masks the other projects' vault folders and its `.git`
      ...(input.scopedVaults?.length ? { scopedVaults: input.scopedVaults } : {}),
      gitDirs: gitDirsOf(input.cwd),
      // a read-only mention never commits; a role that may commit does so with or without the edit tool, as the shift policy
      // allows (the box opens the git folders only over a writable worktree)
      mayCommit: (!s.chat || ('work' in input && input.work === true)) && input.agent.permissions.mayCommit,
      ...(input.env.AOM_IPC_SOCKET ? { ipcSocket: input.env.AOM_IPC_SOCKET } : {}),
      ...(nuget ? { nugetFallbackDir: nuget } : {}),
      ...(linux ? { linux: { dotnetShmDir: DOTNET_SHM_DIR, pnpmLockDirs: usablePnpmLockDirs() } } : {}),
    });
    const testServices = harnessTestServices(input, input.agent.roleKey, !!s.chat);
    const common = {
      // macOS: the Seatbelt box refuses this (it has no second sandbox for the shell); `chatScope` never sends it there
      ...(s.aomOnlyShell ? { aomOnlyShell: true } : {}),
      routes: access.routes,
      cliHosts: access.cliHosts,
      extraHosts: this.cfg.extraAllowedDomains,
      ...(this.host.providers?.endpoints().length
        ? { privateEndpoints: this.host.providers.endpoints() }
        : {}),
      ...(testServices ? { testServices } : {}),
      ...(this.host.proxyTest ? { proxyTest: this.host.proxyTest } : {}),
      ...(access.hiddenFiles.length ? { hiddenFromShell: access.hiddenFiles } : {}),
      ...(access.unsetForShell.length ? { unsetForShell: access.unsetForShell } : {}),
      sandbox,
    };
    const launch = seatbelt
      ? await (this.host.macLaunch ?? launchMacScopedBox)({
          ...common,
          // reads: everything but the runner's data and the owner's secrets (re-opened where the plan mounts them)
          hiddenReads: macHiddenReads(
            root,
            this.realHome(),
            process.env,
            this.registry.list().flatMap((a) => (a.configDir ? [a.configDir] : [])),
          ),
          home: this.realHome(),
          // the install is bound by its real folder: start it by its checked real path
          cmd: (port) => ({ bin: bin.real, args: cmd.args, env: scopedClaudeEnv(cmd.env, accessFor(port)) }),
        })
      : await (this.host.launch ?? launchInHarnessSandbox)({
          ...common,
          ...(agentBoxPublicWeb({
            tools: input.agent.permissions.allowedTools,
            aomOnlyShell: !!s.aomOnlyShell,
          })
            ? { publicWeb: true }
            : {}),
          // the install is bound by its real folder: start it by its checked real path
          cmd: { bin: bin.real, args: cmd.args, env: scopedClaudeEnv(cmd.env, access) },
        });
    // a start that fails after the launch (the log folder, the process arguments) releases the launch's proxy and temp folder
    // here; the callers' catch releases the rest (own settings, lease, scoped config dir, the backend key)
    const releaseLogin = holdLogin();
    try {
      const session = spawnSession({
        otherBranchesFenced: true,
        bin: launch.command.bin,
        args: launch.command.args,
        cwd: input.cwd,
        env: launch.command.env,
        inheritEnv: false,
        ...(cmd.stdin !== undefined ? { input: cmd.stdin } : {}),
        parseLine: (l) => parser.parseLine(l),
        usage: () =>
          bk
            ? stampBackendUsage(parser.usage(), { backend: bk.backend, model: bk.model, source: bk.source })
            : parser.usage(),
        contextTokens: () => parser.contextTokens(),
        logFile: input.logFile,
        exitError: () => (parser.resultError ? `claude result: ${parser.resultError}` : undefined),
        ...hooks,
        onExit: async (r) => {
          try {
            await hooks.onExit?.(r);
          } finally {
            releaseLogin();
            await launch.cleanup();
            bk?.cleanup();
            s.end();
          }
        },
      });
      // the scope the box was started with: a merge of main mid-shift that conflicts outside it is undone
      return s.cwdMode.kind === 'scope' ? Object.assign(session, { writeScope: s.cwdMode.scope }) : session;
    } catch (err) {
      releaseLogin();
      await launch.cleanup();
      throw err;
    }
  }

  /** The chat's transcript is in the agent's config dir (copied next to `cwd` when it was kept under another folder). */
  hasSession(input: { sandbox: { configDir: string }; cwd: string; sessionId: string }): boolean {
    return copySessionTranscript(input.sandbox.configDir, input.sessionId, input.cwd) !== 'missing';
  }

  async startChat(input: ChatStartInput): Promise<RuntimeSession> {
    if (realClaudeBlocked()) throw new RealClaudeBlockedError();
    // quiet-approvals [B2]: a DevOps chat turn inside the box is sandboxed like a builder (fail closed), not "devops"
    const box = input.devopsBox === true;
    const devops = input.agent.isDevops === true && !box;
    if (box) this.assertBox();
    else if (!devops) this.assertCanRun();
    // Read-only folders of the chat, plus the repository metadata of a card worktree it reads (stops the refused
    // Read/Grep of `<repo>/.git/worktrees/<card>/HEAD`). The DevOps engineer reads anywhere and needs none of it.
    const chatInput = {
      ...input,
      readDirs: devops
        ? []
        : [
            ...new Set([
              ...(input.readDirs ?? []),
              ...gitDirsOf(input.cwd),
              ...cardAttachmentDirs(input.sandbox),
            ]),
          ],
    };
    // gate-fixes-1 F4: a mention that works commits in the card's worktree. Its git dir is writable (`gitDirs`), so it is
    // never a read-only folder of the policy as well (denyWrite is bound after allowWrite and an equal entry hid it), and
    // the card's own main clone is split off as a shift's is (GWP-86). `--add-dir` still names the git dir.
    let workPolicy: { readDirs: string[]; ownRepoDirs: string[] } | undefined;
    if (input.work && !devops && !box) {
      const git = new Set(gitDirsOf(input.cwd).map((d) => resolve(d)));
      workPolicy = splitOwnRepository(
        chatInput.readDirs.filter((d) => !git.has(resolve(d))),
        input.cwd,
        gitDirsOf(input.cwd),
      );
    }
    // a backend model (Bedrock, Vertex, a gateway) has no Claude login: its `account` names a credential of the backend, not a Claude account
    const account = this.account(backendOfModel(input.agent.model) ? undefined : input.account);
    // GWP-443: a DevOps chat is not put into the runner-built box on a backend model yet: refused, naming the guarantees
    if ((input.agent.isDevops || input.agent.roleKey === 'devops') && backendOfModel(input.agent.model))
      throw new Error(`runtime_role_refused: ${devopsBackendUnboxed('a DevOps chat')}`);
    // path-limited edit: an architect's or writer's chat in the card worktree runs in the runner's box as its shifts do (or is
    // refused as they are); decided before any credential file is written
    const scope = this.chatScope(input, devops);
    const chatBox = agentBoxMode({
      scope,
      session: {
        ...this.agentBoxSession(),
        devops: devops || box || input.agent.isDevops === true,
        // a working mention has the shift policy: writable when the role edits or commits
        edits: input.work === true && !isReadOnlyWorktreeRole(input.agent.permissions),
      },
    });
    if (chatBox && chatBox.kind !== 'scope') this.assertAgentBox();
    const bk = this.backendSession(input.agent, input.chatId, input.orgId, input.account);
    this.assertClaudeSignIn(bk, account);
    // see `start`: the Vertex key file is removed when anything fails before the process runs
    try {
      // GWP-561: a chat is never boxed: a profile or role source gives its keys once, now
      await this.bedrockStartKeys(bk, input.chatId);
      // REVIEW B1: the command gets the split folders too (as `start` does): the own main clone is never an `--add-dir`
      // (Claude Code opens an added directory writable, GWP-86); the git dir stays one
      const cmdInput = workPolicy
        ? { ...chatInput, readDirs: [...new Set([...workPolicy.readDirs, ...gitDirsOf(input.cwd)])] }
        : chatInput;
      return await this.startChatSession(
        input,
        cmdInput,
        devops,
        account,
        bk,
        workPolicy,
        chatBox ?? undefined,
      );
    } catch (err) {
      bk?.cleanup();
      this.dropGuardFile(input, 'chat', input.devopsGuard?.sessionRef);
      throw err;
    }
  }

  /**
   * Path-limited edit (docs/RUNNER.md): the write scope of an architect's or writer's chat in the card worktree, which then runs
   * in the runner's box as its shifts do. A working mention gets its writable globs; a read-only mention an empty scope (the
   * worktree is read-only, its shell runs only `aom`). On macOS a working mention runs in the Seatbelt box; a read-only mention
   * keeps its unboxed path there (the Seatbelt box cannot limit the shell to `aom`). Where the box cannot be enforced, a working
   * mention is refused as a shift is (`runtime_role_refused: ...`) and a read-only mention keeps its unboxed path (it writes
   * nothing). Null for every other chat (unchanged).
   */
  chatScope(
    input: Pick<
      ChatStartInput,
      'agent' | 'cwd' | 'sandbox' | 'work' | 'readOnly' | 'devopsBox' | 'reviewRun' | 'intake'
    >,
    devops = input.agent.isDevops === true && input.devopsBox !== true,
  ): WriteScope | null {
    const a = input.agent;
    const work = input.work === true;
    const inWorktree = work || (input.readOnly && resolve(input.cwd) !== resolve(input.sandbox.scratch));
    if (
      devops ||
      a.isDevops ||
      input.devopsBox ||
      a.roleKey === 'ceo' ||
      input.reviewRun ||
      input.intake ||
      !inWorktree ||
      !isPathLimitedEdit(a)
    )
      return null;
    const platform = this.platform();
    const e = pathLimitedEnforcement(this.pathLimitedInput());
    if (e.kind === 'refused') {
      if (work) throw new Error(`runtime_role_refused: ${e.reason}`);
      return null;
    }
    // macOS: the Seatbelt box cannot limit the shell to `aom`, so a read-only mention keeps its unboxed path there too
    if (!work) return e.kind === 'seatbelt' ? null : { dirs: [], files: [] };
    const s = writeScopeFor(input.cwd, a.permissions.writableGlobs ?? [], {
      warn: (m) => process.stderr.write(`WARN path-limited edit: ${m}\n`),
    });
    if (!s.ok) throw new Error(`runtime_role_refused: ${pathLimitedEditRefusal(s.reason)}`);
    return s.scope;
  }

  private async startChatSession(
    input: ChatStartInput,
    chatInput: ChatStartInput,
    devops: boolean,
    account: ReturnType<ClaudeCodeAdapter['account']>,
    bk: ReturnType<ClaudeCodeAdapter['backendSession']>,
    /** gate-fixes-1 F4: a working mention's policy folders (its git dir and own main clone left out); see `startChat`. */
    workPolicy?: { readDirs: string[]; ownRepoDirs: string[] },
    /** The whole claude process runs in the runner's box with the working folder bound this way (`agentBoxMode`). */
    box?: AgentCwdMode,
  ): Promise<RuntimeSession> {
    // as a shift's: the box gets a config dir of its own (a unique one per start, so a second turn of the same chat never
    // removes it), and only its own transcript goes back to the agent's dir when the session ends
    let closeScoped = () => {};
    let ownSession: () => string | undefined = () => undefined;
    if (box) {
      const agentConfigDir = input.sandbox.configDir;
      const scopedDir = openScopedConfigDir({
        agentDir: dirname(input.sandbox.home),
        agentConfigDir,
        sessionRef: `chat-${input.chatId}-${randomBytes(4).toString('hex')}`,
        cwd: input.cwd,
        ...(input.resumeSessionId ? { resumeSessionId: input.resumeSessionId } : {}),
      });
      const cwd = input.cwd;
      closeScoped = () => closeScopedConfigDir(scopedDir, agentConfigDir, { cwd, sessionId: ownSession() });
      input = { ...input, sandbox: { ...input.sandbox, configDir: scopedDir } };
      chatInput = { ...chatInput, sandbox: { ...chatInput.sandbox, configDir: scopedDir } };
    }
    const dir = input.sandbox.configDir;
    await mkdir(dir, { recursive: true });
    const guard = devops ? this.devopsGuard(dir, input.devopsGuard, 'chat', input.sandbox) : undefined;
    if (guard) input = { ...input, env: { ...input.env, AOM_DEVOPS_GUARD: guard.file } };
    // Granted plugin MCP servers this role may call (the DevOps engineer's chat keeps its own behaviour).
    const intakeMcp = input.intake ? this.cfg.intake?.mcpConfig : undefined;
    const review = input.reviewRun;
    // The plugin servers this chat may use (the file itself is written into the session's own folder below).
    const used = review
      ? []
      : this.grantedMcp(
          input.agent.permissions.allowedTools,
          devops || input.devopsBox === true || input.agent.roleKey === 'ceo'
            ? undefined
            : input.context?.mcpServers,
        );
    const chatSettings: ClaudeSettings = review
      ? reviewerPolicy(review, this.policy(chatInput, input.cwd, true)).settings
      : input.devopsBox
        ? buildDevopsBoxSettings(
            input.agent.permissions,
            this.policy(chatInput, input.cwd, false),
            input.sandbox,
          )
        : devops
          ? buildDevopsChatSettings(
              input.agent.permissions,
              this.policy(input, input.cwd, false, guard?.command),
              input.sandbox,
            )
          : input.agent.roleKey === 'ceo'
            ? buildCeoSettings(this.policy(chatInput, input.cwd, true), input.sandbox)
            : input.work
              ? buildMentionWorkSettings(
                  input.agent.permissions,
                  {
                    ...this.policy(
                      workPolicy ? { ...chatInput, readDirs: workPolicy.readDirs } : chatInput,
                      input.cwd,
                      false,
                    ),
                    ...(workPolicy?.ownRepoDirs.length ? { ownRepoDirs: workPolicy.ownRepoDirs } : {}),
                  },
                  input.sandbox,
                )
              : buildChatSettings(
                  input.readOnly,
                  [
                    ...(input.intake ? (this.cfg.intake?.allowedTools ?? []) : []),
                    ...used.map((u) => `mcp__${u.name}`),
                  ],
                  this.policy(chatInput, input.cwd, true),
                  input.sandbox,
                );
    // the agent box is the boundary; Claude Code's own sandbox is off inside it (never nested), and only its file tools are fenced
    if (box) {
      delete chatSettings.sandbox;
      chatSettings.permissions = agentBoxPermissions(chatSettings.permissions);
    }
    if (input.work && chatSettings.sandbox)
      for (const d of shadowedWrites(chatSettings.sandbox.filesystem, input.cwd))
        process.stderr.write(
          `WARN private space: ${d} hides a writable path (denyWrite is bound after allowWrite)\n`,
        );
    const own = this.openSessionSettings(dir, input.chatId);
    let lease: SkillLease | undefined;
    // safe to call twice (a failed start runs it from the catch below and may have run it from the exit hook already)
    let ended = false;
    const end = () => {
      if (ended) return;
      ended = true;
      own.remove();
      lease?.release();
      closeScoped();
    };
    try {
      // A review run grants no MCP server, but Claude Code still needs the (empty) file the command points at.
      if (review) this.writeMcpConfig(own.dir, [], undefined);
      else
        this.writeMcpConfig(
          own.dir,
          input.agent.permissions.allowedTools,
          devops || input.devopsBox === true || input.agent.roleKey === 'ceo'
            ? undefined
            : input.context?.mcpServers,
          intakeMcp && existsSync(intakeMcp) ? intakeMcp : undefined,
        );
      const instructionsFile = this.writeSessionInstructions(dir, own.dir, input.instructionsMarkdown);
      const withSkills = review
        ? chatInput
        : this.prepareSubagents(
            dir,
            own.dir,
            this.prepareSkills(dir, own.dir, chatInput, chatSettings, (l) => {
              lease = l;
            }),
            chatSettings,
          );
      const sessionSettings = this.writeSessionSettings(dir, own, chatSettings);
      // a path-limited box never holds the Claude login: the model route adds it outside the box
      if (bk || box) rmSync(join(dir, '.credentials.json'), { force: true });
      else await this.linkCredentials(dir, used, account.key);
      const chatInputFinal = guard ? { ...withSkills, env: input.env } : withSkills;
      const cmd = buildClaudeChatCommand(
        bk ? { ...chatInputFinal, agent: { ...chatInputFinal.agent, model: bk.model } } : chatInputFinal,
        bk ? this.noClaudeToken(this.liveFor(account)) : this.liveFor(account),
        {
          launchSettings: sessionSettings,
          agentsFile: join(own.dir, AGENTS_FILE),
          mcpFile: join(own.dir, 'mcp.json'),
          ...(instructionsFile ? { instructionsFile } : {}),
          ...(this.cliVersion ? { cliVersion: this.cliVersion } : {}),
        },
      );
      if (bk) Object.assign(cmd.env, bk.env);
      const parser = new ClaudeStreamParser();
      ownSession = () => parser.sessionId;
      const hooks = bk ? {} : this.sessionHooks(dir, parser, account, !box);
      if (box)
        // a working mention's git dir is bound writable for the commit: never a read-only folder of the box as well (GWP-86)
        return await this.spawnInAgentBox(
          workPolicy ? { ...chatInputFinal, readDirs: workPolicy.readDirs } : chatInputFinal,
          {
            cmd,
            dir,
            ownDir: own.dir,
            cwdMode: box,
            bk,
            parser,
            hooks,
            end,
            chat: true,
            // a path-limited mention keeps its rule; every other boxed chat by `agentBoxAomOnly`
            aomOnlyShell:
              box.kind === 'scope'
                ? input.work !== true
                : agentBoxAomOnly({
                    tools: input.agent.permissions.allowedTools,
                    chat: true,
                    work: input.work === true,
                    ceo: input.agent.roleKey === 'ceo',
                  }),
            serverTools: serverToolsFor(chatSettings),
          },
        );
      // Every chat or review on a linked worktree plants like a shift does (read-only ones too): shielded, and swept at the end.
      const shielded = await this.shielded(cmd, input.cwd, input.agent.isDevops === true);
      const releaseRepo = gitDirsOf(input.cwd).length ? holdSandboxRepo(gitDirsOf(input.cwd)) : undefined;
      return spawnSession({
        bin: shielded.bin,
        args: shielded.args,
        ...(shielded.wrapped ? { agentWrapped: true } : {}),
        cwd: input.cwd,
        env: cmd.env,
        inheritEnv: false,
        ...(cmd.stdin !== undefined ? { input: cmd.stdin } : {}),
        parseLine: (l) => parser.parseLine(l),
        usage: () =>
          bk
            ? stampBackendUsage(parser.usage(), { backend: bk.backend, model: bk.model, source: bk.source })
            : parser.usage(),
        nativeSubagentUsage: () =>
          input.subagents?.length ? readNativeSubagentUsage(dir, parser.sessionId) : [],
        logFile: input.logFile,
        exitError: () => (parser.resultError ? `claude result: ${parser.resultError}` : undefined),
        ...hooks,
        onExit: async (r: Parameters<NonNullable<typeof hooks.onExit>>[0]) => {
          try {
            await ('onExit' in hooks ? hooks.onExit?.(r) : undefined);
          } finally {
            releaseRepo?.();
            bk?.cleanup();
            if (guard) rmSync(guard.file, { force: true });
            end();
          }
        },
      });
    } catch (err) {
      end();
      throw err;
    }
  }

  /** GWP-600: why a woken CEO shift cannot get the read box here (the box itself, this computer's Claude credential), or null. */
  ceoReadBoxMissing(): string | null {
    if (realClaudeBlocked()) return 'Claude Code cannot start here';
    try {
      this.boxedBin();
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
    return this.boxMissing();
  }

  /**
   * GWP-600: the plan input of a woken CEO shift's read box: the outer level narrowed by `ceoRead` (no git credentials, no
   * tool folder, no card worktrees folder), the shift's scratch as the working folder, the batch's project clones read-only
   * (secret files masked by the box), the vaults read-only, `aom` and the shift's own credential folder. Pure.
   */
  ceoReadBoxPlanInput(
    input: Pick<ShiftStartInput, 'sandbox' | 'readDirs' | 'env' | 'cwd'>,
    o: { configDir: string; tmp: string; bin: string; root: string; aomReadPaths: string[] },
  ): BoxPlanInput {
    return {
      level: 'outer',
      requestDir: input.sandbox.scratch,
      configDir: o.configDir,
      tmp: o.tmp,
      aomReadPaths: o.aomReadPaths,
      claudeBin: o.bin,
      toolchainReadDirs: [],
      cloneDirs: [...new Set(input.readDirs ?? [])],
      ...(input.env.AOM_IPC_SOCKET ? { ipcSocket: input.env.AOM_IPC_SOCKET } : {}),
      outer: {
        devopsTools: join(o.root, 'devops-tools'),
        cardWorktrees: join(o.root, 'worktrees'),
        realHome: this.realHome(),
        ceoRead: true,
      },
    };
  }

  /**
   * GWP-600: a woken CEO shift in the runner's read box (docs/RUNNER.md "CEO read box"). The box is the boundary: read-only
   * binds, secret masks, and the model route (no web search) plus the IPC socket as the only way out; no extra host. A backend
   * model is not carried yet (it throws, and the caller starts today's restricted profile).
   */
  private async startCeoReadBox(
    input: ShiftStartInput,
    account: ReturnType<ClaudeCodeAdapter['account']>,
    bk: ReturnType<ClaudeCodeAdapter['backendSession']>,
  ): Promise<RuntimeSession> {
    if (bk) throw new Error('the read box does not carry a backend model yet');
    const bin = this.boxedBin();
    const missing = this.boxMissing();
    if (missing) throw new Error(missing);
    const cred = this.modelCredential(input.account);
    if (!cred) throw startFailure(START_FAILURE.apiKey, NEEDS_API_KEY);
    const agentDir = dirname(input.sandbox.home);
    const root = this.paths?.root ?? dirname(dirname(agentDir));
    const configDir = boxConfigDir(agentDir, 'outer', `ceo-${input.shiftId}`);
    const tmp = join(input.sandbox.tmp, `ceo-${input.shiftId}`);
    mkdirSync(tmp, { recursive: true, mode: 0o700 });
    mkdirSync(input.sandbox.scratch, { recursive: true, mode: 0o700 });
    const policyCtx = this.policy(input, input.sandbox.scratch, false);
    const settings = buildCeoReadBoxSettings(
      policyCtx,
      { ...input.sandbox, configDir },
      input.readDirs ?? [],
    );
    resetBoxConfigDir(configDir, {
      settings,
      mcp: { mcpServers: {} },
      instructions: input.instructionsMarkdown,
      ...(input.resumeSessionId ? { keepSession: input.resumeSessionId } : {}),
    });
    const home = join(configDir, 'home');
    mkdirSync(home, { recursive: true, mode: 0o700 });
    const planInput = this.ceoReadBoxPlanInput(input, {
      configDir,
      tmp,
      bin: bin.real,
      root,
      aomReadPaths: policyCtx.aomReadPaths,
    });
    const sb = boxSandbox(planInput);
    const darwin = this.platform() === 'darwin';
    const bound = new Set(darwin ? [] : boundDirsOf(sb));
    writeBoxSettings(
      configDir,
      withBoxWorkDirs(
        settings,
        darwin
          ? boxWorkDirs(planInput, existsSync, MAC_SYSTEM_READ)
          : boxWorkDirs(planInput, (p) => bound.has(p), systemRoBinds()),
      ),
    );
    // no web search, no extra host: the model route and the IPC socket only
    const mr = this.modelRoute('none', this.auditOf(input));
    const plan = modelProxyPlan(cred, mr.upstream, mr.opts);
    const cmd = buildClaudeCommand(
      {
        ...input,
        cwd: input.sandbox.scratch,
        sandbox: { ...input.sandbox, configDir, home, tmp },
        addDirs: [],
        readDirs: [],
      },
      this.noClaudeToken(this.liveFor(account)),
      {},
    );
    const parser = new ClaudeStreamParser();
    const common = {
      parseLine: (l: string) => parser.parseLine(l),
      usage: () => mr.ledger.usage(),
      authFailure: () => mr.ledger.authFailed,
      usageLimit: () => mr.ledger.usageLimit(),
      contextTokens: () => parser.contextTokens(),
      logFile: input.logFile,
      exitError: () => (parser.resultError ? `claude result: ${parser.resultError}` : undefined),
    };
    if (darwin) {
      const launch = await launchMacBox({
        profile: {
          level: 'outer',
          home: this.realHome(),
          // the clones' secret files are denied as the Linux box masks them (Bash reads them, not only the built-in tools)
          ...macCeoReadBoxReads(sb),
          writePaths: [sb.cwd, home, tmp, ...sb.writable],
          gitCredentials: false,
          ...(input.env.AOM_IPC_SOCKET ? { ipcSocket: input.env.AOM_IPC_SOCKET } : {}),
        },
        routes: [plan.route],
        allowedHosts: [],
        cmd: { bin: bin.real, args: cmd.args, env: cmd.env },
      });
      let releaseMacLogin = () => {};
      const macSession = spawnSession({
        bin: launch.command.bin,
        args: launch.command.args,
        cwd: sb.cwd,
        env: boxedModelEnv(launch.command.env, plan, launch.port, undefined, {}),
        inheritEnv: false,
        ...(cmd.stdin !== undefined ? { input: cmd.stdin } : {}),
        ...common,
        onExit: async () => {
          releaseMacLogin();
          rmSync(join(configDir, 'settings.json'), { force: true });
          await launch.cleanup();
        },
      });
      // the runner keeps a shared login fresh while the box runs (released in onExit)
      releaseMacLogin = this.holdLogin(cred, input.account);
      return macSession;
    }
    const env = boxedModelEnv(cmd.env, plan, BRIDGE_PORT, undefined, {});
    const launch = await (this.host.launch ?? launchInHarnessSandbox)({
      routes: [plan.route],
      cliHosts: [],
      extraHosts: [],
      ...(this.host.proxyTest ? { proxyTest: this.host.proxyTest } : {}),
      sandbox: sb,
      cmd: { bin: bin.real, args: cmd.args, env },
    });
    try {
      let releaseLogin = () => {};
      const session = spawnSession({
        bin: launch.command.bin,
        args: launch.command.args,
        cwd: sb.cwd,
        env: launch.command.env,
        inheritEnv: false,
        ...(cmd.stdin !== undefined ? { input: cmd.stdin } : {}),
        ...common,
        onExit: async () => {
          releaseLogin();
          rmSync(join(configDir, 'settings.json'), { force: true });
          await launch.cleanup();
        },
      });
      // the runner keeps a shared login fresh while the box runs (released in onExit)
      releaseLogin = this.holdLogin(cred, input.account);
      return session;
    } catch (err) {
      await launch.cleanup();
      throw err;
    }
  }

  /** The CEO's full-power turn (see `buildClaudeOwnerTurnCommand`). Needs no OS sandbox. */
  async startOwnerTurn(input: OwnerTurnInput): Promise<RuntimeSession> {
    if (realClaudeBlocked()) throw new RealClaudeBlockedError();
    // runner-bare-bin: the binary first, before any config dir or launch
    const bin = this.boxedBin();
    // quiet-approvals phase B (S12): a full-power turn runs in the outer box the runner builds (fail closed), with a private
    // config dir: the owner's own Claude setup (plugins, MCP servers, skills) is not mounted, only what Guildwise gives it
    const missing = this.boxMissing();
    if (missing)
      throw startFailure(
        START_FAILURE.privateSpace,
        `the safety box for a full-power turn cannot start on this computer: ${missing}`,
      );
    const cred = this.modelCredential();
    if (!cred) throw startFailure(START_FAILURE.apiKey, NEEDS_API_KEY);
    // An owner conversation keeps its config dir (the transcript) and the PATH of its working folder between turns; the
    // secrets (token, floor, guard, brief) stay in the per-turn dir.
    const keep = input.conversationDir ?? input.turnDir;
    const configDir = join(keep, 'config');
    // only the transcript being resumed survives the reset: settings, hooks, agents and instructions are rebuilt each turn
    resetBoxConfigDir(configDir, {
      settings: {},
      mcp: { mcpServers: {} },
      ...(input.resumeSessionId ? { keepSession: input.resumeSessionId } : {}),
    });
    const home = join(configDir, 'home');
    mkdirSync(home, { recursive: true, mode: 0o700 });
    // Rework 1 (REVIEW B2): the turn works in its own empty folder; never the real home. A folder the server names (its
    // cwd, its added folders) is mounted read-only, by its real location, only when not on the never-list.
    // The folder's path is stable (the transcript key) but its content is not: an earlier turn's .claude/, .mcp.json or
    // CLAUDE.md would load as project configuration, so it is emptied every turn.
    const work = join(keep, 'work');
    const tmp = join(input.turnDir, 'tmp');
    for (const d of [work, tmp]) {
      rmSync(d, { recursive: true, force: true });
      mkdirSync(d, { recursive: true, mode: 0o700 });
    }
    const root = this.paths?.root ?? dirname(dirname(input.turnDir));
    const nl = {
      home: this.realHome(),
      policyRoot: localPolicyDir(),
      worktrees: join(root, 'worktrees'),
      runnerRoot: root,
    };
    const named = [...new Set([input.cwd, ...(input.addDirs ?? [])])].filter(
      (p) => p && resolve(p) !== resolve(work),
    );
    // B1: the CEO turn's settings allow WebSearch; B2, S6: usage, login and limits from the ledger (replaces ownerHooks)
    const mr = this.modelRoute('web_search');
    const plan = modelProxyPlan(cred, mr.upstream, mr.opts);
    const base = buildClaudeOwnerTurnCommand(input, this.noClaudeToken(this.live), {});
    const ownEnvDir = sessionEnvDirOf(input.env.AOM_SHIFT_ENV_FILE, root);
    const aomRead = [
      input.turnDir,
      ...(ownEnvDir ? [ownEnvDir] : []),
      this.paths?.bin ?? join(root, 'bin'),
      ...selfCommand('aom')
        .slice(-1)
        .map((p) => dirname(p)),
    ];
    const outer = {
      devopsTools: join(root, 'devops-tools'),
      cardWorktrees: join(root, 'worktrees'),
      realHome: this.realHome(),
    };
    mkdirSync(join(root, 'devops-tools'), { recursive: true, mode: 0o700 });
    const parser = new ClaudeStreamParser();
    const hooks = this.ownerHooks(mr.ledger);
    const baseEnv: Record<string, string> = ownerBoxEnv(base.env, { configDir, home });
    // macOS (REVIEW S8): the same turn in the outer Seatbelt profile; Seatbelt checks resolved paths (no fd binds)
    if (this.platform() === 'darwin') {
      const readable: string[] = [];
      for (const p of named) {
        const r = openNamedFolder(p, nl, { fdPath: () => realpathSync(p) });
        if (r.ok) {
          readable.push(r.folder.real);
          r.folder.close();
        }
      }
      const sb = boxSandbox({
        level: 'outer',
        requestDir: work,
        configDir,
        tmp,
        aomReadPaths: aomRead,
        claudeBin: bin.real,
        toolchainReadDirs: [],
        cloneDirs: [],
        outer,
      });
      const launch = await launchMacBox({
        profile: {
          level: 'outer',
          home: this.realHome(),
          readPaths: [...sb.readonly, ...readable],
          writePaths: [work, home, tmp, ...sb.writable],
          ...(input.env.AOM_IPC_SOCKET ? { ipcSocket: input.env.AOM_IPC_SOCKET } : {}),
        },
        routes: [plan.route],
        allowedHosts: [...this.cfg.extraAllowedDomains],
        cmd: { bin: bin.real, args: base.args, env: baseEnv },
      });
      return spawnSession({
        bin: launch.command.bin,
        args: launch.command.args,
        cwd: work,
        env: { ...launch.command.env, ...boxedClaudeEnv(plan, launch.port) },
        inheritEnv: false,
        ...(base.stdin !== undefined ? { input: base.stdin } : {}),
        parseLine: (l) => parser.parseLine(l),
        usage: () => mr.ledger.usage(),
        logFile: input.logFile,
        exitError: () => (parser.resultError ? `claude result: ${parser.resultError}` : undefined),
        ...hooks,
        onExit: async (r) => {
          try {
            await hooks.onExit?.(r);
          } finally {
            await launch.cleanup();
          }
        },
      });
    }
    const opened: Array<{ fd: number; real: string; close(): void }> = [];
    for (const p of named) {
      const r = openNamedFolder(p, nl);
      if (r.ok) opened.push(r.folder);
      else process.stderr.write(`WARN full-power turn: ${r.reason}\n`);
    }
    const env: Record<string, string> = { ...baseEnv, ...boxedClaudeEnv(plan, BRIDGE_PORT) };
    let launch: Awaited<ReturnType<typeof launchInHarnessSandbox>>;
    try {
      launch = await launchInHarnessSandbox({
        routes: [plan.route],
        cliHosts: [],
        ...(this.host.proxyTest ? { proxyTest: this.host.proxyTest } : {}),
        extraHosts: this.cfg.extraAllowedDomains,
        sandbox: boxSandbox({
          level: 'outer',
          requestDir: work,
          configDir,
          tmp,
          aomReadPaths: aomRead,
          claudeBin: bin.real,
          toolchainReadDirs: [],
          cloneDirs: [],
          ...(input.env.AOM_IPC_SOCKET ? { ipcSocket: input.env.AOM_IPC_SOCKET } : {}),
          outer,
          fdBinds: opened.map((f, i) => ({ fdIndex: 3 + i, real: f.real, writable: false })),
        }),
        cmd: { bin: bin.real, args: base.args, env },
      });
    } catch (err) {
      for (const f of opened) f.close();
      throw err;
    }
    try {
      return spawnSession({
        bin: launch.command.bin,
        args: launch.command.args,
        cwd: work,
        env: launch.command.env,
        inheritEnv: false,
        ...(opened.length ? { extraFds: opened.map((f) => f.fd) } : {}),
        ...(base.stdin !== undefined ? { input: base.stdin } : {}),
        parseLine: (l) => parser.parseLine(l),
        usage: () => mr.ledger.usage(),
        logFile: input.logFile,
        exitError: () => (parser.resultError ? `claude result: ${parser.resultError}` : undefined),
        ...hooks,
        onExit: async (r) => {
          try {
            await hooks.onExit?.(r);
          } finally {
            await launch.cleanup();
          }
        },
      });
    } finally {
      // the child holds its own copies of the fds after spawn
      for (const f of opened) f.close();
    }
  }

  /**
   * Auth and usage-limit bookkeeping of a boxed turn on the Owner's own login. runner-bare-bin (S6): from the model proxy's
   * ledger only (an upstream 401 or 429, Anthropic's own usage), never from the box's stdout or stderr, which a command in the
   * box can write.
   */
  private ownerHooks(
    ledger: ModelLedger,
  ): Pick<Parameters<typeof spawnSession>[0], 'authFailure' | 'usageLimit' | 'onExit'> {
    return {
      authFailure: () => ledger.authFailed,
      usageLimit: () => ledger.usageLimit(),
      // the CEO's owner turn runs on the Owner's own login: the main account
      onExit: async ({ code }) => {
        const main = this.registry.main;
        const ok = code === 0 && ledger.usage().outputTokens > 0;
        // review S1: an upstream 401 marks the login expired only when the turn failed
        if (ledger.authFailed && code !== 0) main.auth.markExpired();
        else if (ok) main.auth.markOk();
        const limit = ledger.usageLimit();
        if (limit) main.usage.markLimited(limit.until);
        else if (ok) main.usage.markOk();
      },
    };
  }

  /**
   * The agent's mcp.json: `{ mcpServers: {} }` unless the project granted plugin servers AND the role has the
   * `mcp:<name>` permission for them (both are required). The full server configuration comes from this workstation's
   * plugins (it never travelled through the server) and is written readable by the runner user only. The BA's intake
   * chat keeps its configured Jira MCP file; granted servers are added to it. `dir` is the session's own folder (GWP-77).
   * `runnerServers` are the runner's own servers (the typed browser tool): added after the plugin servers, never in `used`.
   */
  writeMcpConfig(
    dir: string,
    allowedTools: readonly string[],
    granted: readonly string[] | undefined,
    base?: string,
    runnerServers?: Record<string, unknown>,
  ): PluginMcpServer[] {
    let doc: { mcpServers: Record<string, unknown> } = { mcpServers: {} };
    if (base) {
      try {
        const parsed = JSON.parse(readFileSync(base, 'utf8')) as { mcpServers?: Record<string, unknown> };
        doc = { ...parsed, mcpServers: { ...(parsed.mcpServers ?? {}) } };
      } catch {
        // an unreadable intake file: the chat then has no MCP server, as before
      }
    }
    const want = this.mcpWant(allowedTools, granted);
    if (want) Object.assign(doc.mcpServers, want.mcpServers);
    if (runnerServers) Object.assign(doc.mcpServers, runnerServers);
    const path = join(dir, 'mcp.json');
    writeFileSync(path, `${JSON.stringify(doc)}\n`, { mode: 0o600 });
    try {
      chmodSync(path, 0o600);
    } catch {
      // not supported on every platform
    }
    return want?.used ?? [];
  }

  private mcpWant(allowedTools: readonly string[], granted: readonly string[] | undefined) {
    return granted && granted.length > 0 ? mcpConfigFor(this.pluginServers(), granted, allowedTools) : null;
  }

  /** The plugin servers `writeMcpConfig` would write for this grant (no file is written). */
  grantedMcp(allowedTools: readonly string[], granted: readonly string[] | undefined): PluginMcpServer[] {
    return this.mcpWant(allowedTools, granted)?.used ?? [];
  }

  /** The environment a probe of an account (default main) runs with. */
  probeEnv(accountKey: string = MAIN_ACCOUNT): NodeJS.ProcessEnv {
    return this.account(accountKey).probeEnv();
  }

  /**
   * Checks that an account's login works (`claude auth status`, then one minimal `claude -p`, in that account's own
   * environment) and updates its auth state: `ok` flips an expired or never-completed login back, `expired` marks it
   * unusable. Called every few minutes while expired, when a credentials file changed, and before a session when the access
   * token is about to expire (that call also refreshes it). Nothing here prints a token.
   */
  async probeLogin(accountKey: string = MAIN_ACCOUNT): Promise<'ok' | 'expired' | 'unknown'> {
    if (realClaudeBlocked()) return 'unknown';
    const account = this.registry.get(accountKey);
    if (!account) return 'unknown';
    const r = await (
      (accountKey === MAIN_ACCOUNT ? this.host.probe : undefined) ??
      (() => probeClaudeLogin({ bin: this.cfg.bin, env: account.probeEnv() }))
    )();
    if (r === 'ok') account.auth.markOk();
    else if (r === 'expired') {
      // a config-dir account that holds no login at all was never signed in: `none`, not `expired`
      if (account.hasLogin()) account.auth.markExpired();
      else account.auth.markNone();
    }
    return r;
  }

  /**
   * Before a shift: is the account's login good? Nothing to check with a configured token or API key. With a shared login
   * the access token's expiry is read from the credentials file (no call); only when it is within `REFRESH_WINDOW_MS` (or
   * past) does one minimal probe run, under the account's lock and re-checked inside it (another shift may have refreshed it
   * meanwhile). The probe refreshes a token that can be refreshed and marks the account expired when it cannot.
   * Network trouble is `unknown`: the shift goes ahead and reports a login that does not work itself.
   */
  async checkLogin(accountKey: string = MAIN_ACCOUNT): Promise<'ok' | 'expired' | 'unknown'> {
    const account = this.registry.get(accountKey);
    if (realClaudeBlocked() || !account || !account.usesSharedLogin()) return 'ok';
    if (account.auth.state !== 'ok') return 'expired';
    return this.renewUnderLock(accountKey);
  }

  /**
   * The locked renewal `checkLogin` and the login keeper share: reads the access token's expiry from the sign-in file and,
   * only when it is within `REFRESH_WINDOW_MS` (or past), probes once under the account's lock, re-checked inside it
   * (another session may have renewed it meanwhile).
   */
  async renewUnderLock(accountKey: string = MAIN_ACCOUNT): Promise<'ok' | 'expired' | 'unknown'> {
    const account = this.registry.get(accountKey);
    if (realClaudeBlocked() || !account || !account.usesSharedLogin()) return 'ok';
    const src = account.canonicalFile();
    if (!src || !existsSync(src)) return 'ok';
    const now = () => this.nowDate().getTime();
    const nearExpiry = () => {
      const exp = loginExpiresAt(readCredentials(src));
      return exp > 0 && exp - now() < REFRESH_WINDOW_MS;
    };
    if (!nearExpiry()) return 'ok';
    const lock = account.main
      ? join(this.paths?.root ?? dirname(this.realHome()), 'claude-credentials.lock')
      : (account.credentialPaths(dirname(src))?.lock as string);
    return withLock(lock, async () => {
      if (!nearExpiry()) return 'ok' as const;
      return this.probeLogin(accountKey);
    });
  }

  private nowDate(): Date {
    return this.host.now?.() ?? new Date();
  }

  /**
   * While an account's usage limit is in force and its reset time has passed: one minimal call (cheapest model, one turn,
   * in that account's environment). Clean: the account is usable again. Still limited: the new reset time is read and the
   * pause extended (an hour when the text has none). Nothing readable (network): the state stays and the caller retries.
   */
  async probeUsage(accountKey: string = MAIN_ACCOUNT): Promise<UsageProbeResult['state']> {
    const account = this.registry.get(accountKey);
    const mon = account?.usage;
    if (!account || !mon || mon.state !== 'limited' || realClaudeBlocked()) return 'unknown';
    const r = await (
      (accountKey === MAIN_ACCOUNT ? this.host.usageProbe : undefined) ??
      (() =>
        probeClaudeUsage({
          bin: this.cfg.bin,
          env: account.probeEnv(),
          now: () => this.nowDate(),
          ...(this.host.zone ? { tz: this.host.zone } : {}),
        }))
    )();
    if (r.state === 'ok') mon.markOk();
    else if (r.state === 'limited') mon.markLimited(r.hit.until);
    return r.state;
  }

  /**
   * What the process session needs to notice a dead login and to hand back refreshed tokens. The account and its credential
   * paths are bound HERE, at session start, and never re-resolved: the write-back can only reach this account's own file.
   */
  private sessionHooks(
    configDir: string,
    parser: ClaudeStreamParser,
    account: ClaudeAccount,
    /** False for a path-limited box: its config dir never held the login, so nothing in it is copied back. */
    harvest = true,
  ): Pick<Parameters<typeof spawnSession>[0], 'authFailure' | 'usageLimit' | 'onExit'> {
    const paths = harvest && account.usesSharedLogin() ? account.credentialPaths(configDir) : undefined;
    // the main shared login: a session that ran across a sign-out hands its model login back nowhere (`login-copies.ts`);
    // a named account removed while the session ran hands back nothing at all, and its copy goes
    const gen = signOutGeneration('claude', account.key);
    const agentsRoot = this.paths?.agents;
    const registry = this.registry;
    const guard =
      paths && account.main && agentsRoot
        ? (): HarvestVerdict => {
            const why = harvestBlocked('claude', {
              mainFile: paths.canonical,
              agentsRoot,
              gen,
              home: configDir,
            });
            if (why === 'crossed') console.warn(`[claude-code] ${CROSSED_SIGN_OUT}`);
            return why !== undefined;
          }
        : paths && !account.main
          ? (): HarvestVerdict => {
              const why = harvestBlocked('claude', {
                mainFile: paths.canonical,
                agentsRoot: agentsRoot ?? '',
                account: account.key,
                gen,
                home: configDir,
                gone: () => registry.registered(account.key) === false,
              });
              if (why) console.warn(`[claude-code] ${ACCOUNT_REMOVED}`);
              return why ? 'all' : false;
            }
          : undefined;
    const home = resolve(configDir);
    return {
      authFailure: (stderr) => parser.authFailure || isAuthFailureText(stderr),
      usageLimit: (stderr) =>
        detectUsageLimit(parser.usageLimitText, this.nowDate(), this.host.zone) ??
        detectUsageLimit(stderr, this.nowDate(), this.host.zone),
      onExit: async ({ code, authFailed, usageLimit }) => {
        if (authFailed) account.auth.markExpired();
        else if (code === 0 && parser.usage().outputTokens > 0) account.auth.markOk();
        if (usageLimit) account.usage.markLimited(usageLimit.until);
        // a real session that worked proves the limit is gone: resume without waiting for the probe
        else if (code === 0 && parser.usage().outputTokens > 0) account.usage.markOk();
        if (paths) {
          // the account the copy came from at prepare (null: no copy was made, so its account is unknown)
          const origin = this.loginOrigins.get(home) ?? null;
          const r = await harvestAgentCredentials(paths, { ...(guard ? { guard } : {}), origin });
          if (r.account === 'different' || r.account === 'unknown')
            console.warn(
              `[claude-code] account ${account.key}: the login of this session is not that of the sign-in now there, which stays`,
            );
        }
      },
    };
  }

  /**
   * Credentials of the agent's config dir.
   * - No token configured (the account's own login is reused: the user's `~/.claude`, or the account's config dir): the agent
   *   gets a private COPY of that account's `.credentials.json` (it holds the plugin servers' OAuth tokens, `mcpOAuth`, too).
   *   A symlink let one agent's token refresh replace the file under the others and rotate the refresh token out from under
   *   them. The copy is made under the account's lock, after one refresh probe when the access token expires within 10
   *   minutes, and a newer login in the copy is written back after the session (`harvestAgentCredentials`).
   * - A token (`oauth` / `api_key`) is configured: the file is not shared. When servers are in use, a private copy with
   *   only the `mcpOAuth` entries of those servers is written (the model login is the token, so nothing else is
   *   needed); without servers there is no file.
   */
  async linkCredentials(
    configDir: string,
    servers: PluginMcpServer[] = [],
    accountKey: string = MAIN_ACCOUNT,
  ): Promise<void> {
    const account = this.account(accountKey);
    // plugin sign-ins of a token account come from the account's own dir (none for a pure token account)
    const src = account.main
      ? join(this.realHome(), '.claude', '.credentials.json')
      : account.canonicalFile();
    const dest = join(configDir, '.credentials.json');
    if (!account.usesSharedLogin()) {
      rmSync(dest, { force: true });
      if (servers.length === 0 || !src || !existsSync(src)) return;
      try {
        const all = JSON.parse(readFileSync(src, 'utf8')) as { mcpOAuth?: Record<string, unknown> };
        const keys = servers.map((s) => s.key);
        const mcpOAuth = Object.fromEntries(
          Object.entries(all.mcpOAuth ?? {}).filter(([k]) =>
            keys.some((key) => k === key || k.startsWith(`${key}|`)),
          ),
        );
        if (Object.keys(mcpOAuth).length > 0)
          writeFileSync(dest, `${JSON.stringify({ mcpOAuth })}\n`, { mode: 0o600 });
      } catch {
        // unreadable credentials: the servers start unauthenticated and fail, which the agent reports
      }
      return;
    }
    const paths = account.credentialPaths(configDir);
    const agentsRoot = this.paths?.agents;
    // the main login signed out (in a terminal): no agent keeps a copy of it, before this session starts
    if (account.main && paths && agentsRoot && mainSignedOut('claude', paths.canonical))
      await dropSignedOutCopies('claude', {
        mainFile: paths.canonical,
        locks: [paths.lock],
        agentsRoot,
        log: (m: string) => console.warn(`[claude-code] ${m}`),
      });
    if (!paths || !existsSync(paths.canonical)) {
      rmSync(dest, { force: true });
      return;
    }
    const home = resolve(configDir);
    this.loginOrigins.delete(home);
    const registry = this.registry;
    try {
      await prepareAgentCredentials(paths, {
        refresh: async () => {
          await this.probeLogin(account.key);
        },
        onCopied: (doc) => {
          // where this copy came from: its harvest hands a login back only into the same account's sign-in
          this.loginOrigins.set(home, loginOrigin(doc, paths.profile));
          if (account.main && !mainSignedOut('claude', paths.canonical)) noteMainSignedIn('claude');
          setCopyGeneration(configDir, signOutGeneration('claude', account.key));
        },
        // a named account removed while this start waited for its lock: no copy is made
        ...(account.main ? {} : { allowed: () => registry.registered(account.key) !== false }),
      });
    } catch {
      // unreadable or unwritable credentials: the session reports a login that does not work
    }
  }
}

/** Private temp dirs of every other agent on this runner (they live under /tmp, outside the denied data dir). */
function otherAgentTmps(paths: RunnerPaths, ownAgentDir: string): string[] {
  const agentsDir = dirname(ownAgentDir);
  if (!existsSync(agentsDir)) return [];
  return readdirSync(agentsDir)
    .filter((id) => join(agentsDir, id) !== ownAgentDir)
    .map((id) => agentTmpDir(paths, id));
}
