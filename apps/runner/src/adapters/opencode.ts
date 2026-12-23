import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  type AgentPermissions,
  type DevopsWork,
  devopsGuaranteeProblem,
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
import { boxConfigDir } from '../box/config-dir.ts';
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
import { agentTmpRoot, DOTNET_SHM_DIR, usablePnpmLockDirs, userNugetPackages } from '../sandbox/sandbox.ts';
import type { WriteScope } from '../sandbox/write-scope.ts';
import { selfCommand } from '../shims.ts';
import { accountHome, toolchainsRoot } from '../toolchain/user-install.ts';
import { lookupBin } from './bin-lookup.ts';
import { agentEnv, toolchainReadPaths } from './claude-policy.ts';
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
 *   `OPENCODE_DISABLE_AUTOUPDATE`, `OPENCODE_PURE` (no plugins), and the XDG folders (private per agent).
 * - Permissions are rules per tool, the last matching rule wins: `bash: {"*": "deny", "aom *": "allow"}` is the shell of a role
 *   without one. Its own `opencode` provider (hosted free models) is not enabled: `enabled_providers` lists only the keys held here.
 * - The keys never enter the sandbox. Each provider's `baseURL` is a route on the runner's egress proxy
 *   (`http://127.0.0.1:3128/<provider>`) with a dummy key; the proxy adds the real key to the request.
 * - Global instructions are `<XDG_CONFIG_HOME>/opencode/AGENTS.md`, user skills `<XDG_CONFIG_HOME>/opencode/skills/<name>/SKILL.md`.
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

/** The agent's private opencode root: `agents/<id>/opencode` with `config`, `data`, `cache` and `state` (the XDG folders). */
export const opencodeHomeOf = (sandbox: Pick<SandboxInfo, 'configDir'>): string =>
  join(dirname(sandbox.configDir), 'opencode');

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
      return { problem: `${String(p.id)} cannot be carried by the runner's audited model route` };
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
  return new Error(
    `runtime_role_refused: ${devopsGuaranteeProblem(['approval'], `the runner could not set up the audited model route for ${provider || 'the provider'} (${why}), and DevOps never runs without it`)}`,
  );
}

// ------------------------------------------------------------------------------------------------ permissions

export interface OpencodePermissionInput {
  perms: Pick<AgentPermissions, 'allowedTools' | 'deniedShellPatterns'>;
  roleKey: string;
  /** A chat: it reads and talks, its shell is `aom` only. */
  chat: boolean;
}

