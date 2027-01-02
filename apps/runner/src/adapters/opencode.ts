import { randomBytes } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  type Stats,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  type AgentPermissions,
  type DevopsWork,
  devopsGuaranteeProblem,
  devopsMacRuntimeText,
  devopsUnboxedProblem,
  devopsWorkProblem,
  isDevopsRole,
  isPathLimitedEdit,
  OPENCODE_RUNTIME,
  type ReportedModel,
  type RuntimeEnvironment,
  runtimeRoleProblem,
} from '@aom/shared';
import { execa } from 'execa';
import { boxConfigDir, KEEP_NOTHING, type KeepRule, resetBoxDir, roOverlay } from '../box/config-dir.ts';
import {
  type BoxDockerGate,
  boxGrantLines,
  devopsBoxProbe,
  devopsGrantExtraDeny,
  devopsGuardConfig,
  devopsGuardShellProbe,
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
import { impliedHosts, sshThroughProxy } from '../box/egress-allow.ts';
import type { GrantContext } from '../box/folder-check.ts';
import { GUARDED_MARKER, writeDevopsGuardShell } from '../box/guard-shell.ts';
import {
  type HarnessBoxCli,
  harnessDevopsWork,
  launchHarnessDevopsBox,
  modelRouteProblem,
  modelRouteRefusal,
} from '../box/harness-devops-box.ts';
import {
  type BoxPlanInput,
  boxSandbox,
  MODEL_UPSTREAM,
  type ModelCredential,
  type ModelProxyPlan,
  modelProxyPlan,
  PROVIDER_UPSTREAMS,
} from '../box/launch.ts';
import { launchMacScopedBox, macHiddenReads } from '../box/macos-launch.ts';
import { boxAuditOf, ledgerAuditOptions } from '../box/model-audit.ts';
import { type LedgerDialect, ModelLedger } from '../box/model-ledger.ts';
import { leaseSkills, type SkillLease } from '../capabilities/live-skills.ts';
import type { OpencodeRuntimeConfig } from '../config.ts';
import type { GuardConfig } from '../devops/guard.ts';
import type { ProviderConfig, ProviderStore } from '../direct/store.ts';
import { holdWriters } from '../git/pushable-tips.ts';
import type { RunnerPaths } from '../paths.ts';
import { policyDir as localPolicyDir } from '../policy/store.ts';
import type { ProbeDirs, probeAgentBoxWrites } from '../sandbox/agent-box-probe.ts';
import type { BoxWriteCheck, WriteCheckQueue } from '../sandbox/box-write-check.ts';
import type { EgressRoute } from '../sandbox/egress-proxy.ts';
import {
  GUARD_REAL_SHELL_IN_BOX,
  harnessMounts,
  realShellPath,
  systemRoBinds,
} from '../sandbox/harness-sandbox.ts';
import {
  harnessWriteScope,
  type PathLimitedEnforcement,
  pathLimitedEnforcement,
  withWriteScope,
} from '../sandbox/path-limited.ts';
import { runtimeWriteCheck } from '../sandbox/runtime-write-check.ts';
import { agentTmpRoot, DOTNET_SHM_DIR, usablePnpmLockDirs, userNugetPackages } from '../sandbox/sandbox.ts';
import type { WriteScope } from '../sandbox/write-scope.ts';
import { selfCommand } from '../shims.ts';
import { accountHome, toolchainsRoot } from '../toolchain/user-install.ts';
import { lookupBin } from './bin-lookup.ts';
import { ceoReadBoxFallback, harnessReadBoxMissing, isCeoReadBoxShift, warnReadBox } from './ceo-read-box.ts';
import { agentEnv, scopedVaultHidden, toolchainReadPaths } from './claude-policy.ts';
import {
  AOM_SESSIONS_DIR,
  type OwnSessionDir,
  openSessionDir,
  writeFileAtomic,
} from './claude-session-settings.ts';
import { findBinary, gitCommonDirs } from './codex.ts';
import { deniedShellPrefixes } from './denied-shell.ts';
import { harnessBoxFor, probeHarnessBox } from './harness-box.ts';
import { harnessCeoProfile, isCeoSession } from './harness-ceo.ts';
import {
  BRIDGE_PORT,
  devopsBoxPrivateEndpoints,
  type HarnessLaunch,
  harnessTestServices,
  installDirsOf,
  type LaunchedHarness,
  launchInHarnessSandbox,
  SHELL_DOMAINS,
} from './harness-session.ts';
import { OpencodeStreamParser, opencodeUsageLimit } from './opencode-stream-parser.ts';
import { spawnSession } from './process-session.ts';
import { START_FAILURE, startFailure } from './start-failure.ts';
import type {
  ChatStartInput,
  RuntimeAdapter,
  RuntimeCapabilities,
  RuntimeSession,
  ShiftStartInput,
} from './types.ts';

/**
 * The opencode runtime (docs/RUNNER.md, "opencode runtime"). Verified against opencode 1.19.4 (npm `opencode-ai`, 2026-10-24) by
 * running the real binary against a fake OpenAI-compatible API; the facts used are:
 * - `opencode run --format json -m <provider>/<model> [-s <session id>]` reads the prompt from stdin when there is no message and
 *   prints one JSON event per line (`opencode-stream-parser.ts`).
 * - Everything the runner decides travels in the environment, so no file of the owner or the repository can loosen it:
 *   `OPENCODE_CONFIG_CONTENT` (inline config, the highest-priority layer: providers, permissions, instructions),
 *   `OPENCODE_DISABLE_PROJECT_CONFIG` (a repository's `opencode.json`, `.opencode/` and AGENTS.md are not read; the repository's
 *   AGENTS.md is added by path), `OPENCODE_DISABLE_CLAUDE_CODE`, `OPENCODE_DISABLE_EXTERNAL_SKILLS`, `OPENCODE_DISABLE_MODELS_FETCH`,
 *   `OPENCODE_DISABLE_AUTOUPDATE`, `OPENCODE_PURE` (no plugins), and the XDG folders: the config and cache folders are the
 *   session's own (GWP-719: opencode imports the tool files of every config folder it reads), the data folder (the session
 *   store, for resume) and state folder are shared by the agent's sessions. `$HOME/.opencode`, `data/opencode/auth.json` and
 *   `data/opencode/bin` are the runner's and read-only in the box; snapshots are off.
 * - Permissions are rules per tool, the last matching rule wins: `bash: {"*": "deny", "aom *": "allow"}` is the shell of a role
 *   without one. Its own `opencode` provider (hosted free models) is not enabled: `enabled_providers` lists only the keys held here.
 * - The keys never enter the sandbox. Each provider's `baseURL` is a route on the runner's egress proxy
 *   (`http://127.0.0.1:3128/<provider>`) with a dummy key; the proxy adds the real key to the request.
 * - Global instructions are the session's own `AGENTS.md` (named in `instructions`), user skills
 *   `<XDG_CONFIG_HOME>/opencode/skills/<name>/SKILL.md` in the session's own config folder.
 */
export const OPENCODE_VERIFIED_VERSION = '1.19.4';
export const OPENCODE_MIN_VERSION: readonly [number, number, number] = [1, 19, 4];

type OpencodeConfig = OpencodeRuntimeConfig & { bin: string };
type SandboxInfo = Pick<ShiftStartInput['sandbox'], 'home' | 'configDir' | 'scratch' | 'tmp' | 'cacheRoot'>;

export function detectOpencode(
  cfg: OpencodeRuntimeConfig | undefined,
  opts: { platform?: NodeJS.Platform; pathVar?: string; home?: string; blocked?: boolean } = {},
): string | undefined {
  if (cfg?.enabled === false) return undefined;
  const platform = opts.platform ?? process.platform;
  if (platform !== 'linux' && platform !== 'darwin') return undefined;
  if (opts.blocked && !cfg?.bin) return undefined;
  return findBinary(cfg?.bin ?? 'opencode', opts.pathVar, opts.home);
}

/**
 * The agent's private opencode root: `agents/<id>/opencode`. Its `data` (the session store `opencode.db`, so a session can
 * be resumed) and `state` folders are shared by the agent's sessions; the config and cache folders are per session
 * ({@link opencodeSessionDirs}).
 */
export const opencodeHomeOf = (sandbox: Pick<SandboxInfo, 'configDir'>): string =>
  join(dirname(sandbox.configDir), 'opencode');

/**
 * GWP-719: the session's own XDG config and cache folders, inside its own session folder. opencode imports the tool files of
 * every config folder it reads (whatever `OPENCODE_PURE` says) and runs the binaries of its cache `bin`, so no other session
 * of the agent may write them: only this session's box binds `xdg` writable, the folder of all sessions stays read-only.
 */
export function opencodeSessionDirs(ownDir: string): {
  xdg: string;
  configHome: string;
  confDir: string;
  cacheHome: string;
} {
  const xdg = join(ownDir, 'xdg');
  return {
    xdg,
    configHome: join(xdg, 'config'),
    confDir: join(xdg, 'config', 'opencode'),
    cacheHome: join(xdg, 'cache'),
  };
}

/**
 * GWP-719: the config folders opencode 1.19.4 reads for an environment (`config/paths.ts`): the global folder
 * (`$XDG_CONFIG_HOME/opencode`, else `$HOME/.config/opencode`), `$HOME/.opencode` (always; `OPENCODE_TEST_HOME` moves it) and
 * `OPENCODE_CONFIG_DIR` when set. The project's `.opencode` folders are off (`OPENCODE_DISABLE_PROJECT_CONFIG`).
 */
export function opencodeConfigDirs(env: Record<string, string | undefined>): string[] {
  const home = env.HOME ?? '';
  const global = env.XDG_CONFIG_HOME
    ? join(env.XDG_CONFIG_HOME, 'opencode')
    : join(home, '.config', 'opencode');
  return [
    global,
    join(env.OPENCODE_TEST_HOME ?? home, '.opencode'),
    ...(env.OPENCODE_CONFIG_DIR ? [env.OPENCODE_CONFIG_DIR] : []),
  ];
}

/** GWP-719: opencode's sign-in file, written by the runner: no entry (the keys stay in the proxy; no well-known remote config). */
export const OPENCODE_AUTH_STANDIN = '{}\n';

/** GWP-719: the runner-owned paths of the agent's opencode home, read-only in every normal session's box. */
export function opencodeRunnerOwned(
  ohome: string,
  home: string,
): { dotOpencode: string; auth: string; dataBin: string } {
  return {
    dotOpencode: join(home, '.opencode'),
    auth: join(ohome, 'data', 'opencode', 'auth.json'),
    dataBin: join(ohome, 'data', 'opencode', 'bin'),
  };
}

const lstatOf = (p: string): Stats | undefined => {
  try {
    return lstatSync(p);
  } catch {
    return undefined;
  }
};

/**
 * The folders between the writable opencode home and the read-only `auth.json` and `bin`. They are bound (writable) in
 * every box so that each is a mount point: Linux refuses to rename a mount point, so a session cannot move one aside and
 * recreate `auth.json` or `bin` at the same path, writable, where another session reads them.
 */
export const opencodeRunnerOwnedParents = (ohome: string): string[] => [
  join(ohome, 'data'),
  join(ohome, 'data', 'opencode'),
];

/** A folder the runner owns that is a mount point in live boxes: a link or a non-folder is replaced, a folder kept as it is. */
function ensureRunnerDir(dir: string): void {
  const st = lstatOf(dir);
  if (st && !st.isDirectory()) rmSync(dir, { recursive: true, force: true });
  if (!st || !st.isDirectory()) mkdirSync(dir, { recursive: true, mode: 0o700 });
}

/** A file the runner owns that is a mount point in live boxes: written in place (never renamed), a link or non-file replaced. */
function ensureRunnerFile(file: string, content: string): void {
  const st = lstatOf(file);
  if (st && !st.isFile()) rmSync(file, { recursive: true, force: true });
  if (st?.isFile() && readFileSync(file, 'utf8') === content) return;
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, content, { mode: 0o600 });
}