/**
 * The `permission` section. The last rule that matches wins, so the order is: everything, then the exceptions.
 * - the shell: free for a role with `shell`; `aom ...` only for a role without one and for every chat; the role's denied command
 *   prefixes (`git push`, ...) refused in both;
 * - `edit` (write, edit, patch): only for a role with `edit` and not in a chat;
 * - `webfetch`: only with `web`; web search and code search are never offered (they go to a service of the CLI's vendor);
 * - an access outside the working folder, a repeated-call loop, a question to a person: refused, nobody is there to answer.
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
    external_directory: 'deny',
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
    XDG_CONFIG_HOME: join(i.ohome, 'config'),
    XDG_DATA_HOME: join(i.ohome, 'data'),
    XDG_CACHE_HOME: join(i.ohome, 'cache'),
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

type DevopsShiftInput = Pick<ShiftStartInput, 'kind' | 'boxRequestId' | 'devopsBox' | 'devopsGuard'>;

/** GWP-519: the DevOps work a shift start asks of opencode; `unboxed`: a DevOps shift with no box request. */
export function opencodeDevopsWork(input: DevopsShiftInput): DevopsWork | 'unboxed' {
  if (input.kind === 'release_prep' || input.devopsGuard?.shiftKind === 'release_prep') return 'prep';
  // GWP-563: a read-only scan runs only in the inner box; one that is not boxed there is refused as unboxed
  if (input.devopsGuard?.readOnlyScan) return input.boxRequestId && input.devopsBox ? 'scan' : 'unboxed';
  if (!input.boxRequestId) return 'unboxed';
  return input.devopsBox ? 'box' : 'outer';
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
  ) {}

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
    return (this.host.sandboxProbe ?? (() => probeHarnessBox(this.platform())))();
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
      throw new Error(
        `${id || 'the provider'} is not set up on this workstation: add its key under Workstations > Model providers (or ask an Owner or Admin to share the organization's)`,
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
    },
  ): Promise<RuntimeSession> {
    const sb = this.sandboxProblem();
    if (!sb.ok) throw new Error(`the opencode sandbox is unavailable: ${sb.reason}`);
    const used = this.providerOf(input.agent.model, input.orgId, input.account);
    const all = this.providers(input.orgId, {
      provider: input.agent.model.split('/')[0] ?? '',
      account: input.account,
    });
    const ohome = opencodeHomeOf(input.sandbox);
    const confDir = join(ohome, 'config', 'opencode');
    for (const d of ['config', 'data', 'cache', 'state'].map((x) => join(ohome, x)))
      mkdirSync(d, { recursive: true, mode: 0o700 });
    mkdirSync(confDir, { recursive: true, mode: 0o700 });
    const opened = openSessionDir(
      join(ohome, AOM_SESSIONS_DIR),
      'shiftId' in input ? input.shiftId : input.chatId,
    );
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
      // the granted skills (a folder shared by the agent's sessions): the live sessions' grants, nothing from the owner or an
      // earlier shift, and never a change to another live session's skill
      lease = leaseSkills({
        destRoot: join(confDir, 'skills'),
        trustedRoot: ohome,
        sessionsRoot: join(ohome, AOM_SESSIONS_DIR),
        ownDir: own.dir,
        skills: input.grantedSkills ?? [],
        warn: (m) => process.stderr.write(`WARN opencode skills: ${m}\n`),
      });
      return await this.runIn(input, opts, used, all, ohome, confDir, own);
    } catch (err) {
      own.remove();
      throw err;
    }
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
    },
    used: ProviderConfig,
    all: ProviderConfig[],
    ohome: string,
    confDir: string,
    own: OwnSessionDir,
  ): Promise<RuntimeSession> {
    rmSync(join(confDir, 'skill'), { recursive: true, force: true });
    // GWP-77: the session's own global instructions; an earlier version's shared file would be read by every session
    rmSync(join(confDir, 'AGENTS.md'), { force: true });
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
            permission: opencodePermission({ perms: opts.perms, roleKey: opts.roleKey, chat: opts.chat }),
            // the session's own instructions first (as the global file was), then the repository's own AGENTS.md, read as the
            // other runtimes read theirs (its opencode.json and `.opencode/` are not)
            ...(instructions.length ? { instructions } : {}),
          },
          ohome,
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
    const script = selfCommand('aom').at(-1);
    const nuget = userNugetPackages(this.realHome());
    const testServices = harnessTestServices(input, opts.roleKey, opts.chat);
    const launch: HarnessLaunch = {
      // opencode makes no call of its own besides the model's (its model list, updates, sharing and plugins are off)
      cliHosts: routes.map((r) => new URL(r.upstream).hostname),
      extraHosts: opts.extraHosts ?? this.cfg.extraAllowedDomains,
      routes,
      ...(this.store?.endpoints().length ? { privateEndpoints: this.store.endpoints() } : {}),
      ...(testServices ? { testServices } : {}),
      ...(this.host.proxyTest ? { proxyTest: this.host.proxyTest } : {}),
      sandbox: {
        cwd: input.cwd,
        readOnlyCwd: opts.readOnlyCwd,
        ...(opts.writeScope ? { writeScope: opts.writeScope } : {}),
        home: input.sandbox.home,
        scratch: input.sandbox.scratch,
        tmp: input.sandbox.tmp,
        ...(input.sandbox.cacheRoot ? { cacheRoot: input.sandbox.cacheRoot } : {}),
        writable: [ohome],
        readonly: [
          ...toolchainReadPaths(
            [...this.cfg.toolchainPaths, ...(input.toolchainReadDirs ?? [])],
            process.execPath,
            this.realHome(),
          ),
          this.paths?.bin ?? join(root, 'bin'),
          ...(script ? [dirname(script)] : []),
          ...opencodeInstallDirs(this.cfg.bin),
          ...(('addDirs' in input ? input.addDirs : []) ?? []),
          // the folder of all sessions is read-only: another live session's folder cannot be changed from this box
          join(ohome, AOM_SESSIONS_DIR),
          // GWP-77: the session's own files, a read-only bind inside the writable home
          own.dir,
        ],
        readDirs: input.readDirs ?? [],
        gitDirs: gitCommonDirs(input.cwd),
        mayCommit: opts.mayCommit,
        ...(input.env.AOM_IPC_SOCKET ? { ipcSocket: input.env.AOM_IPC_SOCKET } : {}),
        ...(nuget ? { nugetFallbackDir: nuget } : {}),
        ...(process.platform === 'linux'
          ? { dotnetShmDir: DOTNET_SHM_DIR, pnpmLockDirs: usablePnpmLockDirs() }
          : {}),
      },
      cmd: { bin: cmd.bin, args: cmd.args, env: cmd.env },
    };
    let harness: LaunchedHarness;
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
      process.stderr.write("opencode: started in the runner's Seatbelt box (sandbox-exec)\n");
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
    if ((this.host.platform ?? process.platform) !== 'linux') return 'opencode runs only on Linux here';
    const probe = (this.host.boxProbe ?? (() => devopsBoxProbe(this.host.platform, this.host.pathVar)))();
    if (probe) return probe;
    if (!agent) return null;
    const id = agent.model.split('/')[0] ?? '';
    const p = this.providers(agent.orgId, { provider: id, account: agent.account }).find((x) => x.id === id);
    if (!p || !opencodeRoute(p))
      return `${id || 'the provider'} is not set up on this workstation for DevOps: add its key or endpoint under Workstations > Model providers (the safety box never holds a key)`;
    // GWP-564: the same dry check as the boxed start: the audited model route must be buildable
    const why = this.modelRouteProblem(p, agent.model);
    if (why) return `${id} cannot be carried by the runner's audited model route for DevOps: ${why}`;
    return null;
  }

  /** GWP-564: the credential of the box's model route for `p` (with the test hook's upstream), or why there is none. */
  private boxModelCredential(p: ProviderConfig, model: string): ReturnType<typeof opencodeModelCredential> {
    return opencodeModelCredential(p, model.slice(model.indexOf('/') + 1), this.host.routeUpstream?.(p.id));
  }

  /** GWP-564: why the audited model route of `p` cannot be built (a dry plan without an observer), or null. */
  private modelRouteProblem(p: ProviderConfig, model: string): string | null {
    const m = this.boxModelCredential(p, model);
    if ('problem' in m) return m.problem;
    try {
      modelProxyPlan(m.cred, m.upstream ?? MODEL_UPSTREAM, { serverTools: 'none' });
      return null;
    } catch (e) {
      return e instanceof Error ? e.message : 'the model route could not be built';
    }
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
   * GWP-443: a DevOps request shift or chat turn in the runner's inner safety box (the same plan as Claude Code's inner box):
   * an empty read-only root, only the request folder, the box's config dir and tmp writable, plus the remembered Always
   * folders bound by their checked fd and recorded before the bind; the project's clones read-only; card worktrees not
   * mounted; no Docker; the model only through the proxy's routes (no key in the box). Fails closed.
   *
   * GWP-518: a shift without `devopsBox` (approved work) gets the outer box: the real home read-only, the card worktrees read-only, once and Always folders bound by fd,
   * and the DevOps guard shell over the box's bash, so every command the CLI starts is judged by the same guard, guard file and
   * audit as Claude Code's hook.
   *
   * GWP-565: the outer box also gets, each only where its own protection opens (as Claude Code's outer box, the same helpers):
   * Docker only through the runner's gatekeeper (its socket folder read-only in the box, `DOCKER_HOST` only to it), and the
   * write in the DevOps tools folder (`devops` read-write by checked fd, pinned versions read-only). The inner box and chats
   * never get either.
   *
   *
   * GWP-563: a read-only scan (`devopsGuard.readOnlyScan`) is always the inner level, with no write grant, Docker, tool write
   * or outer egress (refused, never narrowed), and the guard shell holding the scan allowlist and its audit; its scratch is
   * the request folder. Release prep runs outside any box and is refused before this.
   */
  private async startBoxed(input: ShiftStartInput | ChatStartInput, chat: boolean): Promise<RuntimeSession> {
    const shift = chat ? undefined : (input as ShiftStartInput);
    const scan = shift?.devopsGuard?.readOnlyScan === true;
    // a scan is always the inner level
    const outer = shift !== undefined && !shift.devopsBox && !scan;
    // the levels with the guard shell: the outer box, and a scan in the inner box
    const guarded = outer || scan;
    // GWP-566: a release prep runs in the outer box narrowed for it (no grants, no tool folder, no Docker, no credentials)
    // (judged by the shift's kind, not its level: a prep asking for the inner box is refused by the backstop below)
    const prep = shift !== undefined && opencodeDevopsWork(shift) === 'prep';
    const prepBox = prep ? shift?.releasePrepBox : undefined;
    if (shift && scan) {
      // GWP-563 backstop: a read-only scan gets no write grant, no Docker, no tool write and no outer egress
      if (
        !shift.devopsBox ||
        shift.alwaysWriteFolders?.length ||
        shift.onceWriteFolders?.length ||
        shift.dockerGate ||
        shift.toolchainWrite ||
        shift.outerEgress
      )
        throw new Error(
          `runtime_role_refused: ${devopsGuaranteeProblem(['grants'], 'a read-only scan gets no write grant, Docker, tool write or outer network: it runs only in the inner box')}`,
        );
      const refusal = devopsWorkProblem(OPENCODE_RUNTIME, '', 'scan', this.guardShellEnv());
      if (refusal) throw new Error(`runtime_role_refused: ${refusal}`);
    }
    if (shift && prep) {
      // GWP-566 backstop: before any folder, tool write or gatekeeper is opened
      const problem = releasePrepBoxProblem(shift);
      if (problem) throw new Error(`runtime_role_refused: ${devopsGuaranteeProblem(['approval'], problem)}`);
    }
    if (shift && outer) {
      const refusal = devopsWorkProblem(OPENCODE_RUNTIME, '', prep ? 'prep' : 'outer', this.guardShellEnv());
      if (refusal) throw new Error(`runtime_role_refused: ${refusal}`);
    }
    const missing = this.boxMissing({
      model: input.agent.model,
      ...(input.orgId ? { orgId: input.orgId } : {}),
      ...(input.account ? { account: input.account } : {}),
    });
    if (missing) throw new Error(`the safety box for DevOps cannot start on this computer: ${missing}`);
    // GWP-564: the model only through Claude Code's model proxy plan (one route: the model's provider), fed into the ledger
    // that writes the DevOps audit; a shift never runs without it
    const used = this.providerOf(input.agent.model, input.orgId, input.account);
    const m = this.boxModelCredential(used, input.agent.model);
    if ('problem' in m) throw opencodeModelRouteRefusal(used.id, m.problem);
    const audit = shift ? boxAuditOf(shift) : undefined;
    if (shift && !audit)
      throw opencodeModelRouteRefusal(used.id, 'the runner did not attach the model-call audit to this box');
    const ledger = new ModelLedger({
      ...ledgerAuditOptions(audit),
      dialect: m.dialect,
      shellTools: ['bash'],
    });
    let plan: ModelProxyPlan;
    try {
      plan = modelProxyPlan(m.cred, m.upstream ?? MODEL_UPSTREAM, {
        serverTools: 'none',
        observe: ledger.observer(),
      });
    } catch (e) {
      throw opencodeModelRouteRefusal(
        used.id,
        e instanceof Error ? e.message : 'the model route could not be built',
      );
    }
    const bin = this.boxedBin();
    const requestId = 'shiftId' in input ? (input.boxRequestId as string) : `chat-${input.chatId}`;
    const agentDir = dirname(input.sandbox.home);
    const configDir = boxConfigDir(agentDir, outer ? 'outer' : 'inner', requestId);
    const tmp = join(input.sandbox.tmp, requestId);
    mkdirSync(tmp, { recursive: true, mode: 0o700 });
    mkdirSync(configDir, { recursive: true, mode: 0o700 });
    // the guard file and guard shell (outer box, scan) sit beside the config dir, read-only in the box: the session cannot rewrite them
    const guardDir = `${configDir}.guard`;
    if (guarded) rmSync(guardDir, { recursive: true, force: true });
    const boxHome = join(configDir, 'home');
    mkdirSync(boxHome, { recursive: true, mode: 0o700 });
    const ohome = join(configDir, 'opencode');
    for (const d of ['config', 'data', 'cache', 'state'].map((x) => join(ohome, x)))
      mkdirSync(d, { recursive: true, mode: 0o700 });
    const root = this.paths?.root ?? dirname(dirname(agentDir));
    const script = selfCommand('aom').at(-1);
    const aomReadPaths = [this.paths?.bin ?? join(root, 'bin'), ...(script ? [dirname(script)] : [])];
    const toolchainDirs = toolchainReadPaths(
      [...this.cfg.toolchainPaths, ...(input.toolchainReadDirs ?? [])],
      process.execPath,
      this.realHome(),
    );
    const boxReadOnly = 'shiftId' in input ? (input.boxReadOnly ?? []) : [];
    const planBase: BoxPlanInput = {
      level: outer ? 'outer' : 'inner',
      requestDir: input.cwd,
      configDir,
      tmp,
      aomReadPaths,
      plumbingReadPaths: guarded ? [guardDir, ...boxReadOnly] : boxReadOnly,
      claudeBin: bin.real,
      cliInstallDirs: opencodeInstallDirs(bin.real),
      toolchainReadDirs: toolchainDirs,
      // GWP-566: release prep reads its clone (the worktree's objects and admin dir) read-only
      cloneDirs: [...new Set([...(input.readDirs ?? []), ...(prepBox ? [prepBox.clone] : [])])],
      ...(input.env.AOM_IPC_SOCKET ? { ipcSocket: input.env.AOM_IPC_SOCKET } : {}),
      ...(outer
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
    const nl = {
      home: this.realHome(),
      policyRoot: localPolicyDir(),
      worktrees: join(root, 'worktrees'),
      runnerRoot: root,
    };
    const grantCtx = (): GrantContext => {
      const plain = boxSandbox(planBase);
      return {
        roots: shift?.ceilingRoots ?? [],
        nl,
        avoid: [
          ...new Set([
            ...harnessMounts(plain).map((m) => m.dest),
            ...plain.readonly,
            ...plain.writable,
            configDir,
            tmp,
            input.cwd,
            ...(guarded ? [guardDir] : []),
            ...systemRoBinds(),
            ...toolchainDirs,
            toolchainsRoot(accountHome()),
            ...(shift?.toolchainWrite ? [shift.toolchainWrite.root] : []),
          ]),
        ],
        accountHome: accountHome(),
        extraDeny: devopsGrantExtraDeny(),
      };
    };
    // the remembered Always folders (shifts only: a chat has no grants), with the same checks and record as Claude Code's
    let grants: OpenedGrants | undefined;
    let grantContext: GrantContext | undefined;
    let guard: { cfg: GuardConfig; file: string; shell: string } | undefined;
    let grantDirs: string[] = [];
    let pathGrant: NonNullable<GuardConfig['pathGrant']> | undefined;
    // gate-fixes-3 (B1, REVIEW B-1), GWP-565: the outer box's tool-folder write, before the guard file (the writer entry
    // first, then the pinned subroots read fresh); null where the "download tools" tick is off or the folder checks fail.
    // The inner box and chats never get it (the supervisor sends `toolchainWrite` and `dockerGate` for outside runs only).
    const tcw: OpenedToolchainWrite | null =
      shift && outer && !prep
        ? openOuterToolchainWrite(shift.toolchainWrite, {
            platform: this.host.platform ?? process.platform,
            shiftId: shift.shiftId,
            policyDir: localPolicyDir(),
            nl,
            ...(this.host.afterToolchainWriter ? { afterWriter: this.host.afterToolchainWriter } : {}),
          })
        : null;
    const dropToolWrite = () => {
      for (const f of tcw?.folders.splice(0) ?? []) f.close();
      tcw?.release();
    };
    // the outer box's guard configuration: the same builder and the same Docker route and tool write as Claude Code's
    const outerGuardConfig = (
      s: ShiftStartInput,
      dirs: string[],
      pg: NonNullable<GuardConfig['pathGrant']>,
    ) =>
      devopsGuardConfig({
        paths: this.paths,
        realHome: this.realHome(),
        guard: s.devopsGuard,
        kind: 'shift',
        sandbox: s.sandbox,
        dockerRoute: { kind: 'outer', docker: !!s.dockerGate },
        toolchainWrite: tcw?.write ?? null,
        grants: { dirs, pathGrant: pg },
      });
    const always = shift ? (shift.alwaysWriteFolders ?? []) : [];
    try {
      if (shift && prep) {
        // GWP-566: release prep opens no grant folder (its worktree, the cwd, is its only writable work folder, never recorded)
        pathGrant = { roots: [], boxHome, deny: devopsGrantExtraDeny(), unavailable: PREP_WRITE_TEXT };
      } else if (shift && outer) {
        // the outer box: once (re-derived from the approved commands by the guard) and Always folders, then the guard file
        // with exactly the folders the box binds (the same order and builder as Claude Code's outer box)
        const spell = (p: string) => pathSpellings(p, this.realHome());
        pathGrant = {
          roots: (shift.ceilingRoots ?? []).flatMap(spell),
          boxHome,
          deny: devopsGrantExtraDeny(),
        };
        grantContext = grantCtx();
        const base = outerGuardConfig(shift, [], pathGrant);
        if (!base) throw new Error('the DevOps guard could not be attached to the outer box');
        grants = openBoxGrants(
          shift,
          base,
          grantContext,
          shift.alwaysWriteFolders ?? shift.devopsGuard?.access?.allowedPaths ?? [],
          this.paths?.root,
        );
        grantDirs = [...grants.always, ...grants.once].map((f) => f.real);
      } else if (always.length && shift) {
        grants = openBoxGrants(shift, undefined, grantCtx(), always, this.paths?.root);
      }
    } catch (err) {
      dropToolWrite();
      throw err;
    }
    // gate-fixes-3 (R2-3, S6): the tool-folder fds come after every Desk folder grant, so a grant covering the tool folder
    // can never re-open a pinned version read-write (bubblewrap applies the fd binds in this order)
    const opened: Array<OpenedGrants['always'][number] | OpenedToolchainWrite['folders'][number]> = outer
      ? [...(grants?.always ?? []), ...(grants?.once ?? []), ...(tcw?.folders.splice(0) ?? [])]
      : (grants?.always ?? []);
    // R4-B2: Docker only through the gatekeeper (started below, closed with the session or on a failed start)
    let docker: BoxDockerGate | undefined;
    try {
      if (shift && outer && pathGrant) {
        const cfg = outerGuardConfig(shift, grantDirs, pathGrant);
        if (!cfg) throw new Error('the DevOps guard could not be attached to the outer box');
        const file = writeDevopsGuardFile(guardDir, cfg, 'shift');
        const shell = writeDevopsGuardShell(guardDir, {
          realShell: GUARD_REAL_SHELL_IN_BOX,
          guardFile: file,
          aom: selfCommand('aom'),
        });
        guard = { cfg, file, shell };
      } else if (shift && scan) {
        // GWP-563: the scan's guard: the read-only allowlist and audit, its scratch the request folder (the devops-done file check)
        const cfg = devopsGuardConfig({
          paths: this.paths,
          realHome: this.realHome(),
          guard: shift.devopsGuard,
          kind: 'shift',
          sandbox: { home: boxHome, scratch: input.cwd, tmp },
          dockerRoute: { kind: 'none' },
          toolchainWrite: null,
        });
        if (!cfg?.readOnlyScan) throw new Error('the DevOps scan guard could not be attached to the box');
        const file = writeDevopsGuardFile(guardDir, cfg, 'shift');
        const shell = writeDevopsGuardShell(guardDir, {
          realShell: GUARD_REAL_SHELL_IN_BOX,
          guardFile: file,
          aom: selfCommand('aom'),
        });
        guard = { cfg, file, shell };
      }
      // REVIEW S5: a card worktree is only ever bound read-only into a container (devops-launch.ts)
      if (shift && outer && shift.dockerGate)
        docker = await startBoxDockerGate(shift.dockerGate, {
          cwd: input.cwd,
          worktrees: join(root, 'worktrees'),
        });
      const boxPlan = boxSandbox({
        ...planBase,
        // the gatekeeper's folder (its socket) read-only in the box; the real daemon socket is never bound
        ...(docker ? { plumbingReadPaths: [...(planBase.plumbingReadPaths ?? []), docker.dir] } : {}),
        ...(opened.length
          ? {
              fdBinds: opened.map((f, i) => ({
                fdIndex: 3 + i,
                real: f.real,
                // a pinned tool version is bound read-only
                writable: f.writable !== false,
              })),
            }
          : {}),
      });
      const sandboxPlan = guard
        ? { ...boxPlan, guardShell: { shim: guard.shell, real: realShellPath() } }
        : boxPlan;
      const instructions = `${input.instructionsMarkdown ?? ''}${boxGrantLines(grants, boxHome, this.realHome(), prep ? PREP_WRITE_TEXT : undefined)}`;
      const agentsFile = join(configDir, 'AGENTS.md');
      writeFileAtomic(agentsFile, instructions);
      const cmd = buildOpencodeCommand(
        {
          prompt: chat ? (input as ChatStartInput).message : (input as ShiftStartInput).prompt,
          model: input.agent.model,
          ...(input.resumeSessionId ? { resumeSessionId: input.resumeSessionId } : {}),
          sessionEnv: { ...this.sessionEnv(input), HOME: boxHome, TMPDIR: tmp },
          configContent: {
            $schema: 'https://opencode.ai/config.json',
            // GWP-564: only the model's provider, its key the route's bearer; titles go to the same model (and path)
            enabled_providers: [used.id],
            provider: opencodeBoxProviderConfig(used, plan),
            model: input.agent.model,
            small_model: input.agent.model,
            autoupdate: false,
            share: 'disabled',
            permission: opencodeBoxPermission(input.agent.permissions, input.agent.roleKey),
            instructions: [agentsFile],
          },
          ohome,
        },
        this.cfg,
        this.parentEnv(),
      );
      const env: Record<string, string> = { ...cmd.env };
      if (guard) {
        // for the agent's information (the guard shell has the file baked in); git over ssh only through the egress proxy,
        // and only in the outer box (a scan has no push)
        env.AOM_DEVOPS_GUARD = guard.file;
        // GWP-566: release prep never pushes and has no ssh path at all
        if (outer && !prep) env.GIT_SSH_COMMAND = sshThroughProxy(BRIDGE_PORT);
      }
      // the marker that lets a nested shell skip the guard is never in the CLI's environment
      delete env[GUARDED_MARKER];
      if (outer) {
        // R4-B2: the outer box reaches Docker only through the gatekeeper; an inherited daemon address or context never
        // passes into the box
        delete env.DOCKER_HOST;
        delete env.DOCKER_CONTEXT;
        if (docker) Object.assign(env, docker.env);
      }
      const routes = [plan.route];
      const egress = outer && !prep ? shift?.outerEgress : undefined;
      // GWP-519: only the owner's entries the box's model routes go to (never the rest of the list)
      const privateEndpoints = [
        ...devopsBoxPrivateEndpoints(routes, this.store?.endpoints() ?? []),
        ...(egress?.privateEndpoints ?? []),
      ];
      const harness = await (this.host.launch ?? launchInHarnessSandbox)({
        routes,
        // S5: no direct line to any model service; the model only through the routes
        cliHosts: [],
        // a scan gets no extra hosts (as Claude Code's scan sandbox)
        extraHosts: scan
          ? []
          : [
              ...this.cfg.extraAllowedDomains,
              ...(egress?.hosts ?? []),
              // gate-fixes-3 (b, S1): GitHub's download hosts, outer box only, and only when the tool-folder write really
              // opened (the "download tools" tick and the folder checks): a dropped grant gets no hosts either
              ...(tcw
                ? impliedHosts([...SHELL_DOMAINS, ...this.cfg.extraAllowedDomains, ...(egress?.hosts ?? [])])
                : []),
            ],
        ...(privateEndpoints.length ? { privateEndpoints } : {}),
        ...(egress?.endpoints.length ? { publicEndpoints: egress.endpoints } : {}),
        ...(this.host.proxyTest ? { proxyTest: this.host.proxyTest } : {}),
        sandbox: sandboxPlan,
        // the install is bound by its real folder: start it by its checked real path
        cmd: { bin: bin.real, args: cmd.args, env },
      });
      const parser = new OpencodeStreamParser({
        model: input.agent.model,
        chat,
        ...(used.apiKey ? { key: { source: used.source ?? 'workstation', provider: used.id } } : {}),
      });
      // gate-fixes-2 S13: a folder the box binds writable that lies in a git clone makes this session a writer there
      const releaseWriters = await holdWriters(opened.filter((f) => f.writable !== false).map((f) => f.real));
      const dk = docker;
      const session = spawnSession({
        otherBranchesFenced: true,
        bin: harness.command.bin,
        args: harness.command.args,
        cwd: input.cwd,
        env: harness.command.env,
        inheritEnv: false,
        ...(opened.length ? { extraFds: opened.map((f) => f.fd) } : {}),
        input: cmd.stdin,
        parseLine: (l) => parser.parseLine(l),
        usage: () => parser.usage(),
        contextTokens: () => parser.contextTokens(),
        ...(input.logFile ? { logFile: input.logFile } : {}),
        exitError: () => (parser.resultError ? `opencode: ${parser.resultError}` : undefined),
        // GWP-564: the proxy's view (the upstream status, outside the box) first
        authFailure: (_stderr) => ledger.authFailed || parser.authFailure,
        usageLimit: (stderr) =>
          ledger.usageLimit() ??
          opencodeUsageLimit(parser.usageLimitText ?? '', this.host.now?.()) ??
          opencodeUsageLimit(stderr, this.host.now?.()),
        onExit: async () => {
          try {
            await harness.cleanup();
          } finally {
            rmSync(agentsFile, { force: true });
            if (guarded) rmSync(guardDir, { recursive: true, force: true });
            await releaseWriters();
            tcw?.release();
            await dk?.close();
          }
        },
      });
      // the session owns the gatekeeper from here (closed in onExit)
      docker = undefined;
      // B5: the guard the runner wrote, kept in memory for the runner's own judgement of a held or refused command
      return guard
        ? Object.assign(session, {
            guardConfig: guard.cfg,
            ...(grantContext ? { grantContext } : {}),
            ...(grantDirs.length ? { grantFolders: grantDirs } : {}),
          })
        : session;
    } catch (err) {
      if (guarded) rmSync(guardDir, { recursive: true, force: true });
      await docker?.close();
      tcw?.release();
      throw err;
    } finally {
      // the child holds its own copies of the fds after spawn
      for (const f of opened) f.close();
    }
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
      const ceo = harnessCeoProfile({ ...input, chat: false });
      return this.run(input, {
        prompt: input.prompt,
        chat: false,
        readOnlyCwd: false,
        mayCommit: false,
        perms: ceo.perms,
        roleKey: input.agent.roleKey,
        extraHosts: ceo.extraHosts,
      });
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