/**
 * GWP-719 (replaces GWP-710's start reset): readies the agent's shared opencode home before a normal session starts.
 * - The legacy shared `<ohome>/config` and `<ohome>/cache` go whole: every session now has its own
 *   ({@link opencodeSessionDirs}), and nothing an earlier session left there (tools, plugins, commands, agents, modes, config
 *   and package files, `node_modules`, binaries) is read again.
 * - `<ohome>/data/opencode/snapshot` goes: snapshots are off (`snapshot: false`), and opencode runs git in those repositories.
 * - `$HOME/.opencode` (a config folder opencode always reads) holds only the runner's `.gitignore`, `data/opencode/bin`
 *   (where opencode looks up the tools it runs itself, such as ripgrep) is empty and `data/opencode/auth.json` (a well-known
 *   entry there adds a remote config layer) is `{}`. All three are read-only in every box, so they are mount points in live
 *   boxes: they are emptied and written in place, never removed or renamed (a link is replaced and never followed).
 * Fully synchronous and called before any `await` in `run()`: two starts in the runner process cannot interleave, so no lock
 * is needed. Put a per-home lock in front of it before adding an `await` ahead of it.
 */
export function prepareOpencodeHome(ohome: string, home: string): void {
  rmSync(join(ohome, 'config'), { recursive: true, force: true });
  rmSync(join(ohome, 'cache'), { recursive: true, force: true });
  rmSync(join(ohome, 'data', 'opencode', 'snapshot'), { recursive: true, force: true });
  const own = opencodeRunnerOwned(ohome, home);
  // the parents are mount points in live boxes too: a link there is replaced, never followed
  for (const dir of opencodeRunnerOwnedParents(ohome)) ensureRunnerDir(dir);
  ensureRunnerDir(own.dataBin);
  resetBoxDir(own.dataBin, KEEP_NOTHING);
  ensureRunnerFile(own.auth, OPENCODE_AUTH_STANDIN);
  ensureRunnerDir(own.dotOpencode);
  resetBoxDir(own.dotOpencode, (rel, isFile) => isFile && rel.length === 1 && rel[0] === '.gitignore');
  ensureRunnerFile(join(own.dotOpencode, '.gitignore'), OPENCODE_CONFIG_GITIGNORE);
}

export const opencodeInstallDirs = (bin: string): string[] =>
  installDirsOf(bin, ['opencode-ai'], realpathSync);

// ------------------------------------------------------------------------------------------------ providers

/** The providers opencode can be given: the keys of the direct-model store, by the id the store uses. */
export const OPENCODE_PROVIDERS = ['anthropic', 'openai', 'google', 'openai-compatible'] as const;

/** A key the proxy adds is never in the sandbox; this stands in for it where opencode insists on one. */
export const DUMMY_KEY = 'aom-key-is-added-by-the-runner';
const routePrefix = (id: string): string => (id === 'openai-compatible' ? '/compat' : `/${id}`);

/** The egress route that carries one provider's calls, with the real key in its headers. */
export function opencodeRoute(p: ProviderConfig): EgressRoute | undefined {
  const key = p.apiKey;
  switch (p.id) {
    case 'anthropic':
      return {
        prefix: routePrefix(p.id),
        upstream: 'https://api.anthropic.com',
        headers: key ? { 'x-api-key': key } : {},
      };
    case 'openai':
      return {
        prefix: routePrefix(p.id),
        upstream: 'https://api.openai.com',
        headers: key ? { authorization: `Bearer ${key}` } : {},
      };
    case 'google':
      return {
        prefix: routePrefix(p.id),
        upstream: 'https://generativelanguage.googleapis.com',
        headers: key ? { 'x-goog-api-key': key } : {},
      };
    case 'openai-compatible': {
      if (!p.baseUrl) return undefined;
      return {
        prefix: routePrefix(p.id),
        upstream: p.baseUrl,
        headers: key ? { authorization: `Bearer ${key}` } : {},
        // the owner entered this endpoint (Ollama on this machine, a LAN server): only this route may reach it. An
        // organization's endpoint was chosen by an org admin: https to a public address, or a private-endpoint entry only.
        allowPrivateUpstream: p.source !== 'org',
        ...(p.source === 'org' ? { orgSourced: true } : {}),
      };
    }
    default:
      return undefined;
  }
}

/** The inline `provider` section for the providers held here: every `baseURL` is a route on the proxy, every key a stand-in. */
export function opencodeProviderConfig(
  providers: readonly ProviderConfig[],
  o: { port?: number; apiKey?: string } = {},
): Record<string, unknown> {
  const base = `http://127.0.0.1:${o.port ?? BRIDGE_PORT}`;
  const standIn = o.apiKey ?? DUMMY_KEY;
  const out: Record<string, unknown> = {};
  for (const p of providers) {
    if (p.id === 'anthropic')
      out.anthropic = { options: { baseURL: `${base}${routePrefix(p.id)}/v1`, apiKey: standIn } };
    else if (p.id === 'openai')
      out.openai = { options: { baseURL: `${base}${routePrefix(p.id)}/v1`, apiKey: standIn } };
    else if (p.id === 'google')
      out.google = { options: { baseURL: `${base}${routePrefix(p.id)}/v1beta`, apiKey: standIn } };
    else if (p.id === 'openai-compatible' && p.baseUrl)
      out['openai-compatible'] = {
        npm: '@ai-sdk/openai-compatible',
        name: 'OpenAI-compatible endpoint',
        options: { baseURL: `${base}${routePrefix(p.id)}`, apiKey: standIn },
        models: Object.fromEntries(p.models.map((m) => [m, { name: m }])),
      };
  }
  return out;
}

/**
 * GWP-564: the credential a DevOps box's model proxy carries for the agent's provider (the same `modelProxyPlan` as Claude
 * Code's: an Anthropic key is its `api_key` kind, unchanged), the ledger dialect of its wire format, or why it cannot.
 * `upstream` (a test hook) replaces the vendor API or the endpoint before the plan is built, never after.
 */
export function opencodeModelCredential(
  p: ProviderConfig,
  model: string,
  upstream?: string,
): { cred: ModelCredential; upstream?: string; dialect: LedgerDialect } | { problem: string } {
  const source = p.source === 'org' ? 'org' : 'workstation';
  switch (p.id) {
    case 'anthropic':
      if (!p.apiKey) return { problem: 'anthropic has no key here' };
      return {
        cred: { kind: 'api_key', apiKey: p.apiKey },
        ...(upstream ? { upstream } : {}),
        dialect: 'anthropic',
      };
    case 'openai':
    case 'google':
      if (!p.apiKey) return { problem: `${p.id} has no key here` };
      return {
        cred: {
          kind: 'provider',
          provider: p.id,
          apiKey: p.apiKey,
          baseUrl: upstream ?? PROVIDER_UPSTREAMS[p.id],
          model,
          source,
        },
        dialect: p.id === 'openai' ? 'openai-responses' : 'gemini',
      };
    case 'openai-compatible': {
      const baseUrl = upstream ?? p.baseUrl;
      if (!baseUrl) return { problem: 'the OpenAI-compatible endpoint has no address' };
      return {
        cred: {
          kind: 'provider',
          provider: 'openai-compatible',
          ...(p.apiKey ? { apiKey: p.apiKey } : {}),
          baseUrl,
          model,
          source,
        },
        dialect: 'openai-chat',
      };
    }
    default:
      return { problem: `${String(p.id)} cannot be carried by the Guildwise app's audited model route` };
  }
}

/**
 * GWP-564: the inline `provider` section of a DevOps box: the one provider of its model, whose `baseURL` is the plan's
 * route and whose key is the plan's per-session bearer (never the real key, never the stand-in).
 */
export function opencodeBoxProviderConfig(p: ProviderConfig, plan: ModelProxyPlan): Record<string, unknown> {
  const base = `http://127.0.0.1:${BRIDGE_PORT}${plan.route.prefix}`;
  const suffix = p.id === 'google' ? '/v1beta' : p.id === 'openai-compatible' ? '' : '/v1';
  const options = { baseURL: `${base}${suffix}`, apiKey: plan.bearer };
  if (p.id !== 'openai-compatible') return { [p.id]: { options } };
  return {
    'openai-compatible': {
      npm: '@ai-sdk/openai-compatible',
      name: 'OpenAI-compatible endpoint',
      options,
      models: Object.fromEntries(p.models.map((m) => [m, { name: m }])),
    },
  };
}

/** GWP-564: the refusal of a DevOps box whose audited model route cannot be set up (it never runs without it). */
export function opencodeModelRouteRefusal(provider: string, why: string): Error {
  return modelRouteRefusal(provider, why);
}

// ------------------------------------------------------------------------------------------------ permissions

export interface OpencodePermissionInput {
  perms: Pick<AgentPermissions, 'allowedTools' | 'deniedShellPatterns'>;
  roleKey: string;
  /** A chat: it reads and talks, its shell is `aom` only. */
  chat: boolean;
  /**
   * The read-only folders of the session (reference repositories, vault clones, a CEO read box's project clones), which
   * opencode may read outside its working folder. Absent or empty: every outside path refused.
   */
  readDirs?: string[];
  /** Paths inside `readDirs` the session must not read (a card shift's scoped vault: `scopedVaultHidden`). */
  hiddenReads?: string[];
}

/**
 * GWP-625/651: opencode's `external_directory` rule. With read folders: everything outside the working folder refused, then
 * each read folder (and everything under it) allowed, then the paths of those folders the session must not read (a card
 * shift's other vault projects and the vault's `.git`) refused again; the last matching rule wins. Without read folders:
 * `'deny'`, exactly as before. The box mounts the folders read-only with secret files masked, so this opens reads only.
 */
export function opencodeExternalDirectory(
  readDirs: readonly string[] = [],
  hidden: readonly string[] = [],
): 'deny' | Record<string, 'allow' | 'deny'> {
  if (!readDirs.length) return 'deny';
  const rules: Record<string, 'allow' | 'deny'> = { '*': 'deny' };
  for (const d of readDirs) {
    rules[d] = 'allow';
    rules[`${d}/*`] = 'allow';
  }
  for (const h of hidden) {
    // a key set before keeps its place: remove it first so the deny comes after the allows
    delete rules[h];
    delete rules[`${h}/*`];
    rules[h] = 'deny';
    rules[`${h}/*`] = 'deny';
  }
  return rules;
}

/**
 * The `permission` section. The last rule that matches wins, so the order is: everything, then the exceptions.
 * - the shell: free for a role with `shell`; `aom ...` only for a role without one and for every chat; the role's denied command
 *   prefixes (`git push`, ...) refused in both;
 * - `edit` (write, edit, patch): only for a role with `edit` and not in a chat;
 * - `webfetch`: only with `web`; web search and code search are never offered (they go to a service of the CLI's vendor);
 * - an access outside the working folder: refused, except reads of the session's read folders (the box mounts them
 *   read-only with secret files masked);
 * - a repeated-call loop, a question to a person: refused, nobody is there to answer.
 */
export function opencodePermission(i: OpencodePermissionInput): Record<string, unknown> {
  const tools = i.perms.allowedTools;
  const aomOnly = !tools.includes('shell') || i.chat;
  const bash: Record<string, string> = aomOnly
    ? { '*': 'deny', aom: 'allow', 'aom *': 'allow' }
    : { '*': 'allow' };
  for (const prefix of deniedShellPrefixes(i.perms, i.roleKey)) {
    bash[prefix] = 'deny';
    bash[`${prefix} *`] = 'deny';
  }
  return {
    bash,
    edit: tools.includes('edit') && !i.chat ? 'allow' : 'deny',
    webfetch: tools.includes('web') ? 'allow' : 'deny',
    websearch: 'deny',
    codesearch: 'deny',
    external_directory: opencodeExternalDirectory(i.readDirs, i.hiddenReads),
    doom_loop: 'deny',
    question: 'deny',
  };
}

// ------------------------------------------------------------------------------------------------ command

export interface OpencodeCommandInput {
  prompt: string;
  model: string;
  resumeSessionId?: string;
  sessionEnv: Record<string, string>;
  /** The inline config (`OPENCODE_CONFIG_CONTENT`). */
  configContent: Record<string, unknown>;
  ohome: string;
  /**
   * `XDG_CONFIG_HOME`: the session's own folder (GWP-719), the runner's read-only folder in the DevOps box (GWP-654); absent:
   * `<ohome>/config`.
   */
  configHome?: string;
  /** GWP-719: `XDG_CACHE_HOME`, the session's own folder (absent: `<ohome>/cache`). */
  cacheHome?: string;
}

/** An opencode session id: `ses_` and letters and digits. */
const OPENCODE_SESSION_ID = /^ses_[A-Za-z0-9]{10,40}$/;

/** The exact argv/env of an `opencode run` session (docs/RUNNER.md). The prompt is on stdin. Pure; unit tested. */
export function buildOpencodeCommand(
  i: OpencodeCommandInput,
  cfg: Pick<OpencodeConfig, 'bin'>,
  parent: NodeJS.ProcessEnv = process.env,
): { bin: string; args: string[]; env: Record<string, string>; stdin: string } {
  const args = ['run', '--format', 'json', `--model=${i.model}`];
  if (i.resumeSessionId && OPENCODE_SESSION_ID.test(i.resumeSessionId))
    args.push('--session', i.resumeSessionId);
  const env = agentEnv(i.sessionEnv, {}, parent, {
    XDG_CONFIG_HOME: i.configHome ?? join(i.ohome, 'config'),
    XDG_DATA_HOME: join(i.ohome, 'data'),
    XDG_CACHE_HOME: i.cacheHome ?? join(i.ohome, 'cache'),
    XDG_STATE_HOME: join(i.ohome, 'state'),
    OPENCODE_CONFIG_CONTENT: JSON.stringify(i.configContent),
    OPENCODE_DISABLE_PROJECT_CONFIG: '1',
    OPENCODE_DISABLE_CLAUDE_CODE: '1',
    OPENCODE_DISABLE_EXTERNAL_SKILLS: '1',
    OPENCODE_DISABLE_MODELS_FETCH: '1',
    OPENCODE_DISABLE_AUTOUPDATE: '1',
    OPENCODE_DISABLE_LSP_DOWNLOAD: '1',
    OPENCODE_DISABLE_DEFAULT_PLUGINS: '1',
    OPENCODE_PURE: '1',
    NO_COLOR: '1',
  });
  return { bin: cfg.bin, args, env, stdin: i.prompt };
}

// ------------------------------------------------------------------------------------------------ DevOps safety box

/** opencode's data folder inside a box config dir (`XDG_DATA_HOME/opencode`). */
const OPENCODE_DATA = ['opencode', 'data', 'opencode'];
/** The session store opencode resumes from: its database (and the database's journal files). */
const OPENCODE_SESSION_DB = /^opencode\.db(-wal|-shm)?$/;

/**
 * GWP-654: what of a DevOps box's config dir survives a start on opencode: only the session store (`opencode.db` and its
 * journal, or an older `storage/` tree) when a session is resumed. Never `bin/` (tools opencode runs), `snapshot/` or
 * `repos/` (git repos opencode runs git in), plugins, tools, sign-in files, or anything under the config, cache or state
 * folders or the box home.
 */
export function opencodeBoxKeepState(resume?: string): KeepRule {
  if (!resume || !OPENCODE_SESSION_ID.test(resume)) return KEEP_NOTHING;
  const underData = (rel: readonly string[]) => OPENCODE_DATA.every((x, n) => rel[n] === x);
  return (rel, isFile) => {
    if (rel.length <= OPENCODE_DATA.length)
      return !isFile && OPENCODE_DATA.slice(0, rel.length).every((x, n) => rel[n] === x);
    if (!underData(rel)) return false;
    const name = rel[OPENCODE_DATA.length] as string;
    if (name === 'storage') return isFile ? rel.length > OPENCODE_DATA.length + 1 : true;
    return isFile && rel.length === OPENCODE_DATA.length + 1 && OPENCODE_SESSION_DB.test(name);
  };
}

/**
 * GWP-654: the keys of the box's inline config (the highest layer the runner controls) that close what could make opencode
 * run a command of its own. Each key is checked against opencode's config schema. `shell` (the bash tool's shell is the box's
 * bash, the guard shell where the box has one), `formatter: false`, `lsp: false` and `snapshot: false` (no snapshot git
 * repos) hold whatever a lower layer says. `mcp: {}` and `plugin: []` remove nothing from a lower layer (GWP-719: opencode
 * merges the layers deeply and adds the plugin lists up): the box has no MCP server or plugin because its lower layers are
 * empty at every start (the runner's read-only global config folder, the reset box home and data folder, no `auth.json`) and
 * because of `OPENCODE_PURE`.
 */
export function opencodeBoxPins(shell: string): Record<string, unknown> {
  return { shell, mcp: {}, formatter: false, lsp: false, plugin: [], snapshot: false };
}

/**
 * GWP-654: the `.gitignore` opencode writes in its global config folder at its start when the file is not there (its own
 * content, one name per line). The runner writes it into the box's read-only config folder first: opencode stops when it
 * cannot write it.
 */
export const OPENCODE_CONFIG_GITIGNORE = [
  'node_modules',
  'package.json',
  'package-lock.json',
  'bun.lock',
  '.gitignore',
].join('\n');

type DevopsShiftInput = Pick<ShiftStartInput, 'kind' | 'boxRequestId' | 'devopsBox' | 'devopsGuard'>;

/** GWP-519: the DevOps work a shift start asks of opencode; `unboxed`: a DevOps shift with no box request. */
export function opencodeDevopsWork(input: DevopsShiftInput): DevopsWork | 'unboxed' {
  return harnessDevopsWork(input);
}

/**
 * GWP-443/519: why a DevOps shift cannot run on opencode as asked, naming the guarantee, or null. The inner box (a request
 * with `boxRequestId` and `devopsBox`) and the outer box (approved work, with the runner's guard shell in front of the box's
 * bash, where it can run here: `env.guardShellMissing`) run; a read-only scan runs in the inner box with the guard shell
 * holding the scan allowlist (where the guard shell can run here); release prep runs in the outer box narrowed for it
 * (GWP-566: `releasePrepBox`, no grants, credentials, tool folder or Docker) with the guard shell. The
 * same rule the runner applies before it holds anything (devopsWorkProblem), so no yes is asked for work refused here. None
 * of them ever runs unboxed.
 */
export function opencodeDevopsRefusal(input: DevopsShiftInput, env: RuntimeEnvironment = {}): string | null {
  const work = opencodeDevopsWork(input);
  return work === 'unboxed'
    ? devopsUnboxedProblem(OPENCODE_RUNTIME, env)
    : devopsWorkProblem(OPENCODE_RUNTIME, '', work, env);
}

/**
 * GWP-443: opencode's permission section inside the DevOps box. The box is the boundary (its mounts, the fd grants, the
 * egress), so opencode's own layer is opened, as Claude Code's working directories are in its box: the shell (the role's
 * denied prefixes stay), edits, and paths outside the cwd (a grant folder). Never the web, a search or a question.
 */
export function opencodeBoxPermission(
  perms: Pick<AgentPermissions, 'allowedTools' | 'deniedShellPatterns'>,
  roleKey: string,
): Record<string, unknown> {
  const bash: Record<string, string> = { '*': 'allow' };
  for (const prefix of deniedShellPrefixes(perms, roleKey)) {
    bash[prefix] = 'deny';
    bash[`${prefix} *`] = 'deny';
  }
  return {
    bash,
    edit: 'allow',
    webfetch: 'deny',
    websearch: 'deny',
    codesearch: 'deny',
    external_directory: 'allow',
    doom_loop: 'deny',
    question: 'deny',
  };
}

// ------------------------------------------------------------------------------------------------ the adapter

export interface OpencodeHost {
  platform?: NodeJS.Platform;
  home?: string;
  parent?: NodeJS.ProcessEnv;
  now?: () => Date;
  sandboxProbe?: () => { ok: boolean; reason: string };
  /** Test hook: start the command without the sandbox. */
  launch?: (l: HarnessLaunch) => Promise<LaunchedHarness>;
  /** Test hook (macOS): start the command without sandbox-exec (default: `launchMacScopedBox`). */
  macLaunch?: typeof launchMacScopedBox;
  /** Test hook: the model list opencode reports for a set of configured providers. */
  listModels?: (providers: readonly ProviderConfig[]) => Promise<string[]>;
  /** Test hook: a fake API on localhost, reached through the routes. */
  proxyTest?: HarnessLaunch['proxyTest'];
  /** Test hook: where a provider's route really goes (a fake of its API on localhost). */
  routeUpstream?: (providerId: string) => string | undefined;
  /** Test hook: why the DevOps safety box cannot start here (default: the real probes). */
  boxProbe?: () => string | null;
  /** Test hook: the checked opencode binary of a boxed start (default: looked up on the runner's PATH and checked). */
  boxedBin?: () => { path: string; real: string };
  /** The runner process's own PATH (never an agent's), for the boxed binary lookup. */
  pathVar?: string;
  /** Test hook: why the DevOps guard shell cannot run here (default: `devopsGuardShellProbe`). */
  guardShellProbe?: () => string | null;
  /** Test hook: runs right after the outer box's toolchain writer entry is added, before the pins are read. */
  afterToolchainWriter?: () => void;
  /** Test hook: the write check of the box (default: `probeAgentBoxWrites`, a real shell in the box). */
  writeProbe?: typeof probeAgentBoxWrites;
  /** Test hook: the queue of the write checks (default: the runner's one queue). */
  writeCheckQueue?: WriteCheckQueue;
}

const MODELS_TTL_MS = 10 * 60_000;

export class OpencodeAdapter implements RuntimeAdapter {
  readonly id = OPENCODE_RUNTIME;
  private modelsCache: { at: number; key: string; ids: string[] } | undefined;

  constructor(
    private readonly cfg: OpencodeConfig,
    private readonly paths: RunnerPaths | undefined,
    private readonly store: ProviderStore | undefined,
    private readonly host: OpencodeHost = {},
  ) {
    this.writeCheck =
      this.platform() === 'linux'
        ? runtimeWriteCheck({
            runtime: this.id,
            label: 'opencode',
            root: this.paths?.root,
            accountHome: () => this.realHome(),
            cliInstallDir: () => dirname(this.boxedBin().real),
            box: (dirs, mode, cmd) => this.probeBox(dirs, mode.kind === 'readOnly', cmd),
            ...(this.host.writeProbe ? { writeProbe: this.host.writeProbe } : {}),
            ...(this.host.writeCheckQueue ? { queue: this.host.writeCheckQueue } : {}),
          })
        : undefined;
  }

  /** The write check of this runtime's box (Linux): a finding makes the runtime unavailable. */
  readonly writeCheck: BoxWriteCheck | undefined;

  /** The box of a session, built by the same builder as a real start, around the write check's command. */
  private probeBox(
    dirs: ProbeDirs,
    readOnlyCwd: boolean,
    cmd: HarnessLaunch['cmd'],
  ): Promise<LaunchedHarness> {
    return (this.host.launch ?? launchInHarnessSandbox)({
      cliHosts: [],
      noShellHosts: true,
      hiddenFromShell: [],
      sandbox: this.probeBoxSpec(dirs, readOnlyCwd),
      cmd,
    });
  }

  /** The box spec of the write check: the opencode home and a session folder prepared as a start prepares them. */
  probeBoxSpec(dirs: ProbeDirs, readOnlyCwd: boolean): HarnessLaunch['sandbox'] {
    const ohome = join(dirs.configDir, 'opencode');
    for (const d of ['data', 'state'].map((x) => join(ohome, x)))
      mkdirSync(d, { recursive: true, mode: 0o700 });
    prepareOpencodeHome(ohome, dirs.home);
    const own = openSessionDir(join(ohome, AOM_SESSIONS_DIR), 'write-check');
    const session = opencodeSessionDirs(own.dir);
    mkdirSync(session.confDir, { recursive: true, mode: 0o700 });
    mkdirSync(session.cacheHome, { recursive: true, mode: 0o700 });
    return this.boxSpec(
      {
        cwd: dirs.cwd,
        sandbox: { ...dirs } as ShiftStartInput['sandbox'],
        env: {},
        toolchainReadDirs: [toolchainsRoot(this.realHome())],
      },
      { readOnlyCwd, mayCommit: false },
      ohome,
      own.dir,
    );
  }

  private realHome(): string {
    return this.host.home ?? homedir();
  }

  private parentEnv(): NodeJS.ProcessEnv {
    return this.host.parent ?? process.env;
  }

  /** The providers this workstation holds keys (or an endpoint) for, workstation key over organization key. */
  providers(orgId?: string, pick?: { provider: string; account?: string | undefined }): ProviderConfig[] {
    return (this.store?.configured(orgId, pick) ?? []).filter((p) =>
      (OPENCODE_PROVIDERS as readonly string[]).includes(p.id),
    );
  }

  /** The inputs of the enforcement decision, one place for the shift start and the runtime report (they must not drift). */
  private pathLimitedInput() {
    return {
      runtime: 'opencode' as const,
      platform: this.platform(),
      probe: () => this.sandboxProblem(),
      ...(this.host.sandboxProbe ? { seatbeltProbe: this.host.sandboxProbe } : {}),
    };
  }

  /** What an architect's or writer's shift would get here now (the runtime report). */
  async pathLimitedEnforcement(): Promise<PathLimitedEnforcement> {
    return pathLimitedEnforcement(this.pathLimitedInput());
  }

  private sandboxProblem(): { ok: boolean; reason: string } {
    const sb = (this.host.sandboxProbe ?? (() => probeHarnessBox(this.platform())))();
    if (!sb.ok) return sb;
    // a write that got through in this runtime's box: its sessions do not start
    const leak = this.writeCheck?.problem();
    return leak ? { ok: false, reason: leak } : sb;
  }

  /** GWP-625: why a woken CEO shift cannot get the read box here, or null. */
  ceoReadBoxMissing(): string | null {
    return harnessReadBoxMissing({
      runtime: 'opencode',
      platform: this.platform(),
      probe: () => this.sandboxProblem(),
    });
  }

  private platform(): NodeJS.Platform {
    return this.host.platform ?? process.platform;
  }

  /**
   * The models opencode offers for the providers held here: `opencode models` against its built-in model list (no network:
   * `OPENCODE_DISABLE_MODELS_FETCH`), with stand-in keys. Cached for ten minutes per set of providers.
   */
  async listModels(providers: readonly ProviderConfig[]): Promise<string[]> {
    if (providers.length === 0) return [];
    const key = providers.map((p) => `${p.id}:${p.models.join(',')}`).join('|');
    const now = (this.host.now?.() ?? new Date()).getTime();
    if (this.modelsCache && this.modelsCache.key === key && now - this.modelsCache.at < MODELS_TTL_MS)
      return this.modelsCache.ids;
    let ids: string[];
    if (this.host.listModels) ids = await this.host.listModels(providers);
    else {
      const scratch = join(this.paths?.root ?? this.realHome(), '.opencode-models-probe');
      mkdirSync(scratch, { recursive: true });
      try {
        const r = await execa(this.cfg.bin, ['models'], {
          reject: false,
          timeout: 30_000,
          stdin: 'ignore',
          extendEnv: false,
          env: {
            PATH: this.parentEnv().PATH ?? '',
            HOME: scratch,
            XDG_CONFIG_HOME: join(scratch, 'c'),
            XDG_DATA_HOME: join(scratch, 'd'),
            XDG_CACHE_HOME: join(scratch, 'ca'),
            XDG_STATE_HOME: join(scratch, 's'),
            OPENCODE_DISABLE_MODELS_FETCH: '1',
            OPENCODE_DISABLE_AUTOUPDATE: '1',
            OPENCODE_DISABLE_PROJECT_CONFIG: '1',
            OPENCODE_CONFIG_CONTENT: JSON.stringify({
              enabled_providers: providers.map((p) => p.id),
              provider: opencodeProviderConfig(providers),
            }),
          },
        });
        ids = String(r.stdout)
          .split('\n')
          .map((l) => l.trim())
          .filter((l) => /^[A-Za-z0-9-]+\/\S+$/.test(l));
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    }
    const wanted = new Set(providers.map((p) => p.id));
    ids = [...new Set(ids)].filter((id) => wanted.has(id.split('/')[0] as never));
    this.modelsCache = { at: now, key, ids };
    return ids;
  }

  /** opencode always runs in the harness box: its shell reaches the network through the runner's egress proxy only. */
  usesEgressProxy(): boolean {
    return true;
  }

  async capabilities(): Promise<RuntimeCapabilities> {
    const caps = ['shell', 'edit', 'web', 'skills', 'resume'];
    // availability only: a key of some organization counts, but a run uses it only for the organization it names
    const providers = (this.store?.reportConfigured() ?? []).filter((p) =>
      (OPENCODE_PROVIDERS as readonly string[]).includes(p.id),
    );
    const auth = providers.length > 0 ? ('ok' as const) : ('expired' as const);
    let version = 'unknown';
    const down = (reason: string, models?: ReportedModel[]): RuntimeCapabilities => ({
      runtime: this.id,
      version,
      available: false,
      capabilities: [],
      sandbox: 'unavailable',
      sandboxReason: reason,
      auth,
      ...(models?.length ? { models } : {}),
    });
    try {
      const r = await execa(this.cfg.bin, ['--version'], { reject: false, timeout: 20_000, stdin: 'ignore' });
      const m = /(\d+)\.(\d+)\.(\d+)/.exec(String(r.stdout));
      if (r.exitCode !== 0 || !m) return down('opencode --version failed');
      version = m[0];
      const [a, b, c] = [Number(m[1]), Number(m[2]), Number(m[3])];
      const [x, y, z] = OPENCODE_MIN_VERSION;
      if (a < x || (a === x && (b < y || (b === y && c < z))))
        return down(
          `opencode ${version} is older than ${OPENCODE_MIN_VERSION.join('.')}, the oldest version whose flags and environment switches were checked: update it (npm i -g opencode-ai)`,
        );
    } catch {
      return down('the opencode binary does not run');
    }
    // the write check of this version: a stored result applies now, a new version is checked in the background
    this.writeCheck?.note(version);
    const sb = this.sandboxProblem();
    let models: ReportedModel[] = [];
    try {
      models = (await this.listModels(providers)).map((id) => ({ id, label: id }));
    } catch {
      // a list that cannot be read: the runtime still works, the pickers have nothing to offer for it
    }
    const ok = sb.ok && auth === 'ok';
    return {
      runtime: this.id,
      version,
      available: ok,
      capabilities: ok ? caps : [],
      sandbox: sb.ok ? 'enforced' : 'unavailable',
      sandboxReason: sb.reason,
      auth,
      ...(models.length ? { models: models.slice(0, 400) } : {}),
    };
  }

  /**
   * GWP-77: instructions travel with the start input (`instructionsMarkdown`) into the session's own `AGENTS.md`, named first
   * in the inline config's `instructions`; nothing shared is written, so an overlapping session never sees them.
   */
  async writeInstructions(_sandbox: Pick<SandboxInfo, 'configDir'>, _markdown: string): Promise<void> {}

  // -------------------------------------------------------------------------------------------- session

  private assertRole(roleKey: string, isDevops: boolean | undefined, permissions: AgentPermissions): void {
    const problem = runtimeRoleProblem(OPENCODE_RUNTIME, {
      roleKey,
      isDevops: isDevopsRole({ roleKey, isDevops }),
      permissions,
    });
    if (problem) throw new Error(`runtime_role_refused: ${problem}`);
  }

  /** The provider an agent's model names, with its key; throws when it is not set up here. */
  private providerOf(model: string, orgId?: string, account?: string): ProviderConfig {
    const id = model.split('/')[0] ?? '';
    // the project's account (S-A) applies to the provider the model names; the other providers use their main keys
    const p = this.providers(orgId, { provider: id, account }).find((x) => x.id === id);
    if (!p)
      throw startFailure(
        START_FAILURE.apiKey,
        `${id || 'the provider'} is not set up on this computer: add its key under Settings > AI accounts > Model keys (or ask an Owner or Admin to share the organization's)`,
      );
    return p;
  }

  private sessionEnv(input: { env: Record<string, string> }): Record<string, string> {
    const { CLAUDE_CONFIG_DIR: _c, ...rest } = input.env;
    return {
      ...rest,
      GIT_CONFIG_COUNT: '2',
      GIT_CONFIG_KEY_0: 'maintenance.auto',
      GIT_CONFIG_VALUE_0: 'false',
      GIT_CONFIG_KEY_1: 'gc.auto',
      GIT_CONFIG_VALUE_1: '0',
    };
  }

  private async run(
    input: ShiftStartInput | ChatStartInput,
    opts: {
      prompt: string;
      chat: boolean;
      readOnlyCwd: boolean;
      mayCommit: boolean;
      perms: AgentPermissions;
      roleKey: string;
      /** Path-limited edit: the only writable paths of the working folder. */
      writeScope?: WriteScope;
      /** The allowed domains besides the model routes (the CEO: none); absent: the workstation's list. */
      extraHosts?: string[];
      /** GWP-625: a woken CEO's read box: the clones readable, the box's aom-only shim, no shell host. */
      readBox?: boolean;
    },
  ): Promise<RuntimeSession> {
    // a write check of this runtime still queued or running decides first
    await this.writeCheck?.idle();
    const sb = this.sandboxProblem();
    if (!sb.ok)
      throw startFailure(START_FAILURE.privateSpace, `the opencode sandbox is unavailable: ${sb.reason}`);
    const used = this.providerOf(input.agent.model, input.orgId, input.account);
    const all = this.providers(input.orgId, {
      provider: input.agent.model.split('/')[0] ?? '',
      account: input.account,
    });
    const ohome = opencodeHomeOf(input.sandbox);
    for (const d of ['data', 'state'].map((x) => join(ohome, x)))
      mkdirSync(d, { recursive: true, mode: 0o700 });
    // synchronous, before any await (see prepareOpencodeHome)
    prepareOpencodeHome(ohome, input.sandbox.home);
    const opened = openSessionDir(
      join(ohome, AOM_SESSIONS_DIR),
      'shiftId' in input ? input.shiftId : input.chatId,
    );
    // GWP-719: the session's own config and cache folders (its session folder is new, so they start empty)
    const dirs = opencodeSessionDirs(opened.dir);
    mkdirSync(dirs.confDir, { recursive: true, mode: 0o700 });
    mkdirSync(dirs.cacheHome, { recursive: true, mode: 0o700 });
    let lease: SkillLease | undefined;
    // remove() releases the session's skills after its own dir (and manifest) is gone
    const own: OwnSessionDir = {
      ...opened,
      remove() {
        opened.remove();
        lease?.release();
      },
    };
    try {
      // the granted skills, in the session's own config folder (GWP-719): no other session holds a skill there
      lease = leaseSkills({
        destRoot: join(dirs.confDir, 'skills'),
        trustedRoot: ohome,
        sessionsRoot: [],
        ownDir: own.dir,
        skills: input.grantedSkills ?? [],
        warn: (m) => process.stderr.write(`WARN opencode skills: ${m}\n`),
      });
      return await this.runIn(input, opts, used, all, ohome, own);
    } catch (err) {
      own.remove();
      throw err;
    }
  }

  /**
   * The box of a session (one builder for a real start and the write check): its folders, the writable opencode home and
   * the session's own files, the read-only tool folders and installs.
   */
  private boxSpec(
    input: Pick<
      ShiftStartInput,
      'cwd' | 'sandbox' | 'env' | 'readDirs' | 'toolchainReadDirs' | 'scopedVaults'
    > & {
      addDirs?: string[];
    },
    opts: { readOnlyCwd: boolean; mayCommit: boolean; writeScope?: WriteScope },
    ohome: string,
    ownDir: string,
  ): HarnessLaunch['sandbox'] {
    const script = selfCommand('aom').at(-1);
    const nuget = userNugetPackages(this.realHome());
    const runnerOwned = opencodeRunnerOwned(ohome, input.sandbox.home);
    return {
      cwd: input.cwd,
      readOnlyCwd: opts.readOnlyCwd,
      ...(opts.writeScope ? { writeScope: opts.writeScope } : {}),
      home: input.sandbox.home,
      scratch: input.sandbox.scratch,
      tmp: input.sandbox.tmp,
      ...(input.sandbox.cacheRoot ? { cacheRoot: input.sandbox.cacheRoot } : {}),
      // GWP-719: the session's own config and cache folders (inside its read-only session folder) are writable here only
      // `data` and `data/opencode` are binds of their own (writable as before) so the parents of the read-only
      // auth.json and bin are mount points too: rename(2) refuses a mount point, so no session can move them aside
      // and put its own auth.json or bin at the same path for another session
      writable: [ohome, ...opencodeRunnerOwnedParents(ohome), opencodeSessionDirs(ownDir).xdg],
      readonly: [
        ...toolchainReadPaths(
          [...this.cfg.toolchainPaths, ...(input.toolchainReadDirs ?? [])],
          process.execPath,
          this.realHome(),
        ),
        this.paths?.bin ?? join(this.paths?.root ?? dirname(dirname(input.sandbox.home)), 'bin'),
        ...(script ? [dirname(script)] : []),
        ...opencodeInstallDirs(this.cfg.bin),
        ...(input.addDirs ?? []),
        // the folder of all sessions is read-only: another live session's folder cannot be changed from this box
        join(ohome, AOM_SESSIONS_DIR),
        // GWP-77: the session's own files, a read-only bind inside the writable home
        ownDir,
        // GWP-719: what every session reads and none may change: written by the runner at each start
        runnerOwned.dotOpencode,
        runnerOwned.auth,
        runnerOwned.dataBin,
      ],
      readDirs: input.readDirs ?? [],
      // a card shift: the other projects' folders and the `.git` of the organization vault are masked in the box
      ...(input.scopedVaults?.length ? { scopedVaults: input.scopedVaults } : {}),
      gitDirs: gitCommonDirs(input.cwd),
      mayCommit: opts.mayCommit,
      ...(input.env.AOM_IPC_SOCKET ? { ipcSocket: input.env.AOM_IPC_SOCKET } : {}),
      ...(nuget ? { nugetFallbackDir: nuget } : {}),
      ...(process.platform === 'linux'
        ? { dotnetShmDir: DOTNET_SHM_DIR, pnpmLockDirs: usablePnpmLockDirs() }
        : {}),
    };
  }

  private async runIn(
    input: ShiftStartInput | ChatStartInput,
    opts: {
      prompt: string;
      chat: boolean;
      readOnlyCwd: boolean;
      mayCommit: boolean;
      perms: AgentPermissions;
      roleKey: string;
      /** Path-limited edit: the only writable paths of the working folder. */
      writeScope?: WriteScope;
      /** The allowed domains besides the model routes (the CEO: none); absent: the workstation's list. */
      extraHosts?: string[];
      readBox?: boolean;
    },
    used: ProviderConfig,
    all: ProviderConfig[],
    ohome: string,
    own: OwnSessionDir,
  ): Promise<RuntimeSession> {
    const dirs = opencodeSessionDirs(own.dir);
    // GWP-77: the session's own global instructions
    let ownAgents: string | undefined;
    // (no text, no file: an empty AGENTS.md added nothing before either)
    if (input.instructionsMarkdown) {
      ownAgents = join(own.dir, 'AGENTS.md');
      writeFileAtomic(ownAgents, input.instructionsMarkdown);
    }
    const repoAgents = join(input.cwd, 'AGENTS.md');
    const instructions = [...(ownAgents ? [ownAgents] : []), ...(existsSync(repoAgents) ? [repoAgents] : [])];
    // macOS: a per-session bearer on every route stands in for the key (the key stays in the runner's proxy)
    const seatbelt = harnessBoxFor(this.platform()) === 'seatbelt';
    const bearer = seatbelt ? `aom-opencode-box-${randomBytes(24).toString('base64url')}` : undefined;
    // every role reads its read folders; a card shift's other vault projects and the vault's `.git` stay refused
    const hiddenReads = (input.scopedVaults ?? []).flatMap((v) => scopedVaultHidden(v));
    const cmdFor = (port: number): ReturnType<typeof buildOpencodeCommand> =>
      buildOpencodeCommand(
        {
          prompt: opts.prompt,
          model: input.agent.model,
          ...(input.resumeSessionId ? { resumeSessionId: input.resumeSessionId } : {}),
          sessionEnv: this.sessionEnv(input),
          configContent: {
            $schema: 'https://opencode.ai/config.json',
            enabled_providers: all.map((p) => p.id),
            provider: opencodeProviderConfig(all, { port, ...(bearer ? { apiKey: bearer } : {}) }),
            model: input.agent.model,
            autoupdate: false,
            share: 'disabled',
            permission: opencodePermission({
              perms: opts.perms,
              roleKey: opts.roleKey,
              chat: opts.chat,
              readDirs: input.readDirs ?? [],
              hiddenReads,
            }),
            // the session's own instructions first (as the global file was), then the repository's own AGENTS.md, read as the
            // other runtimes read theirs (its opencode.json and `.opencode/` are not)
            ...(instructions.length ? { instructions } : {}),
            // GWP-719: no snapshot git repositories (opencode runs git in them under the shared data folder). The product
            // uses none of what they serve (undo, revert, opencode's own diffs): it runs `opencode run` headless only.
            snapshot: false,
          },
          ohome,
          configHome: dirs.configHome,
          cacheHome: dirs.cacheHome,
        },
        this.cfg,
        this.parentEnv(),
      );
    const cmd = cmdFor(BRIDGE_PORT);
    const routes = all.flatMap((p): EgressRoute[] => {
      const r = opencodeRoute(p);
      if (!r) return [];
      const over = this.host.routeUpstream?.(p.id);
      const route = over ? { ...r, upstream: over, allowPrivateUpstream: true, orgSourced: false } : r;
      return [bearer ? { ...route, bearer } : route];
    });
    const root = this.paths?.root ?? dirname(dirname(input.sandbox.home));
    const testServices = harnessTestServices(input, opts.roleKey, opts.chat);
    const launch: HarnessLaunch = {
      // opencode makes no call of its own besides the model's (its model list, updates, sharing and plugins are off)
      cliHosts: routes.map((r) => new URL(r.upstream).hostname),
      extraHosts: opts.extraHosts ?? this.cfg.extraAllowedDomains,
      routes,
      ...(this.store?.endpoints().length ? { privateEndpoints: this.store.endpoints() } : {}),
      ...(testServices ? { testServices } : {}),
      ...(opts.readBox ? { aomOnlyShell: true, replaceShell: true, noShellHosts: true as const } : {}),
      ...(this.host.proxyTest ? { proxyTest: this.host.proxyTest } : {}),
      sandbox: this.boxSpec(input, opts, ohome, own.dir),
      cmd: { bin: cmd.bin, args: cmd.args, env: cmd.env },
    };
    let harness: LaunchedHarness;
    if (seatbelt && opts.readBox)
      throw new Error("the read box needs the Guildwise app's private space with bubblewrap, not Seatbelt");
    if (seatbelt) {
      // macOS: the whole CLI in the runner's Seatbelt box. The keys are not in the box (routes + bearer).
      const { cmd: _c, ...rest } = launch;
      harness = await (this.host.macLaunch ?? launchMacScopedBox)({
        ...rest,
        wholeCli: true,
        hiddenReads: macHiddenReads(root, this.realHome(), this.parentEnv()),
        home: this.realHome(),
        cmd: (port) => {
          const c = cmdFor(port);
          return { bin: c.bin, args: c.args, env: c.env };
        },
      });
      process.stderr.write(
        "opencode: started in the Guildwise app's private space (Seatbelt, sandbox-exec)\n",
      );
    } else harness = await (this.host.launch ?? launchInHarnessSandbox)(launch);
    const parser = new OpencodeStreamParser({
      model: input.agent.model,
      chat: opts.chat,
      // a keyless local endpoint costs nothing and spends no key
      ...(used.apiKey ? { key: { source: used.source ?? 'workstation', provider: used.id } } : {}),
    });
    return spawnSession({
      otherBranchesFenced: true,
      bin: harness.command.bin,
      args: harness.command.args,
      cwd: input.cwd,
      env: harness.command.env,
      inheritEnv: false,
      input: cmd.stdin,
      parseLine: (l) => parser.parseLine(l),
      usage: () => parser.usage(),
      contextTokens: () => parser.contextTokens(),
      ...(input.logFile ? { logFile: input.logFile } : {}),
      exitError: () => (parser.resultError ? `opencode: ${parser.resultError}` : undefined),
      authFailure: (_stderr) => parser.authFailure,
      usageLimit: (stderr) =>
        opencodeUsageLimit(parser.usageLimitText ?? '', this.host.now?.()) ??
        opencodeUsageLimit(stderr, this.host.now?.()),
      onExit: async () => {
        try {
          await harness.cleanup();
        } finally {
          own.remove();
        }
      },
    });
  }

  // -------------------------------------------------------------------------------------- DevOps safety box

  /**
   * GWP-443: why the DevOps safety box cannot start here for this agent (bubblewrap, the harness sandbox, the box itself,
   * then a provider the box's routes can carry), or null. The runner parks a DevOps request whose box cannot start; it is
   * never run outside the box.
   */
  boxMissing(agent?: { model: string; orgId?: string; account?: string }): string | null {
    const platform = this.platform();
    if (platform === 'darwin') return devopsMacRuntimeText(OPENCODE_RUNTIME);
    if (platform !== 'linux') return 'opencode runs only on Linux here';
    const probe = (this.host.boxProbe ?? (() => devopsBoxProbe(platform, this.host.pathVar)))();
    if (probe) return probe;
    if (!agent) return null;
    const id = agent.model.split('/')[0] ?? '';
    const p = this.providers(agent.orgId, { provider: id, account: agent.account }).find((x) => x.id === id);
    if (!p || !opencodeRoute(p))
      return `${id || 'the provider'} is not set up on this computer for DevOps: add its key or endpoint under Settings > AI accounts > Model keys (the safety box never holds a key)`;
    // GWP-564: the same dry check as the boxed start: the audited model route must be buildable
    const why = this.modelRouteProblem(p, agent.model);
    if (why) return `${id} cannot be carried by the Guildwise app's audited model route for DevOps: ${why}`;
    return null;
  }

  /** GWP-564: the credential of the box's model route for `p` (with the test hook's upstream), or why there is none. */
  private boxModelCredential(p: ProviderConfig, model: string): ReturnType<typeof opencodeModelCredential> {
    return opencodeModelCredential(p, model.slice(model.indexOf('/') + 1), this.host.routeUpstream?.(p.id));
  }

  /** GWP-564: why the audited model route of `p` cannot be built (a dry plan without an observer), or null. */
  private modelRouteProblem(p: ProviderConfig, model: string): string | null {
    const m = this.boxModelCredential(p, model);
    return modelRouteProblem(
      'problem' in m ? { provider: p.id, problem: m.problem } : { provider: p.id, ...m, shellTools: [] },
    );
  }

  /** GWP-519: why the DevOps guard shell cannot be put in front of the outer box's bash on this computer, or null. */
  guardShellMissing(): string | null {
    return (this.host.guardShellProbe ?? (() => devopsGuardShellProbe()))();
  }

  private guardShellEnv(): RuntimeEnvironment {
    const missing = this.guardShellMissing();
    return missing ? { guardShellMissing: missing } : {};
  }

  /** The opencode binary of a boxed start, looked up on the runner's own PATH and checked (as Claude Code's). */
  private boxedBin(): { path: string; real: string } {
    if (this.host.boxedBin) return this.host.boxedBin();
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
    if (!r.ok) throw new Error(`could not start opencode: ${r.reason}`);
    return { path: r.path, real: r.real };
  }

  /**
   * GWP-443/518/563/564/565/566: opencode as the one DevOps launcher (box/harness-devops-box.ts) starts it: the model's
   * provider only through the audited model route (its key the route's bearer), the instructions in `AGENTS.md`, the
   * inline config with the box's permission section, and the stream parser with the proxy's view of auth failures and limits.
   */
  private boxCli(): HarnessBoxCli {
    return {
      runtime: OPENCODE_RUNTIME,
      short: 'opencode',
      bin: () => this.boxedBin(),
      installDirs: (real) => opencodeInstallDirs(real),
      boxMissing: (agent) => this.boxMissing(agent),
      guardShellEnv: () => this.guardShellEnv(),
      modelRoute: (input) => {
        const used = this.providerOf(input.agent.model, input.orgId, input.account);
        const m = this.boxModelCredential(used, input.agent.model);
        if ('problem' in m) return { provider: used.id, problem: m.problem };
        return {
          provider: used.id,
          cred: m.cred,
          ...(m.upstream ? { upstream: m.upstream } : {}),
          dialect: m.dialect,
          shellTools: ['bash'],
        };
      },
      keepState: (resume) => opencodeBoxKeepState(resume),
      command: (o) => {
        const input = o.input;
        const used = this.providerOf(input.agent.model, input.orgId, input.account);
        const ohome = join(o.configDir, 'opencode');
        for (const x of ['data', 'cache', 'state'].map((y) => join(ohome, y)))
          mkdirSync(x, { recursive: true, mode: 0o700 });
        // GWP-654: the global config folder is the runner's, empty and read-only in the box: no config file, plugin, tool,
        // agent or command folder can be planted there. opencode needs its `opencode` folder to exist and writes a `.gitignore`
        // in it at its start unless that file is there with its content: the runner writes it first, so the folder stays read-only
        const configHome = join(o.roDir, 'opencode-config');
        mkdirSync(join(configHome, 'opencode'), { recursive: true, mode: 0o700 });
        writeFileAtomic(join(configHome, 'opencode', '.gitignore'), OPENCODE_CONFIG_GITIGNORE);
        const agentsFile = join(o.configDir, 'AGENTS.md');
        // GWP-665: the instructions and the folder of the tools opencode runs itself (`bin/rg` for its grep tool), read-only for
        // the turn, so a command cannot plant a program opencode starts next
        const roOverlays = [
          roOverlay(agentsFile, o.instructions),
          roOverlay(join(ohome, 'data', 'opencode', 'bin')),
        ];
        const cmd = buildOpencodeCommand(
          {
            prompt: o.chat ? (input as ChatStartInput).message : (input as ShiftStartInput).prompt,
            model: input.agent.model,
            ...(input.resumeSessionId ? { resumeSessionId: input.resumeSessionId } : {}),
            sessionEnv: { ...this.sessionEnv(input), HOME: o.boxHome, TMPDIR: o.tmp },
            configContent: {
              $schema: 'https://opencode.ai/config.json',
              // GWP-564: only the model's provider, its key the route's bearer; titles go to the same model (and path)
              enabled_providers: [used.id],
              provider: opencodeBoxProviderConfig(used, o.plan),
              model: input.agent.model,
              small_model: input.agent.model,
              autoupdate: false,
              share: 'disabled',
              permission: opencodeBoxPermission(input.agent.permissions, input.agent.roleKey),
              instructions: [agentsFile],
              // GWP-654: the box's bash (the guard shell where the box has one: harness-session sets SHELL the same)
              ...opencodeBoxPins('/bin/bash'),
            },
            ohome,
            configHome,
          },
          this.cfg,
          this.parentEnv(),
        );
        return { args: cmd.args, env: cmd.env, stdin: cmd.stdin, files: [agentsFile], roOverlays };
      },
      session: (input, chat, ledger) => {
        const used = this.providerOf(input.agent.model, input.orgId, input.account);
        const parser = new OpencodeStreamParser({
          model: input.agent.model,
          chat,
          ...(used.apiKey ? { key: { source: used.source ?? 'workstation', provider: used.id } } : {}),
        });
        return {
          parseLine: (l) => parser.parseLine(l),
          usage: () => parser.usage(),
          contextTokens: () => parser.contextTokens(),
          exitError: () => (parser.resultError ? `opencode: ${parser.resultError}` : undefined),
          // GWP-564: the proxy's view (the upstream status, outside the box) first
          authFailure: (_stderr) => ledger.authFailed || parser.authFailure,
          usageLimit: (stderr) =>
            ledger.usageLimit() ??
            opencodeUsageLimit(parser.usageLimitText ?? '', this.host.now?.()) ??
            opencodeUsageLimit(stderr, this.host.now?.()),
        };
      },
    };
  }

  /**
   * GWP-443/518/563/565/566: a DevOps request shift or chat turn in the runner's safety box, through the one DevOps launcher
   * of the harness CLIs (launchHarnessDevopsBox): the inner box, the outer box with the guard shell (Docker only through the
   * gatekeeper, the tool-folder write), a read-only scan in the inner box, release prep in its narrowed outer box; the model
   * only through the audited model route. Fails closed.
   */
  private startBoxed(input: ShiftStartInput | ChatStartInput, chat: boolean): Promise<RuntimeSession> {
    return launchHarnessDevopsBox(this.boxCli(), input, chat, {
      paths: this.paths,
      realHome: this.realHome(),
      toolchainPaths: this.cfg.toolchainPaths,
      extraAllowedDomains: this.cfg.extraAllowedDomains,
      endpoints: this.store?.endpoints() ?? [],
      launch: this.host.launch,
      ...(this.host.proxyTest ? { proxyTest: this.host.proxyTest } : {}),
      platform: this.platform(),
      afterToolchainWriter: this.host.afterToolchainWriter,
    });
  }

  async start(input: ShiftStartInput): Promise<RuntimeSession> {
    this.assertRole(input.agent.roleKey, input.agent.isDevops, input.agent.permissions);
    if (input.devopsGuard || input.kind === 'devops' || isDevopsRole(input.agent)) {
      // GWP-443/519: DevOps on opencode runs only in the runner's safety box (the inner box, or the outer box with the guard
      // shell), never in the plain harness sandbox; fails closed where the guard shell cannot run here
      const refusal = opencodeDevopsRefusal(input, this.guardShellEnv());
      if (refusal) throw new Error(`runtime_role_refused: ${refusal}`);
      return this.startBoxed(input, false);
    }
    if (isCeoSession(input)) {
      // GWP-444: the CEO's restricted profile (aom-only shell, its scratch only, no web, no extra host)
      const ceoOpts = (i: ShiftStartInput, readBox: boolean) => {
        const ceo = harnessCeoProfile({ ...i, chat: false });
        return {
          prompt: i.prompt,
          chat: false,
          readOnlyCwd: false,
          mayCommit: false,
          perms: ceo.perms,
          roleKey: i.agent.roleKey,
          extraHosts: ceo.extraHosts,
          ...(readBox ? { readBox } : {}),
        };
      };
      // GWP-625: a woken CEO shift reads the project clones in the box; any failure starts today's restricted profile instead
      if (isCeoReadBoxShift(input)) {
        const why = this.ceoReadBoxMissing();
        if (!why) {
          try {
            return await this.run(input, ceoOpts(input, true));
          } catch (err) {
            warnReadBox(err instanceof Error ? err.message : String(err));
          }
        } else warnReadBox(why);
        input = ceoReadBoxFallback(input);
      }
      return this.run(input, ceoOpts(input, false));
    }
    const perms = input.agent.permissions;
    const edit = perms.allowedTools.includes('edit');
    // path-limited edit: the runner's sandbox with a write scope, or a refusal naming the guarantee (never unconfined)
    const writeScope = harnessWriteScope({
      pathLimited: edit && isPathLimitedEdit(input.agent),
      ...this.pathLimitedInput(),
      cwd: input.cwd,
      globs: input.writeScopeGlobs ?? perms.writableGlobs ?? [],
    });
    return withWriteScope(
      await this.run(input, {
        prompt: input.prompt,
        chat: false,
        readOnlyCwd: !edit,
        mayCommit: edit && perms.mayCommit,
        perms,
        roleKey: input.agent.roleKey,
        ...(writeScope ? { writeScope } : {}),
      }),
      writeScope,
    );
  }

  async startChat(input: ChatStartInput): Promise<RuntimeSession> {
    if (isDevopsRole(input.agent)) {
      // GWP-443: a DevOps chat turn runs in the inner box, as on Claude Code; never in the plain harness sandbox
      if (input.devopsBox !== true)
        throw new Error(`runtime_role_refused: ${devopsUnboxedProblem(OPENCODE_RUNTIME)}`);
      return this.startBoxed(input, true);
    }
    if (input.agent.roleKey === 'ceo') {
      const ceo = harnessCeoProfile({ ...input, chat: true });
      return this.run(input, {
        prompt: input.message,
        chat: true,
        readOnlyCwd: true,
        mayCommit: false,
        perms: ceo.perms,
        roleKey: input.agent.roleKey,
        extraHosts: ceo.extraHosts,
      });
    }
    if (input.intake)
      throw new Error(
        'runtime_role_refused: the intake chat needs the Jira tool (MCP), which opencode does not get',
      );
    return this.run(input, {
      prompt: input.message,
      chat: true,
      readOnlyCwd: true,
      mayCommit: false,
      perms: input.agent.permissions,
      roleKey: input.agent.roleKey,
    });
  }
}

void writeFileSync;
