import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { homedir, tmpdir, userInfo } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import {
  type AgentPermissions,
  CODEX_DEVOPS_PROVEN_VERSIONS,
  CODEX_DEVOPS_TOOL_FORM_REFUSED,
  CODEX_RUNTIME,
  codexRoleProblem,
  devopsMacRuntimeText,
  devopsRuntimeProblem,
  devopsUnboxedProblem,
  devopsVersionProblem,
  isDevopsRole,
  isPathLimitedEdit,
  pathLimitedEditRefusal,
  RUNTIME_GUARANTEES,
  type RuntimeEnvironment,
} from '@aom/shared';
import { execa } from 'execa';
import { CodexLatch, codexResponseGate, type GateLedger } from '../box/codex-exec-gate.ts';
import { KEEP_NOTHING, type KeepRule, resetBoxDir, roOverlay } from '../box/config-dir.ts';
import { devopsBoxProbe, devopsGuardShellProbe } from '../box/devops-launch.ts';
import { stripShellStartupEnv } from '../box/guard-shell.ts';
import {
  type HarnessBoxCli,
  type HarnessModelRoute,
  harnessDevopsRefusal,
  launchHarnessDevopsBox,
  modelRouteProblem,
} from '../box/harness-devops-box.ts';
import { PROVIDER_UPSTREAMS } from '../box/launch.ts';
import { launchMacScopedBox, macHiddenReads, probeMacScopedBox } from '../box/macos-launch.ts';
import { codexAomOnlyRequestFilter, codexDeclaredFunctions } from '../box/model-filter.ts';
import { boxPath, pinGitCommandScope } from '../box/tool-pins.ts';
import { leaseSkills, SKILLS_MANIFEST, type SkillLease } from '../capabilities/live-skills.ts';
import type { CodexRuntimeConfig } from '../config.ts';
import type { ProviderStore } from '../direct/store.ts';
import { protectedGitPaths, refFence, stableRefFence } from '../git/harden.ts';
import type { RunnerPaths } from '../paths.ts';
import type { ProbeDirs, probeAgentBoxWrites } from '../sandbox/agent-box-probe.ts';
import type { BoxWriteCheck, WriteCheckQueue } from '../sandbox/box-write-check.ts';
import { type EgressRoute, RouteCredentialError } from '../sandbox/egress-proxy.ts';
import { guardShellPaths, realShellPath } from '../sandbox/harness-sandbox.ts';
import { withProxyEnv } from '../sandbox/java-proxy.ts';
import { type ShieldProbe, shieldCommand } from '../sandbox/main-clone-shield.ts';
import {
  harnessWriteScope,
  type PathLimitedEnforcement,
  pathLimitedEnforcement,
  scopedLauncherFor,
  withWriteScope,
} from '../sandbox/path-limited.ts';
import { runtimeWriteCheck } from '../sandbox/runtime-write-check.ts';
import { agentTmpRoot, DOTNET_SHM_DIR, usablePnpmLockDirs, userNugetPackages } from '../sandbox/sandbox.ts';
import type { WriteScope } from '../sandbox/write-scope.ts';
import { registerSecret } from '../secrets/redact.ts';
import { selfCommand } from '../shims.ts';
import { toolchainsRoot } from '../toolchain/user-install.ts';
import { type BinLookup, lookupBin } from './bin-lookup.ts';
import { ceoReadBoxFallback, harnessReadBoxMissing, isCeoReadBoxShift, warnReadBox } from './ceo-read-box.ts';
import {
  agentEnv,
  BRANCH_MOVING_DENIED,
  GIT_PUSH_DENIED,
  homeSecretsOf,
  inside,
  STASH_REMOVING_DENIED,
  scopedVaultHidden,
  shellDeny,
  toolchainReadPaths,
} from './claude-policy.ts';
import {
  AOM_SESSIONS_DIR,
  type OwnSessionDir,
  openSessionDir,
  writeFileAtomic,
} from './claude-session-settings.ts';
import { CodexStreamParser, codexUsageLimit, isCodexAuthFailureText } from './codex-stream-parser.ts';
import { harnessCeoProfile, isCeoSession } from './harness-ceo.ts';
import {
  BRIDGE_PORT,
  type HarnessLaunch,
  harnessTestServices,
  type LaunchedHarness,
  launchInHarnessSandbox,
  probeHarnessSandbox,
} from './harness-session.ts';
import { CODEX_DEF, type LoginAccountRegistry } from './login-accounts.ts';
import {
  ACCOUNT_REMOVED,
  CROSSED_SIGN_OUT,
  copyGeneration,
  dropSignedOutCopies,
  harvestBlocked,
  mainSignedOut,
  noteMainSignedIn,
  removeHomeCopiesLocked,
  removeMainCopiesLocked,
  setCopyGeneration,
  signOutGeneration,
} from './login-copies.ts';
import { withLoginLock } from './login-lock.ts';
import { spawnSession } from './process-session.ts';
import { SECRET_FILE_GLOBS } from './read-only-dirs.ts';
import { START_FAILURE, startFailure } from './start-failure.ts';
import type {
  AccountGate,
  ChatStartInput,
  RuntimeAdapter,
  RuntimeCapabilities,
  RuntimeSession,
  ScopedVaultInput,
  ShiftStartInput,
} from './types.ts';

/**
 * The Codex CLI runtime. Verified against codex-cli 0.163.0 (npm `@openai/codex`, github.com/openai/codex tag rust-v0.163.0,
 * 2026-10-15); the sources of each fact are in docs/RUNNER.md, "Codex CLI runtime". In short:
 *
 * - `codex exec --json` prints one JSON event per line (`codex-rs/exec/src/exec_events.rs`); `exec` never asks for approval
 *   (headless default `approval_policy = never`, also set here). `resume <id> -` continues a thread by id; the prompt is read
 *   from stdin when it is `-`, which keeps a big prompt out of argv.
 * - The sandbox is a PERMISSION PROFILE (`default_permissions` + `[permissions.<name>]`, learn.chatgpt.com/docs/permissions):
 *   a deny-by-default filesystem (`:minimal` plus the paths listed), `network.enabled = false`. A profile and `--sandbox` /
 *   `sandbox_mode` do not combine, so `--sandbox` is never passed. `codex sandbox <cmd>` runs a command under the same config
 *   and is how the runner checks the sandbox works (`probeSandbox`).
 * - `CODEX_HOME` (default `~/.codex`) holds `auth.json`, `AGENTS.md` (global instructions), `rules/*.rules` (execpolicy), the
 *   rollout files of threads (`sessions/`). Each agent gets its own, so the owner's `~/.codex` is never read.
 * - Skills: `$HOME/.agents/skills` is the USER scope (the agent's private HOME); `<repo>/.agents/skills` is REPO scope.
 * - Every `-c key=value` value is parsed as TOML, so the whole per-session policy travels in argv and `CODEX_HOME` holds only
 *   state that is the same for every session of the agent (several chats of one agent can run at the same time).
 */
export const CODEX_VERIFIED_VERSION = '0.163.0';
/** The oldest version the profile syntax and `--strict-config` below were checked on. */
export const CODEX_MIN_VERSION: readonly [number, number, number] = [0, 163, 0];

type CodexConfig = Omit<CodexRuntimeConfig, 'accounts'> & {
  accounts?: CodexRuntimeConfig['accounts'];
  bin: string;
};
type SandboxInfo = Pick<ShiftStartInput['sandbox'], 'home' | 'configDir' | 'scratch' | 'tmp' | 'cacheRoot'>;

// ------------------------------------------------------------------------------------------------ TOML for `-c`

/** A TOML value for `-c key=value` (inline tables, quoted keys). JSON string escapes are valid TOML basic-string escapes. */
export function tomlValue(v: unknown): string {
  if (typeof v === 'string') return JSON.stringify(v);
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (typeof v === 'number') return String(v);
  if (Array.isArray(v)) return `[${v.map(tomlValue).join(', ')}]`;
  if (v && typeof v === 'object')
    return `{${Object.entries(v)
      .filter(([, x]) => x !== undefined)
      .map(([k, x]) => `${JSON.stringify(k)} = ${tomlValue(x)}`)
      .join(', ')}}`;
  throw new Error(`cannot write ${typeof v} as TOML`);
}

// ------------------------------------------------------------------------------------------------ locations

/** The agent's private Codex home: `agents/<id>/codex`, next to the Claude config dir. State shared by its sessions only. */
export const codexHomeOf = (sandbox: Pick<SandboxInfo, 'configDir'>): string => {
  // one Codex home per account per agent (S-A), like the Claude config dir: `codex` for main, `codex-acct-<key>` for a named account
  const m = /^claude-acct-(.+)$/.exec(basename(sandbox.configDir));
  return join(dirname(sandbox.configDir), m ? `codex-acct-${m[1]}` : 'codex');
};

/** The main account's login folder: `loginDir`, else `$CODEX_HOME`, else `~/.codex`. */
export function codexMainFolder(
  cfg: { loginDir?: string | undefined } | undefined,
  home: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return cfg?.loginDir ? expandHome(cfg.loginDir, home) : (env.CODEX_HOME ?? join(home, '.codex'));
}

/** Codex's USER-scope skills folder, inside the agent's private HOME (never the card worktree or repository). */
export const codexSkillsDirOf = (sandbox: Pick<SandboxInfo, 'home'>): string =>
  join(sandbox.home, '.agents', 'skills');

const expandHome = (p: string, home: string): string => (p.startsWith('~') ? join(home, p.slice(1)) : p);

/**
 * Is `name` an executable file on PATH, or the given absolute path? Returns its absolute path. runner-bare-bin: through
 * `lookupBin` after the `~` expansion: a relative path with a slash, a relative PATH entry and a non-executable first match
 * are refused, and R3 applies (nobody but this user or root can change the binary or a folder above it). No runtime roots
 * are forbidden here (that is the box's rule R2).
 */
export function findBinary(
  name: string,
  pathVar: string = process.env.PATH ?? '',
  home: string = homedir(),
): string | undefined {
  const r = lookupBin(expandHome(name, home), pathVar, {
    uid: typeof process.geteuid === 'function' ? process.geteuid() : null,
  });
  return r.ok ? r.path : undefined;
}

/**
 * Registration check (adapters/registry.ts): the configured `codex` binary, or the one on PATH. Undefined (the runtime is not
 * registered) when the runtime is disabled, the platform has no Codex sandbox this adapter supports, or no binary is found.
 * Under tests and the mock runtime a binary on PATH is NOT picked up (a real `codex` would spend tokens): only an explicit `bin`.
 */
export function detectCodex(
  cfg: CodexRuntimeConfig | undefined,
  opts: { platform?: NodeJS.Platform; pathVar?: string; home?: string; blocked?: boolean } = {},
): string | undefined {
  if (cfg?.enabled === false) return undefined;
  if ((opts.platform ?? process.platform) !== 'linux' && (opts.platform ?? process.platform) !== 'darwin')
    return undefined;
  if (opts.blocked && !cfg?.bin) return undefined;
  return findBinary(cfg?.bin ?? 'codex', opts.pathVar, opts.home);
}

/** The folder with the codex install, readable inside the sandbox (the sandbox helper re-executes the codex binary). */
export function codexInstallDirs(bin: string): string[] {
  let real = bin;
  try {
    real = realpathSync(bin);
  } catch {
    /* keep the path as given */
  }
  const out = new Set<string>([dirname(real)]);
  // npm layout: <pkg>/bin/codex.js next to <pkg>/vendor/<triple>/bin/codex
  let d = dirname(real);
  for (let i = 0; i < 4; i++) {
    const pj = join(d, 'package.json');
    if (existsSync(pj)) {
      try {
        const name = (JSON.parse(readFileSync(pj, 'utf8')) as { name?: string }).name ?? '';
        if (name === '@openai/codex' || name.startsWith('@openai/codex')) {
          out.add(d);
          // npm keeps the platform binary (`@openai/codex-linux-x64`) next to the package, in the same scope folder
          if (dirname(d).endsWith(`${sep}@openai`)) out.add(dirname(d));
          // pnpm keeps the platform binary (`@openai/codex-linux-x64`) in a sibling folder of its store: <store>/.pnpm
          const k = real.indexOf(`${sep}.pnpm${sep}`);
          if (k > 0) out.add(real.slice(0, k + `${sep}.pnpm`.length));
        }
      } catch {
        /* not a package */
      }
      break;
    }
    d = dirname(d);
  }
  return [...out];
}

// ------------------------------------------------------------------------------------------------ the sandbox profile

export interface CodexProfileInput {
  cwd: string;
  /** The working folder is read-only: no edit tool, or a chat. */
  readOnlyCwd: boolean;
  sandbox: Pick<SandboxInfo, 'home' | 'scratch' | 'tmp' | 'cacheRoot'>;
  /** The main repositories' `.git` dirs of a linked worktree (claude-policy `gitDirsOf`). */
  gitDirs: string[];
  /** The agent commits: the worktree's own admin dir, objects, refs and logs become writable (never config or hooks). */
  mayCommit: boolean;
  readDirs: string[];
  addDirs: string[];
  toolchainReadPaths: string[];
  aomReadPaths: string[];
  codexReadPaths: string[];
  nugetFallbackDir?: string;
  dotnetShmDir?: string;
  /** pnpm 12's fixed lock folders under /tmp that passed `usablePnpmLockDirs` (Linux); writable. */
  pnpmLockDirs?: string[];
  /**
   * The OS the profile is enforced on (default `process.platform`). On Linux Codex builds a new bubblewrap per command from
   * this fixed table: a branch deleted during the session would be re-created on the host as an empty mount point (GWP-480).
   */
  platform?: NodeJS.Platform;
  /**
   * Linux: the session runs inside the main-clone shield, which binds the other branches read-only once at its start
   * (`branchRefFence`, sandbox/main-clone-shield.ts). GWP-538: off macOS the table keeps only the stable ref fence whether
   * shielded or not (a per-command bind of a branch path plants empty files); without the shield the session reports
   * `otherBranchesFenced: false` and the runner undoes other cards' branch changes at the end of the shift. macOS Seatbelt
   * creates nothing: always the whole fence. Kept for the record; it no longer changes the table.
   */
  shielded?: boolean;
  /** The owner's real home (default: the OS user's): its secret paths are denied even inside a folder the table opens. */
  realHome?: string;
  /**
   * Card shifts: vault clones (in `readDirs`) of which the other projects' folders and the `.git` are denied
   * (`scopedVaultHidden`); if that list cannot be made, the whole clone is denied (fail closed). Absent: as before.
   */
  scopedVaults?: ScopedVaultInput[];
}

/** `<repo>/.git/worktrees/<name>` of a linked worktree (read from its `.git` file), if `cwd` is one. */
export function gitAdminDirOf(cwd: string): string | undefined {
  try {
    const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(join(cwd, '.git'), 'utf8'));
    return m?.[1] ? resolve(cwd, m[1].trim()) : undefined;
  } catch {
    return undefined;
  }
}

type Access = 'read' | 'write' | 'deny';

/**
 * The `[permissions.aom.filesystem]` table. Everything not named is invisible to the shell (deny-by-default: the owner's home,
 * the runner's data dir with its token and secrets, the other agents' folders, this agent's own Codex home with `auth.json`).
 * Deny beats write beats read for the same path (docs). Pure; unit tested.
 */
export function codexFilesystem(i: CodexProfileInput): Record<string, unknown> {
  const fs: Record<string, Access> = {};
  const set = (path: string, access: Access): void => {
    const p = resolve(path);
    const rank = { read: 0, write: 1, deny: 2 };
    const cur = fs[p];
    if (!cur || rank[access] > rank[cur]) fs[p] = access;
  };
  fs[':minimal'] = 'read';
  for (const p of [i.sandbox.home, i.sandbox.tmp]) set(p, 'write');
  // The user-scope skills folder is filled by the runner (unsandboxed) before each session: the shell reads it, never writes it.
  set(join(i.sandbox.home, '.agents'), 'read');
  if (i.sandbox.cacheRoot) set(i.sandbox.cacheRoot, 'write');
  // The scratch folder: writable unless it IS the (read-only) working folder.
  if (!(i.readOnlyCwd && (inside(i.sandbox.scratch, i.cwd) || inside(i.cwd, i.sandbox.scratch))))
    set(i.sandbox.scratch, 'write');
  for (const p of [...i.toolchainReadPaths, ...i.aomReadPaths, ...i.codexReadPaths]) set(p, 'read');
  for (const p of [...i.addDirs, ...i.readDirs]) set(p, 'read');
  if (i.nugetFallbackDir) set(i.nugetFallbackDir, 'read');
  if (i.dotnetShmDir) set(i.dotnetShmDir, 'write');
  for (const p of i.pnpmLockDirs ?? []) set(p, 'write');
  // No socket here: the aom CLI is excluded from the sandbox by an execpolicy `allow` rule (see `codexRules`), because a Unix
  // socket cannot be connected from inside Codex's network-restricted sandbox (connect() fails with EPERM, verified on 0.163.0).
  // Reference repositories keep their secret files unreadable (the same names as read-only-dirs.ts). Matches are fixed when
  // the sandboxed process starts (docs): a file created later is not covered.
  for (const d of i.readDirs) for (const g of SECRET_FILE_GLOBS) set(join(d, '**', g), 'deny');
  // GWP-658: a card shift's vault clone without the other projects' folders and its `.git` (a deny covers the subtree). A
  // missing path needs nothing and a symbolic link is left alone (its target governs); a list that cannot be made denies
  // the whole clone.
  for (const v of i.scopedVaults ?? []) {
    let deny: string[];
    try {
      deny = scopedVaultHidden(v, { strict: true }).filter((h) => {
        try {
          return !lstatSync(h).isSymbolicLink();
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
          throw err;
        }
      });
    } catch {
      deny = [v.dir];
    }
    for (const h of deny) set(h, 'deny');
  }
  // Git: a linked worktree commits into <repo>/.git/worktrees/<name>, objects, refs and logs; config and hooks stay read-only.
  const admin = gitAdminDirOf(i.cwd);
  for (const common of i.gitDirs) {
    set(common, 'read');
    if (i.mayCommit && !i.readOnlyCwd && admin) {
      for (const p of [admin, join(common, 'objects'), join(common, 'refs'), join(common, 'logs')])
        set(p, 'write');
    }
  }
  // gate-fixes-2 S7: the ref fence is read-only inside the writable refs (more specific paths win). Off macOS only the part
  // that never disappears during a session, shielded or not (GWP-538): Codex binds this table again for every command, and
  // a sibling branch deleted during the session would come back as an empty file under refs/heads. The shield fences the
  // other branches; without it the runner puts their changes back at the end of the shift (shifts/other-branches.ts).
  if (i.gitDirs.length)
    for (const p of (i.platform ?? process.platform) !== 'darwin' ? stableRefFence(i.cwd) : refFence(i.cwd))
      fs[resolve(p)] = fs[resolve(p)] === 'deny' ? 'deny' : 'read';
  // The same git paths the harness box and the claude policy keep read-only (git, run later outside the sandbox, reads them and
  // some of what they hold starts programs): the worktree's `.git` file and the admin dir's commondir, gitdir, config,
  // config.worktree and hooks. More specific than the writable admin dir / working folder above, so they win there; never
  // downgrades a deny.
  for (const p of protectedGitPaths(i.cwd)) {
    const abs = resolve(p);
    if (fs[abs] !== 'deny') fs[abs] = 'read';
  }
  // A secret folder or file inside a folder opened above stays hidden (a deny beats the wider read or write).
  const opened = Object.keys(fs).filter((k) => k.startsWith('/') && fs[k] !== 'deny');
  for (const s of homeSecretsOf(i.realHome ?? homedir(), undefined, [i.sandbox.home]))
    if (opened.some((o) => o !== s && inside(s, o))) fs[resolve(s)] = 'deny';
  return fs;
}

/** The whole `permissions.aom` table. The working folder is the workspace root (`--cd`). */
export function codexPermissions(i: CodexProfileInput): Record<string, unknown> {
  const fs = codexFilesystem(i);
  return {
    filesystem: { ...fs, ':workspace_roots': { '.': i.readOnlyCwd ? 'read' : 'write' } },
    network: { enabled: false },
  };
}

// ------------------------------------------------------------------------------------------------ execpolicy rules

/**
 * `Bash(git push:*)`-style rules as Codex `prefix_rule`s. Defence in depth only: the structure (no network, a read-only or
 * worktree-only filesystem) is what holds, because Codex matches a command's leading words after splitting a simple shell
 * script, and a pattern with a wildcard in the middle (`git -C * push`) has no equivalent.
 */
export function codexRules(
  p: Pick<AgentPermissions, 'deniedShellPatterns'>,
  roleKey?: string,
  /** In the runner's harness sandbox `aom` reaches the runner through the box's socket: no rule has to run it outside a sandbox. */
  harness = false,
): string {
  const claude = [
    ...GIT_PUSH_DENIED,
    'Bash(git reset --hard:*)',
    ...STASH_REMOVING_DENIED,
    ...(roleKey === 'builder' ? [] : BRANCH_MOVING_DENIED),
    ...p.deniedShellPatterns.map(shellDeny),
  ];
  const seen = new Set<string>();
  // The aom CLI is the agent's only way to the runner (the sandbox has no network, and a Unix socket cannot be connected from
  // inside it). An `allow` rule runs a matching command OUTSIDE the sandbox without asking, as claude-code's excluded `aom`
  // does: only a standalone `aom ...` command matches, a compound command containing anything else stays sandboxed.
  const lines: string[] = harness ? [] : ['prefix_rule(pattern=["aom"], decision="allow")'];
  for (const r of claude) {
    const m = /^Bash\(([A-Za-z0-9_./ -]+?)(?::\*)?\)$/.exec(r);
    if (!m?.[1] || m[1].includes('*') || m[1].includes('/*')) continue;
    const words = m[1].trim().split(/\s+/);
    const key = words.join(' ');
    if (seen.has(key)) continue;
    seen.add(key);
    lines.push(
      `prefix_rule(pattern=${JSON.stringify(words)}, decision="forbidden", justification="not allowed for this agent")`,
    );
  }
  return `${lines.join('\n')}\n`;
}

// ------------------------------------------------------------------------------------------------ command

export interface CodexCommandInput {
  prompt: string;
  cwd: string;
  model: string;
  effort?: string;
  resumeSessionId?: string;
  /** The variables the agent's shell commands get (and the codex process, besides its own). Never a secret of the runner. */
  shellEnv: Record<string, string>;
  profile: CodexProfileInput;
  /** The role may use web search (Codex's hosted search tool; the shell has no network either way). */
  web: boolean;
  codexHome: string;
}

export interface CodexCommand {
  bin: string;
  args: string[];
  env: Record<string, string>;
  /** The prompt, always on stdin (`-`): it never shows in `ps` and cannot overflow argv. */
  stdin: string;
}

const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

/** A Codex thread id is a UUID. */
const CODEX_THREAD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The environment of the codex process: the allow-listed inherited variables, the session's variables, `CODEX_HOME` and, in
 * `api_key` mode, `CODEX_API_KEY`. Nothing else of the runner's environment (its tokens, `GH_TOKEN`, ssh agent, ...) reaches it.
 */
export function codexProcessEnv(
  shellEnv: Record<string, string>,
  codexHome: string,
  cfg: Pick<CodexRuntimeConfig, 'authMode' | 'apiKey'>,
  parent: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const provider: Record<string, string> = {};
  if (cfg.authMode === 'api_key' && cfg.apiKey) provider.CODEX_API_KEY = cfg.apiKey;
  return agentEnv(shellEnv, provider, parent, { CODEX_HOME: codexHome });
}

/** The exact argv/env of a `codex exec` session (docs/RUNNER.md). Pure; unit tested. */
export function buildCodexCommand(
  input: CodexCommandInput,
  cfg: CodexConfig,
  parent: NodeJS.ProcessEnv = process.env,
): CodexCommand {
  const overrides: Array<[string, unknown]> = [
    // exec never asks; naming it keeps a changed default from turning a refusal into a prompt nobody answers
    ['approval_policy', 'never'],
    ['default_permissions', 'aom'],
    ['permissions.aom', codexPermissions(input.profile)],
    // The shell gets exactly `shellEnv`: no variable of the codex process (its API key, CODEX_HOME) and none of the runner's.
    ['shell_environment_policy', { inherit: 'none', set: input.shellEnv }],
    // `login = true` would run the shell as a login shell, and /etc/profile may rewrite PATH (the aom shim would vanish)
    ['allow_login_shell', false],
    ['web_search', input.web ? 'live' : 'disabled'],
    ['cli_auth_credentials_store', 'file'],
    ['analytics', { enabled: false }],
    ['feedback', { enabled: false }],
    ['check_for_update_on_startup', false],
    ['history', { persistence: 'none' }],
    // A card's rendered instructions are long: the default 32 KiB would cut them silently.
    ['project_doc_max_bytes', 1_048_576],
    // Only the skills the agent is granted: not the ones bundled with Codex.
    ['skills', { bundled: { enabled: false } }],
  ];
  if (cfg.authMode === 'api_key') overrides.push(['forced_login_method', 'api']);
  if (input.effort && EFFORTS.includes(input.effort))
    overrides.push(['model_reasoning_effort', input.effort]);
  const args = [
    'exec',
    '--json',
    '--skip-git-repo-check',
    '--strict-config',
    '--color',
    'never',
    '--cd',
    input.cwd,
    // one argument, so a model name that starts with a dash can never be read as an option
    `--model=${input.model}`,
  ];
  for (const [k, v] of overrides) args.push('-c', `${k}=${tomlValue(v)}`);
  // `--` ends the options: what follows is positional whatever it looks like. A resume id that is not a thread id (a UUID)
  // is not passed on at all: the session starts fresh instead.
  if (input.resumeSessionId && CODEX_THREAD_ID.test(input.resumeSessionId))
    args.push('resume', '--', input.resumeSessionId, '-');
  else args.push('--', '-');
  return {
    bin: cfg.bin,
    args,
    env: codexProcessEnv(input.shellEnv, input.codexHome, cfg, parent),
    stdin: input.prompt,
  };
}

// ------------------------------------------------------------------------------------------------ command (harness sandbox)

export interface CodexHarnessCommandInput {
  prompt: string;
  cwd: string;
  model: string;
  effort?: string;
  resumeSessionId?: string;
  /** The variables the agent's shell commands get (and the codex process, besides its own): the session's, plus the proxy's. */
  shellEnv: Record<string, string>;
  web: boolean;
  codexHome: string;
  /** `key`: Codex is pointed at the runner's proxy route and given a dummy key; the real one is added upstream. */
  auth: 'login' | 'key';
  bridgePort: number;
  /**
   * GWP-576 (the DevOps box): the audited model route (its prefix behind the bridge port) and the per-session bearer Codex
   * sends as its key, in place of the `/openai` stand-in; and Codex pinned to plain function tools (CODEX_BOX_OVERRIDES).
   */
  route?: { prefix: string; bearer: string };
  /** GWP-657: a session that may only run aom: the tools the aom-only gate does not offer are switched off. */
  aomOnly?: true;
  /**
   * GWP-657: the base URL Codex sends its model calls to in login mode (the runner's gated route). Absent: login mode keeps
   * Codex's own URL.
   */
  baseUrl?: string;
}

/**
 * GWP-576: the `-c` overrides of a DevOps box: no JavaScript code mode, no freeform `apply_patch`, no `local_shell`, no web search.
 * GWP-622: Codex models whose catalogue entry says code mode (`gpt-6-*`) ignore `features.code_mode` and still send their commands
 * through the `exec` custom tool, so these overrides no longer keep Codex on plain function tools; the route's Codex profile and
 * response gate (`box/codex-exec-gate.ts`) read that form. They stay for every other model. `--strict-config` refuses a key this
 * Codex does not know (the start fails closed).
 */
export const CODEX_BOX_OVERRIDES: ReadonlyArray<readonly [string, unknown]> = [
  // Codex 0.163 knows these two; `features.local_shell` and `include_apply_patch_tool` stop it under --strict-config
  ['features.code_mode', false],
  ['features.apply_patch_freeform', false],
  // GWP-622: the keys Codex 0.163 and 0.180 accept under --strict-config that switch off tools the box does not allow
  ['features.multi_agent', false],
  ['features.sleep_tool', false],
  ['features.goals', false],
];

/**
 * GWP-657: the `-c` overrides of a Codex session that may only run aom: the tools its gate would end an answer for (the
 * `collaboration` and `clock` namespaces, the goal tools), proven under --strict-config on Codex 0.163.0 and 0.180.0.
 */
export const CODEX_AOM_ONLY_OVERRIDES: ReadonlyArray<readonly [string, unknown]> = [
  ['features.multi_agent', false],
  ['features.sleep_tool', false],
  ['features.goals', false],
];

/**
 * GWP-657: a login session of a Codex session that may only run aom sends its model calls through the runner's gated route,
 * which reads plain JSON only (a compressed body is refused with 415): request compression is switched off.
 */
export const CODEX_AOM_ONLY_LOGIN_OVERRIDES: ReadonlyArray<readonly [string, unknown]> = [
  ['features.enable_request_compression', false],
];

/** GWP-657: the paragraph a Codex session that may only run aom adds to its instructions. */
export const CODEX_AOM_ONLY_FORM_NOTE = `

## Commands in this session
This session may only run aom. Every command is checked before it runs. Run aom commands with
\`tools.exec_command({cmd: "aom <command>"})\` (or the exec_command tool with \`{"cmd": "aom <command>"}\`), with no shell
and no login argument, in plain top-level statements, for example
\`const r = await tools.exec_command({cmd: "aom card"}); text(JSON.stringify(r));\`.
Any other script or call is refused and not run.
`;

/** GWP-657: the bridge prefix a login session that may only run aom sends its model calls to. */
export const CODEX_LOGIN_ROUTE = '/codex-login';

/**
 * GWP-657: the model routes of a Codex session that may only run aom: `base` itself (plain, for `/models` and the rest), its
 * `<responses>` path behind the pass-through filter and the exec gate in `aom-only` mode (a fresh latch per answer, so a stop
 * ends only that answer), and `<responses>/compact` plain (a JSON answer, which the gate would turn into a 502; Codex runs no
 * call from it). The proxy picks the longest prefix.
 */
export function codexAomOnlyRoutes(
  base: EgressRoute,
  responses: string,
  refused: (callId: string, why: string) => void,
): EgressRoute[] {
  const ledger: GateLedger = {
    gated: () => {},
    refused: (callId, _what, why) => refused(callId, why),
  };
  // the proxy strips a route's whole prefix, so the path after `base` goes into the upstream of the longer routes
  const upstream = `${base.upstream.replace(/\/+$/, '')}${responses}`;
  return [
    base,
    {
      ...base,
      prefix: `${base.prefix}${responses}`,
      upstream,
      requestFilter: codexAomOnlyRequestFilter(),
      allowQuery: [''],
      responseGate: (_status, _headers, sent) =>
        codexResponseGate({
          mode: 'aom-only',
          ledger,
          latch: new CodexLatch(),
          declared: codexDeclaredFunctions(sent),
        }),
    },
    { ...base, prefix: `${base.prefix}${responses}/compact`, upstream: `${upstream}/compact` },
  ];
}

/**
 * GWP-657: where a login session's model calls go and with which credential, from the session's `auth.json` (read on every
 * request, so a token Codex refreshed is used): a ChatGPT sign-in to the ChatGPT Codex backend, a stored API key to the API.
 * Unreadable: a refusal (the session cannot be gated, so it does not start).
 */
export function codexLoginUpstream(
  authFile: string,
  testUpstream?: string,
): { upstream: string; token: string } | { refuse: string } {
  const refuse = {
    refuse: 'the login of this Codex session cannot be read, so the Guildwise app cannot check its commands',
  };
  let j: unknown;
  try {
    j = JSON.parse(readFileSync(authFile, 'utf8'));
  } catch {
    return refuse;
  }
  if (typeof j !== 'object' || j === null) return refuse;
  const rec = j as { tokens?: { access_token?: unknown }; OPENAI_API_KEY?: unknown };
  const access = rec.tokens?.access_token;
  if (typeof access === 'string' && access)
    return { upstream: testUpstream ?? 'https://chatgpt.com/backend-api/codex', token: access };
  if (typeof rec.OPENAI_API_KEY === 'string' && rec.OPENAI_API_KEY)
    return { upstream: testUpstream ?? 'https://api.openai.com/v1', token: rec.OPENAI_API_KEY };
  return refuse;
}

/** GWP-622: the paragraph a Codex DevOps box adds to its instructions: the one script form the route accepts. */
export const CODEX_EXEC_FORM_NOTE = `

## Scripts in this box
Every exec script is checked before it runs. Write plain top-level statements, for example
\`const r = await tools.exec_command({cmd: "<the whole shell command>"}); text(JSON.stringify(r));\`.
Write tool arguments out literally (no variables or \`\${}\` in them) and call only exec_command, write_stdin (with chars: "",
to read more output), apply_patch, update_plan and view_image. Use no functions, loops, if or try. Any other script ends the shift.
`;

/** GWP-576: the shell tools a Codex request offers in the DevOps box (the ledger records each call as `proxy:requested`). */
export const CODEX_SHELL_TOOLS: readonly string[] = ['shell', 'shell_command', 'exec_command'];

/**
 * GWP-576: the command of a Codex shell call for the ledger: a `command` string, a `cmd` string (unified exec), or a `command`
 * argv joined shell-quoted.
 */
export function codexLedgerCommand(args: Record<string, unknown>): string | undefined {
  const c = args.command ?? args.cmd;
  if (typeof c === 'string') return c;
  if (Array.isArray(c) && c.every((x) => typeof x === 'string'))
    return (c as string[])
      .map((x) => (/^[\w@%+=:,./-]+$/.test(x) ? x : `'${x.replace(/'/g, `'\\''`)}'`))
      .join(' ');
  return undefined;
}

/** GWP-665: a Codex thread id (a UUID), or undefined for anything else (a resume id is never used as a path part unchecked). */
export function codexThreadId(id: string | undefined): string | undefined {
  return id !== undefined && /^[0-9A-Fa-f][0-9A-Fa-f-]{7,63}$/.test(id) ? id : undefined;
}

/**
 * GWP-665: the rollout files of CODEX_HOME (`sessions/YYYY/MM/DD/rollout-<ts>-<thread id>.jsonl`, `rel` relative to CODEX_HOME):
 * with `id`, only that thread's; without, every rollout. Never anything else: no `config.toml`, hooks, profiles, plugins, skills,
 * rules, `AGENTS.md` or shell snapshots (the runner rewrites what it needs at every start).
 */
export function codexRolloutKeep(id?: string): KeepRule {
  return (rel, isFile) => {
    if (rel[0] !== 'sessions' || rel.length > 5) return false;
    if (!isFile) return rel.length <= 4 && rel.slice(1).every((p) => /^\d{2,4}$/.test(p));
    const name = rel[4];
    if (rel.length !== 5 || name === undefined || !/^rollout-.*\.jsonl$/.test(name)) return false;
    return id === undefined || name.endsWith(`-${id}.jsonl`);
  };
}

/**
 * GWP-665: what of the Codex box's config dir survives a start (`rel` relative to the config dir): the resumed thread's rollout
 * under `codex/`, and nothing without a valid thread id.
 */
export function codexBoxKeepState(resume?: string): KeepRule {
  const id = codexThreadId(resume);
  if (id === undefined) return KEEP_NOTHING;
  const inner = codexRolloutKeep(id);
  return (rel, isFile) => rel[0] === 'codex' && (rel.length === 1 ? !isFile : inner(rel.slice(1), isFile));
}

/**
 * The argv/env of a `codex exec` session that runs inside the runner's harness sandbox (docs/RUNNER.md, "Codex in the harness
 * sandbox"). Codex's own sandbox is switched off (`sandbox_mode = "danger-full-access"`, approvals `never`): the runner's bubblewrap
 * around the whole CLI is the boundary, as for Gemini and opencode, so no permission profile and no `aom` exclusion rule are needed.
 * Pure; unit tested.
 */
export function buildCodexHarnessCommand(
  i: CodexHarnessCommandInput,
  cfg: Pick<CodexConfig, 'bin'>,
  parent: NodeJS.ProcessEnv = process.env,
): CodexCommand {
  const overrides: Array<[string, unknown]> = [
    ['approval_policy', 'never'],
    ['sandbox_mode', 'danger-full-access'],
    ['shell_environment_policy', { inherit: 'none', set: i.shellEnv }],
    ['allow_login_shell', false],
    // GWP-654: no notify command, whatever a config file says (Codex 0.163 and 0.180 accept it under --strict-config)
    ['notify', []],
    ['web_search', i.web ? 'live' : 'disabled'],
    ['cli_auth_credentials_store', 'file'],
    ['analytics', { enabled: false }],
    ['feedback', { enabled: false }],
    ['check_for_update_on_startup', false],
    ['history', { persistence: 'none' }],
    ['project_doc_max_bytes', 1_048_576],
    ['skills', { bundled: { enabled: false } }],
  ];
  // the key stays in the runner: the proxy route adds it to the request
  // (login mode keeps the owner's own choice, a ChatGPT sign-in or a stored API key)
  if (i.auth === 'key') {
    overrides.push(['forced_login_method', 'api']);
    overrides.push(['openai_base_url', `http://127.0.0.1:${i.bridgePort}${i.route?.prefix ?? '/openai'}/v1`]);
  } else if (i.baseUrl) {
    overrides.push(['openai_base_url', i.baseUrl]);
    for (const [k, v] of CODEX_AOM_ONLY_LOGIN_OVERRIDES) overrides.push([k, v]);
  }
  if (i.route) for (const [k, v] of CODEX_BOX_OVERRIDES) overrides.push([k, v]);
  if (i.aomOnly && !i.route) for (const [k, v] of CODEX_AOM_ONLY_OVERRIDES) overrides.push([k, v]);
  if (i.effort && EFFORTS.includes(i.effort)) overrides.push(['model_reasoning_effort', i.effort]);
  const args = [
    'exec',
    '--json',
    '--skip-git-repo-check',
    '--strict-config',
    '--color',
    'never',
    '--cd',
    i.cwd,
    `--model=${i.model}`,
  ];
  for (const [k, v] of overrides) args.push('-c', `${k}=${tomlValue(v)}`);
  if (i.resumeSessionId && CODEX_THREAD_ID.test(i.resumeSessionId))
    args.push('resume', '--', i.resumeSessionId, '-');
  else args.push('--', '-');
  const provider: Record<string, string> =
    i.auth === 'key' ? { CODEX_API_KEY: i.route?.bearer ?? 'aom-key-is-added-by-the-runner' } : {};
  return {
    bin: cfg.bin,
    args,
    env: agentEnv(i.shellEnv, provider, parent, { CODEX_HOME: i.codexHome }),
    stdin: i.prompt,
  };
}

// ------------------------------------------------------------------------------------------------ login handling

function lastRefresh(file: string): number {
  try {
    const j = JSON.parse(readFileSync(file, 'utf8')) as { last_refresh?: unknown };
    const t = typeof j.last_refresh === 'string' ? Date.parse(j.last_refresh) : Number.NaN;
    return Number.isFinite(t) ? t : 0;
  } catch {
    return 0;
  }
}

// ---- a login an agent session left behind is checked before it goes back to the owner's file (finding 5)

type Json = Record<string, unknown>;

function readLoginJson(file: string): Json | undefined {
  try {
    const j = JSON.parse(readFileSync(file, 'utf8')) as unknown;
    return j && typeof j === 'object' && !Array.isArray(j) ? (j as Json) : undefined;
  } catch {
    return undefined;
  }
}

const TOKEN_KEYS = ['id_token', 'access_token', 'refresh_token', 'account_id'] as const;
/** One token: printable, no spaces, of a plausible length (a JWT is a few KB at most). */
const CODEX_TOKEN_TEXT = /^[\x21-\x7e]{8,8192}$/;
/** Clock skew allowed between the machine that wrote `last_refresh` and this one. */
const REFRESH_SKEW_MS = 5 * 60_000;

const jwtSub = (jwt: unknown): string | undefined => {
  try {
    const part = typeof jwt === 'string' ? jwt.split('.')[1] : undefined;
    if (!part) return undefined;
    const sub = (JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as { sub?: unknown }).sub;
    return typeof sub === 'string' ? sub : undefined;
  } catch {
    return undefined;
  }
};

/**
 * Whether the `auth.json` an agent session left in its private Codex home may go back to the owner's file. The home is writable to
 * the agent (`apply_patch` can edit it), so the file is checked as input: an object with the shape Codex writes, tokens that are
 * single tokens, the same account (`account_id`, the id token's subject) and the same API key setting as the owner's, a
 * `last_refresh` that is not in the future. (Codex rotates the refresh token on use, so that one may differ.) Undefined: fine.
 */
export function codexLoginProblem(
  mine: Json | undefined,
  src: Json | undefined,
  nowMs: number,
): string | undefined {
  if (!mine) return 'it cannot be read';
  const refreshed = typeof mine.last_refresh === 'string' ? Date.parse(mine.last_refresh) : Number.NaN;
  if (!Number.isFinite(refreshed)) return 'it has no refresh time';
  if (refreshed > nowMs + REFRESH_SKEW_MS) return 'its refresh time is in the future';
  const tokens = mine.tokens;
  if (tokens !== undefined && tokens !== null) {
    if (typeof tokens !== 'object' || Array.isArray(tokens)) return 'its tokens are not an object';
    for (const [k, v] of Object.entries(tokens as Json)) {
      if (!(TOKEN_KEYS as readonly string[]).includes(k)) return `it has an unexpected token field (${k})`;
      if (typeof v !== 'string' || !CODEX_TOKEN_TEXT.test(v)) return `its ${k} is not a token`;
    }
  }
  for (const [k, v] of Object.entries(mine)) {
    if (k === 'tokens' || k === 'last_refresh' || k === 'OPENAI_API_KEY') continue;
    if (v !== null && !['string', 'number', 'boolean'].includes(typeof v))
      return `it has an unexpected field (${k})`;
    if (typeof v === 'string' && v.length > 200) return `it has an unexpected field (${k})`;
  }
  if (!src) return undefined;
  // the API key the file carries is the owner's setting, not something a session sets
  if ((mine.OPENAI_API_KEY ?? null) !== (src.OPENAI_API_KEY ?? null))
    return 'it changes the API key of the login';
  const a = (src.tokens ?? {}) as Json;
  const b = (mine.tokens ?? {}) as Json;
  if (a.account_id !== undefined && a.account_id !== b.account_id) return 'it is not the owner’s account';
  const subA = jwtSub(a.id_token);
  const subB = jwtSub(b.id_token);
  if (subA && subA !== subB) return 'it is not the owner’s account (another subject)';
  if (a.refresh_token !== undefined && typeof b.refresh_token !== 'string')
    return 'it has lost the refresh token';
  return undefined;
}

/** Registers the secrets of an `auth.json` with the redaction registry. */
export function registerCodexLoginSecrets(file: string): void {
  const j = readLoginJson(file);
  if (!j) return;
  const t = (j.tokens ?? {}) as Json;
  for (const v of [j.OPENAI_API_KEY, t.id_token, t.access_token, t.refresh_token])
    if (typeof v === 'string' && v.length >= 8) registerSecret(v);
}

function writePrivate(file: string, text: string): void {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600 });
  try {
    chmodSync(tmp, 0o600);
  } catch {
    /* not supported everywhere */
  }
  renameSync(tmp, file);
}

export interface CodexHost {
  /** Test hook: the write check of the box (default: `probeAgentBoxWrites`, a real shell in the box). */
  writeProbe?: typeof probeAgentBoxWrites;
  /** Test hook: the queue of the write checks (default: the runner's one queue). */
  writeCheckQueue?: WriteCheckQueue;
  platform?: NodeJS.Platform;
  /** The owner's real home (where `~/.codex` is). */
  home?: string;
  /** The environment the allow-list reads from. */
  parent?: NodeJS.ProcessEnv;
  now?: () => Date;
  /** Told when a login is not handed back to the owner (so the owner can find out why). */
  warn?: (message: string) => void;
  /** Test hook: extra argv for `codex exec` (e.g. `-c openai_base_url=...` to point it at a fake API), put before the prompt. */
  extraArgs?: string[];
  /** Test hook: the result of the sandbox self-test. */
  sandboxProbe?: () => Promise<{ ok: boolean; reason: string }>;
  /** The workstation's provider keys (an `openai` key is used in `api_key` mode, and never enters the sandbox). */
  store?: ProviderStore;
  /** The named login accounts of this workstation (S-A); absent: only the main login exists. */
  accounts?: LoginAccountRegistry;
  /** Test hook (harness sandbox): the key's upstream, a fake OpenAI API on localhost. */
  upstream?: { url: string; allowPrivate?: boolean };
  /** Test hook (harness sandbox): start the command without bubblewrap. */
  launch?: (l: HarnessLaunch) => Promise<LaunchedHarness>;
  /** Test hook (harness sandbox): the self-test result. */
  harnessProbe?: () => { ok: boolean; reason: string };
  /** Test hook (macOS path-limited edit): the Seatbelt box's self-test result (default: `probeMacScopedBox`). */
  seatbeltProbe?: () => { ok: boolean; reason: string };
  /** Test hook (macOS path-limited edit): start the command without sandbox-exec (default: `launchMacScopedBox`). */
  macLaunch?: typeof launchMacScopedBox;
  /** Linux, Codex's own profile: the `sandbox.mainCloneShield` switch (default `auto`). */
  mainCloneShield?: 'auto' | 'off';
  /** Test hook (main-clone shield): where bwrap is. */
  shieldBwrap?: () => BinLookup;
  /** Test hook (main-clone shield): the nested-bwrap self-test. */
  shieldProbe?: (roots: string[], bwrap: string) => Promise<ShieldProbe>;
  /** Test hook (DevOps box): the box's probe (null: the box can start here). */
  boxProbe?: () => string | null;
  /** Test hook (DevOps box): why the guard shell cannot run here (null: it can). */
  guardShellProbe?: () => string | null;
  /**
   * Test hook (DevOps box): why the guard shell cannot be shown to cover every command Codex runs (null: it can). Default:
   * `codexShellCoverage` with the runner user's login shell and the binary's version. It never lifts the version rule: the
   * DevOps environment and the launch read the version from the binary itself.
   */
  shellCoverage?: () => string | null;
  /** Test hook (DevOps box): the checked binary of a boxed start. */
  boxedBin?: () => { path: string; real: string };
  /** Test hook (DevOps box): the runner's PATH for the box's probe and the binary lookup. */
  pathVar?: string;
}

const CODEX_SHORT = RUNTIME_GUARANTEES[CODEX_RUNTIME]?.short ?? 'Codex';

/**
 * GWP-650: the version in `codex --version` output: the first non-empty line must read `codex-cli <version>` (or `codex
 * <version>`); the whole token is returned, so a pre-release (`0.163.0-alpha.2`) stays itself and is not a proven version.
 */
export function codexVersionToken(stdout: string): string | null {
  const line = stdout
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l !== '');
  const m = line ? /^codex(?:-cli)?\s+(\S{1,60})$/.exec(line) : null;
  return m?.[1] ?? null;
}

const binaryVersions = new Map<string, string | null>();

/**
 * GWP-650: the version of the codex binary at `real` (the file a box really starts), or null when it cannot be read (missing,
 * not executable, a timeout, a failing exit or an output not in the normal form). Cached by the file's identity, so an upgrade
 * in place is read again.
 */
export function codexBinaryVersion(real: string): string | null {
  let key: string;
  try {
    const st = statSync(real);
    key = `${real}\0${st.dev}\0${st.ino}\0${st.size}\0${st.mtimeMs}`;
  } catch {
    return null;
  }
  const hit = binaryVersions.get(key);
  if (hit !== undefined) return hit;
  let version: string | null;
  try {
    version = codexVersionToken(
      execFileSync(real, ['--version'], {
        timeout: 10_000,
        stdio: ['ignore', 'pipe', 'ignore'],
        encoding: 'utf8',
      }),
    );
  } catch {
    version = null;
  }
  binaryVersions.set(key, version);
  return version;
}

/**
 * GWP-509: why the runner's guard shell cannot be shown to sit in front of every command Codex starts in the DevOps outer box,
 * or null. Codex runs commands through the runner user's login shell (`<shell> -c`), so a login shell the guard shell does not
 * cover (zsh, fish) would bypass it. GWP-650: and only a Codex version whose real program was checked on a devbox to send every
 * command through that shell (`CODEX_DEVOPS_PROVEN_VERSIONS`) is trusted: one proven version never proves another, and an
 * unreadable version is refused. The guard is never assumed.
 */
export function codexShellCoverage(
  loginShell: string,
  covered: readonly string[] = guardShellPaths(),
  real: string = realShellPath(),
  /** The version of the Codex binary the box starts (null: unreadable); only the proven versions pass. */
  version: string | null | undefined,
): string | null {
  const resolved = (p: string): string => {
    try {
      return realpathSync(p);
    } catch {
      return p;
    }
  };
  const shell = loginShell.trim();
  const ok =
    shell !== '' &&
    (covered.includes(shell) ||
      resolved(shell) === resolved(real) ||
      covered.some((c) => resolved(c) === resolved(shell)));
  if (!ok)
    return `Codex starts commands with this computer's login shell (${shell || 'none set'}), which the Guildwise app's guard shell does not cover: make bash the Guildwise app user's login shell`;
  return devopsVersionProblem(CODEX_SHORT, CODEX_DEVOPS_PROVEN_VERSIONS, version ?? null);
}

const PROBE_TTL_MS = 10 * 60_000;

export class CodexAdapter implements RuntimeAdapter {
  readonly id = CODEX_RUNTIME;
  private probe: { at: number; result: { ok: boolean; reason: string } } | undefined;
  /** The login failed in a session: unavailable until `auth.json` changes or a session works. One per account. */
  private readonly authBad = new Map<string, { mtimeMs: number }>();
  /** The sign-out generation each running main-account session started in, by its own folder (`login-copies.ts`). */
  /** By a session's own folder: the generation it started in and the login folder it was prepared from. */
  private readonly loginGens = new Map<string, { gen: number; folder: string }>();

  constructor(
    private readonly cfg: CodexConfig,
    private readonly paths?: RunnerPaths,
    private readonly host: CodexHost = {},
  ) {
    // only where sessions run in the runner's box (Codex's own sandbox is not checked)
    this.writeCheck =
      (this.host.platform ?? process.platform) === 'linux' && this.sandboxKind() === 'harness'
        ? runtimeWriteCheck({
            runtime: this.id,
            label: 'Codex',
            root: this.paths?.root,
            accountHome: () => this.realHome(),
            cliInstallDir: () => dirname(this.boxedBin().real),
            box: (dirs, mode, cmd) => this.probeBox(dirs, mode.kind === 'readOnly', cmd),
            ...(this.host.writeProbe ? { writeProbe: this.host.writeProbe } : {}),
            ...(this.host.writeCheckQueue ? { queue: this.host.writeCheckQueue } : {}),
          })
        : undefined;
  }

  /** The write check of this runtime's box (Linux, the runner's box): a finding makes the runtime unavailable. */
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

  /** The box spec of the write check: the Codex home and a session folder made as a start makes them. */
  probeBoxSpec(dirs: ProbeDirs, readOnlyCwd: boolean): HarnessLaunch['sandbox'] {
    const codexHome = join(dirs.configDir, 'codex');
    mkdirSync(codexHome, { recursive: true, mode: 0o700 });
    const own = openSessionDir(join(codexHome, AOM_SESSIONS_DIR), 'write-check');
    return this.harnessSpec(
      {
        cwd: dirs.cwd,
        sandbox: { ...dirs } as SandboxInfo,
        env: {},
        toolchainReadDirs: [toolchainsRoot(this.realHome())],
      },
      readOnlyCwd,
      false,
      codexHome,
      own.dir,
    );
  }

  private realHome(): string {
    return this.host.home ?? homedir();
  }

  /** The OS this runner's boxes are built for: the test hook when set, else this computer's. */
  private platform(): NodeJS.Platform {
    return this.host.platform ?? process.platform;
  }

  private parentEnv(): NodeJS.ProcessEnv {
    return this.host.parent ?? process.env;
  }

  /**
   * The login file (`auth.json`) of an account. Main (default): the owner's, in `loginDir`, else `$CODEX_HOME`, else `~/.codex`.
   * A named account: the login folder the registry knows it by (a folder that does not exist for an unknown name).
   */
  loginFile(account?: string): string {
    return join(this.loginFolder(account), 'auth.json');
  }

  /**
   * The login folder of an account, resolved at each call (never kept): main from the registry (the configuration as it is now),
   * so prepare, harvest, the checks and sign-out always use the same folder and lock, also after the main folder changed.
   */
  loginFolder(account?: string): string {
    if (account && account !== 'main') {
      const a = this.host.accounts?.get(account);
      return a ? a.folder : join(this.realHome(), `.codex-gw-unknown-${account}`);
    }
    return this.host.accounts?.mainFolder() ?? codexMainFolder(this.cfg, this.realHome(), this.parentEnv());
  }

  private loginState(account?: string): 'ok' | 'expired' {
    if (this.cfg.authMode === 'api_key')
      // availability only: an organization's key counts, but a run uses it only for the organization it names
      return this.cfg.apiKey || this.host.store?.holds('openai') ? 'ok' : 'expired';
    const k = account ?? 'main';
    const f = this.loginFile(account);
    if (!existsSync(f)) return 'expired';
    // with the account registry a file that holds no login (an empty file, a signed-out one) is no login
    const known = this.host.accounts?.get(k);
    if (known && !known.hasLogin()) return 'expired';
    const bad = this.authBad.get(k);
    if (bad) {
      try {
        if (statSync(f).mtimeMs === bad.mtimeMs) return 'expired';
      } catch {
        return 'expired';
      }
      this.authBad.delete(k);
    }
    return 'ok';
  }

  /** Brings the registry's login state of every account in line with what the files and the last sessions say. */
  private syncAccounts(): void {
    const reg = this.host.accounts;
    if (!reg || this.cfg.authMode === 'api_key') return;
    reg.poll();
    for (const a of reg.list()) {
      if (!a.hasLogin()) {
        a.auth.markNone();
        continue;
      }
      if (this.loginState(a.key) === 'expired') a.auth.markExpired();
      else if (a.auth.state !== 'ok') a.auth.markOk();
    }
  }

  /** May a shift run on this account now? The server picked it from the last report; this closes the race. */
  accountGate(account: string): AccountGate {
    const reg = this.host.accounts;
    if (account === 'main' && !reg)
      return this.loginState() === 'ok' ? { state: 'ok' } : { state: 'login', login: 'expired' };
    this.syncAccounts();
    const a = reg?.get(account);
    if (!a) return { state: 'missing' };
    if (this.cfg.authMode !== 'api_key' && a.auth.state !== 'ok')
      return { state: 'login', login: a.auth.state === 'none' ? 'none' : 'expired' };
    if (a.usage.state === 'limited')
      return {
        state: 'limited',
        ...(a.usage.limitedUntil ? { limitedUntil: a.usage.limitedUntil } : {}),
        label: a.info().limitedLabel ?? 'later',
      };
    return { state: 'ok' };
  }

  async checkLogin(account?: string): Promise<'ok' | 'expired' | 'unknown'> {
    return this.loginState(account) === 'ok' ? 'ok' : 'expired';
  }

  /** Where the sandbox comes from: the runner's own (Linux and WSL2, by default) or Codex's permission profile (macOS). */
  sandboxKind(): 'harness' | 'native' {
    const c = this.cfg.sandbox ?? 'auto';
    if (c !== 'auto') return c;
    return this.platform() === 'linux' ? 'harness' : 'native';
  }

  /** Only in the harness box does Codex's shell go through the runner's egress proxy; its native sandbox has none. */
  usesEgressProxy(): boolean {
    return this.sandboxKind() === 'harness';
  }

  private sandboxPlatformProblem(): string | undefined {
    const p = this.platform();
    return p === 'linux' || p === 'darwin'
      ? undefined
      : 'the Codex sandbox is supported by the Guildwise app on Linux (WSL2) and macOS only';
  }

  /**
   * GWP-625/652: why a woken CEO cannot get the read box here, or null. Codex reads files only through its shell, which runs
   * only aom in the read box: it reads through `aom file read|list` inside the runner's bubblewrap box (Linux), where the box's
   * masks apply.
   */
  ceoReadBoxMissing(): string | null {
    if (this.sandboxKind() !== 'harness')
      return "Codex: the read box needs the Guildwise app's private space, and Codex runs in its own sandbox here";
    const platform = this.platform();
    return harnessReadBoxMissing({
      runtime: 'Codex',
      platform,
      probe: () => (this.host.harnessProbe ?? (() => probeHarnessSandbox(platform)))(),
    });
  }

  /**
   * Does Codex's sandbox work here? `codex sandbox -- true` under the same kind of profile the sessions use, in a scratch
   * CODEX_HOME. Cached for ten minutes. A failure is the reason shown to the owner (no bubblewrap, no user namespaces, ...).
   */
  async probeSandbox(): Promise<{ ok: boolean; reason: string }> {
    if (this.sandboxKind() === 'harness') {
      const sb = this.host.harnessProbe
        ? this.host.harnessProbe()
        : this.host.sandboxProbe
          ? await this.host.sandboxProbe()
          : probeHarnessSandbox(this.platform());
      if (!sb.ok) return sb;
      // a write that got through in this runtime's box: its sessions do not start
      const leak = this.writeCheck?.problem();
      return leak ? { ok: false, reason: leak } : sb;
    }
    const platformProblem = this.sandboxPlatformProblem();
    if (platformProblem) return { ok: false, reason: platformProblem };
    const now = (this.host.now?.() ?? new Date()).getTime();
    if (this.probe && now - this.probe.at < PROBE_TTL_MS) return this.probe.result;
    const result = await (this.host.sandboxProbe ?? (() => this.runProbe()))();
    this.probe = { at: now, result };
    return result;
  }

  /** Folders of the codex install the sandbox must let the helper re-execute (found from the binary, or learned from a failed probe). */
  private readonly learned = new Set<string>();
  private installPaths(): string[] {
    // the folder the binary is started from (an npm `.bin` link) as well as the one it really lives in
    return [...new Set([dirname(resolve(this.cfg.bin)), ...codexInstallDirs(this.cfg.bin), ...this.learned])];
  }

  private async runProbe(): Promise<{ ok: boolean; reason: string }> {
    // Installs that start `codex` through a shim (pnpm, some wrappers) hide the native binary's folder from
    // `codexInstallDirs`; the helper's own error names it ("execvp <path>"), so it is learned and the check run once more.
    let r = await this.probeOnce();
    const m = /execvp (\S+): No such file/.exec(r.reason);
    if (!r.ok && m?.[1] && isAbsolute(m[1])) {
      this.learned.add(dirname(dirname(m[1])));
      r = await this.probeOnce();
    }
    return r;
  }

  private async probeOnce(): Promise<{ ok: boolean; reason: string }> {
    const dir = await mkdtemp(join(tmpdir(), 'aom-codex-probe-'));
    try {
      const home = join(dir, 'home');
      mkdirSync(home, { recursive: true });
      const profile: CodexProfileInput = {
        cwd: dir,
        readOnlyCwd: true,
        sandbox: { home, scratch: join(dir, 'scratch'), tmp: join(dir, 'tmp') },
        gitDirs: [],
        mayCommit: false,
        readDirs: [],
        addDirs: [],
        toolchainReadPaths: [],
        aomReadPaths: [],
        codexReadPaths: this.installPaths(),
      };
      const r = await execa(
        this.cfg.bin,
        [
          'sandbox',
          '-c',
          'default_permissions="aom"',
          '-c',
          `permissions.aom=${tomlValue(codexPermissions(profile))}`,
          '--',
          'true',
        ],
        {
          cwd: dir,
          env: { CODEX_HOME: dir, HOME: home, PATH: this.parentEnv().PATH ?? '' },
          extendEnv: false,
          reject: false,
          timeout: 30_000,
          stdin: 'ignore',
        },
      );
      if (r.exitCode === 0)
        return {
          ok: true,
          reason:
            this.platform() === 'darwin'
              ? 'Codex permission profile (macOS Seatbelt)'
              : 'Codex permission profile (bubblewrap + seccomp)',
        };
      const text = `${r.stderr ?? ''}\n${r.stdout ?? ''}`
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith('WARNING'))
        .slice(0, 2)
        .join(' | ');
      return {
        ok: false,
        reason: `the Codex sandbox does not start: ${text || `exit ${r.exitCode}`}`.slice(0, 300),
      };
    } catch (err) {
      return { ok: false, reason: `the Codex sandbox self-test failed: ${String(err).slice(0, 200)}` };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  async capabilities(): Promise<RuntimeCapabilities> {
    const caps = ['shell', 'edit', 'web', 'skills', 'resume'];
    const auth = this.loginState();
    this.syncAccounts();
    let version = 'unknown';
    try {
      const r = await execa(this.cfg.bin, ['--version'], { reject: false, timeout: 10_000, stdin: 'ignore' });
      const m = /(\d+)\.(\d+)\.(\d+)/.exec(String(r.stdout));
      if (r.exitCode !== 0 || !m)
        return this.unavailable(version, auth, 'unavailable', 'codex --version failed');
      // GWP-650: the whole token where the output has the normal form, so the server compares what the runner compares
      version = codexVersionToken(String(r.stdout)) ?? m[0];
      const [a, b, c] = [Number(m[1]), Number(m[2]), Number(m[3])];
      const [x, y, z] = CODEX_MIN_VERSION;
      const old = a < x || (a === x && (b < y || (b === y && c < z)));
      if (old)
        return this.unavailable(
          version,
          auth,
          'unavailable',
          `codex ${version} is older than ${CODEX_MIN_VERSION.join('.')}, the oldest version for which the Codex sandbox profiles were checked: update it (npm i -g @openai/codex)`,
        );
    } catch {
      return this.unavailable(version, auth, 'unavailable', 'the codex binary does not run');
    }
    // the write check of this version: a stored result applies now, a new version is checked in the background
    this.writeCheck?.note(version);
    const sb = await this.probeSandbox();
    // available while ANY account is usable: which one a card runs on is decided per card by the server
    const reg = this.host.accounts;
    const anyUsable = reg && this.cfg.authMode !== 'api_key' ? reg.anyUsable() : auth === 'ok';
    const ok = sb.ok && anyUsable;
    const main = reg?.main;
    return {
      runtime: this.id,
      version,
      available: ok,
      capabilities: ok ? caps : [],
      sandbox: sb.ok ? 'enforced' : 'unavailable',
      sandboxReason: sb.reason,
      auth,
      ...(reg && this.cfg.authMode !== 'api_key' ? { accounts: reg.infos() } : {}),
      ...(main && main.usage.state === 'limited' && main.usage.limitedUntil
        ? { usage: 'limited' as const, limitedUntil: main.usage.limitedUntil }
        : {}),
    };
  }

  private unavailable(
    version: string,
    auth: 'ok' | 'expired',
    sandbox: 'unavailable',
    reason: string,
  ): RuntimeCapabilities {
    return {
      runtime: this.id,
      version,
      available: false,
      capabilities: [],
      sandbox,
      sandboxReason: reason,
      auth,
    };
  }

  /**
   * GWP-77: instructions travel with the start input (`instructionsMarkdown`) into the session's own `CODEX_HOME`
   * (`AGENTS.md` there); nothing shared is written, so an overlapping session of the same agent never sees them.
   */
  async writeInstructions(_sandbox: Pick<SandboxInfo, 'configDir'>, _markdown: string): Promise<void> {}

  // -------------------------------------------------------------------------------------------- session

  /** macOS, path-limited edit: the runner's Seatbelt box replaces Codex's own profile (it is never nested in it). */
  private seatbeltScoped(pathLimited: boolean): boolean {
    return pathLimited && scopedLauncherFor(this.platform()) === 'seatbelt';
  }

  /** The inputs of the enforcement decision, one place for the shift start and the runtime report (they must not drift). */
  private async pathLimitedInput(pathLimited = true) {
    const probed =
      pathLimited && this.sandboxKind() === 'harness'
        ? await this.probeSandbox()
        : { ok: false, reason: 'not probed' };
    return {
      runtime: 'codex' as const,
      platform: this.platform(),
      codexSandbox: this.sandboxKind(),
      probe: () => probed,
      seatbeltProbe: () => this.seatbeltProbe(),
    };
  }

  /** What an architect's or writer's shift would get here now (the runtime report). */
  async pathLimitedEnforcement(): Promise<PathLimitedEnforcement> {
    return pathLimitedEnforcement(await this.pathLimitedInput());
  }

  private seatbeltProbe(): { ok: boolean; reason: string } {
    return this.host.seatbeltProbe?.() ?? probeMacScopedBox(this.platform());
  }

  // -------------------------------------------------------------------------------------- DevOps safety box

  /**
   * GWP-509: where the DevOps rule sees Codex run: the runner's harness sandbox, or Codex's own sandbox. GWP-650: and the
   * version of the binary a box would start (null when it cannot be read: refused).
   */
  devopsEnvironment(): Pick<RuntimeEnvironment, 'harness' | 'runtimeVersion'> {
    return { harness: this.sandboxKind() === 'harness', runtimeVersion: this.devopsVersion() };
  }

  /** GWP-650: the version of the codex binary a DevOps box would start; null when it cannot be resolved or read. */
  private devopsVersion(): string | null {
    try {
      return codexBinaryVersion(this.boxedBin().real);
    } catch {
      return null;
    }
  }

  /** GWP-509: the OpenAI key a DevOps box's route carries (a ChatGPT login never enters the box), whatever `authMode` says. */
  private devopsKey(orgId?: string): { apiKey: string; source: 'org' | 'workstation' } | null {
    if (this.cfg.apiKey) return { apiKey: this.cfg.apiKey, source: 'workstation' };
    const k = this.host.store?.get('openai', orgId);
    return k?.apiKey ? { apiKey: k.apiKey, source: k.source ?? 'workstation' } : null;
  }

  /**
   * GWP-509: why the DevOps safety box cannot start here for this agent, or null. Codex in its own sandbox: the shared refusal
   * (fail closed for every caller); then bubblewrap and the box; then an OpenAI key the box's route can carry. The runner parks a
   * DevOps request whose box cannot start; it never runs outside the box.
   */
  boxMissing(agent?: { model: string; orgId?: string; account?: string }): string | null {
    const platform = this.platform();
    // a Mac has no Codex DevOps box: say so plainly, never the Linux-only "harness" advice
    if (platform === 'darwin') return devopsMacRuntimeText(CODEX_RUNTIME);
    if (this.sandboxKind() !== 'harness')
      return devopsRuntimeProblem(CODEX_RUNTIME, { harness: false }) ?? 'Codex runs in its own sandbox here';
    if (platform !== 'linux') return 'Codex runs in the safety box only on Linux here';
    const probe = (this.host.boxProbe ?? (() => devopsBoxProbe(platform, this.host.pathVar)))();
    if (probe) return probe;
    if (!agent) return null;
    if (!this.devopsKey(agent.orgId))
      return 'Codex has no OpenAI key on this computer for DevOps: add one under Settings > AI accounts > Model keys or set runtimes.codex.apiKey (the safety box never holds a ChatGPT login or a key)';
    // GWP-576: the same dry check as the boxed start: the audited model route must be buildable
    const why = modelRouteProblem(this.devopsModelRoute(agent));
    if (why) return `Codex cannot be carried by the Guildwise app's audited model route for DevOps: ${why}`;
    return null;
  }

  /**
   * GWP-576: the audited model route of a Codex DevOps box: the `openai` provider route (`/v1/responses` only, the Responses
   * request filter, the ledger reading Codex's shell tools), its key added outside the box.
   */
  private devopsModelRoute(agent: {
    model: string;
    orgId?: string | undefined;
  }): HarnessModelRoute | { provider: string; problem: string } {
    const key = this.devopsKey(agent.orgId);
    if (!key) return { provider: 'openai', problem: 'no OpenAI key on this computer' };
    return {
      provider: 'openai',
      cred: {
        kind: 'provider',
        provider: 'openai',
        apiKey: key.apiKey,
        baseUrl: this.host.upstream?.url ?? PROVIDER_UPSTREAMS.openai,
        model: agent.model,
        source: key.source,
      },
      dialect: 'openai-responses',
      shellTools: CODEX_SHELL_TOOLS,
      commandOf: codexLedgerCommand,
      // GWP-622: Codex's `exec` custom tool is read by the route's Codex profile and response gate
      codex: true,
    };
  }

  /**
   * GWP-509: why the DevOps guard shell cannot be put in front of every command Codex starts in the outer box, or null: the guard
   * shell itself, then the login shell Codex starts commands with (`codexShellCoverage`). Fails closed.
   */
  guardShellMissing(): string | null {
    const probe = (this.host.guardShellProbe ?? (() => devopsGuardShellProbe()))();
    if (probe) return probe;
    return (
      this.host.shellCoverage ??
      (() =>
        codexShellCoverage(userInfo().shell ?? '', guardShellPaths(), realShellPath(), this.devopsVersion()))
    )();
  }

  private devopsEnv(): RuntimeEnvironment {
    const missing = this.guardShellMissing();
    return {
      ...this.devopsEnvironment(),
      platform: this.platform(),
      ...(missing ? { guardShellMissing: missing } : {}),
    };
  }

  /** The codex binary of a boxed start, looked up on the runner's own PATH and checked (as opencode's). */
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
    if (!r.ok) throw new Error(`could not start codex: ${r.reason}`);
    return { path: r.path, real: r.real };
  }

  /** GWP-509: Codex as the DevOps box launches it: a key through the route, a fresh CODEX_HOME, never a login or `auth.json`. */
  private boxCli(): HarnessBoxCli {
    const key = (input: ShiftStartInput | ChatStartInput) => {
      const k = this.devopsKey(input.orgId);
      if (!k)
        throw startFailure(
          START_FAILURE.apiKey,
          'the safety box for DevOps cannot start on this computer: no OpenAI key',
        );
      return k;
    };
    return {
      runtime: CODEX_RUNTIME,
      short: CODEX_SHORT,
      bin: () => {
        // GWP-650: the version of the binary that really starts, read again at launch (the early checks may be older)
        const b = this.boxedBin();
        const problem = devopsRuntimeProblem(CODEX_RUNTIME, {
          harness: true,
          runtimeVersion: codexBinaryVersion(b.real),
        });
        if (problem) throw new Error(`runtime_role_refused: ${problem}`);
        return b;
      },
      installDirs: (real) => [...new Set([dirname(real), ...codexInstallDirs(real)])],
      boxMissing: (agent) => this.boxMissing(agent),
      guardShellEnv: () => this.devopsEnv(),
      modelRoute: (input) => this.devopsModelRoute({ model: input.agent.model, orgId: input.orgId }),
      // GWP-654, GWP-665: only the resumed thread's rollout survives a start (CODEX_HOME is rebuilt below)
      keepState: (resume) => codexBoxKeepState(resume),
      command: (o) => {
        const codexHome = join(o.configDir, 'codex');
        mkdirSync(codexHome, { recursive: true, mode: 0o700 });
        resetBoxDir(codexHome, codexRolloutKeep(codexThreadId(o.input.resumeSessionId)));
        // GWP-665: the runner's files and the code folders read-only for the turn (an empty config.toml, so a planted one
        // cannot even be created; an empty shell_snapshots, so no snapshot is sourced before a command)
        const roOverlays = [
          roOverlay(join(codexHome, 'AGENTS.md'), `${o.instructions}${CODEX_EXEC_FORM_NOTE}`),
          roOverlay(join(codexHome, 'config.toml'), ''),
          roOverlay(join(codexHome, 'shell_snapshots')),
        ];
        // the role's denied prefixes, defence in depth (the box and the guard are the boundary)
        mkdirSync(join(codexHome, 'rules'), { recursive: true, mode: 0o700 });
        writeFileSync(
          join(codexHome, 'rules', 'aom.rules'),
          codexRules(o.input.agent.permissions, o.input.agent.roleKey, true),
          { mode: 0o600 },
        );
        roOverlays.push({ src: join(codexHome, 'rules'), dest: join(codexHome, 'rules') });
        // GWP-665: Codex's commands get exactly this env (`shell_environment_policy.set`): the tool pins go here
        const shellEnv: Record<string, string> = {
          ...withProxyEnv(this.shellEnv(o.input), BRIDGE_PORT),
          HOME: o.boxHome,
          TMPDIR: o.tmp,
          ...o.toolEnv,
        };
        pinGitCommandScope(shellEnv);
        if (shellEnv.PATH !== undefined)
          shellEnv.PATH = boxPath(shellEnv.PATH, [o.configDir, o.tmp, o.input.cwd]);
        const cmd = buildCodexHarnessCommand(
          {
            prompt: o.chat ? (o.input as ChatStartInput).message : (o.input as ShiftStartInput).prompt,
            cwd: o.input.cwd,
            model: o.input.agent.model,
            ...(o.input.agent.effort ? { effort: o.input.agent.effort } : {}),
            ...(o.input.resumeSessionId ? { resumeSessionId: o.input.resumeSessionId } : {}),
            shellEnv,
            web: false,
            codexHome,
            auth: 'key',
            bridgePort: BRIDGE_PORT,
            // GWP-576: the audited route and its per-session bearer (never the key), and plain function tools only
            route: { prefix: o.plan.route.prefix, bearer: o.plan.bearer },
          },
          this.cfg,
          this.parentEnv(),
        );
        this.withExtra(cmd);
        // GWP-665: at exit only the rollouts stay (resume needs them; the new thread's id is not known here)
        return {
          args: cmd.args,
          env: cmd.env,
          stdin: cmd.stdin,
          files: [],
          roOverlays,
          resetAtExit: [{ dir: codexHome, keep: codexRolloutKeep() }],
        };
      },
      session: (input, chat, ledger) => {
        const parser = new CodexStreamParser({
          model: input.agent.model,
          chat,
          key: { source: key(input).source, provider: 'openai' },
        });
        return {
          parseLine: (l) => parser.parseLine(l),
          usage: () => parser.usage(),
          contextTokens: () => parser.contextTokens(),
          exitError: () =>
            ledger.refusal
              ? `${CODEX_DEVOPS_TOOL_FORM_REFUSED}: ${ledger.refusal}`
              : parser.resultError
                ? `codex: ${parser.resultError}`
                : undefined,
          // GWP-576: the proxy's view (the upstream status, outside the box) first
          authFailure: () => ledger.authFailed || parser.authFailure,
          usageLimit: (stderr) =>
            ledger.usageLimit() ??
            codexUsageLimit(parser.usageLimitText ?? '', this.host.now?.()) ??
            codexUsageLimit(stderr, this.host.now?.()),
        };
      },
    };
  }

  private startBoxed(input: ShiftStartInput | ChatStartInput, chat: boolean): Promise<RuntimeSession> {
    return launchHarnessDevopsBox(this.boxCli(), input, chat, {
      paths: this.paths,
      realHome: this.realHome(),
      toolchainPaths: this.cfg.toolchainPaths ?? [],
      extraAllowedDomains: this.cfg.extraAllowedDomains ?? [],
      endpoints: this.host.store?.endpoints() ?? [],
      launch: this.host.launch,
      ...(this.host.upstream
        ? { proxyTest: { allowPrivate: true as const, resolve: async () => '127.0.0.1' } }
        : {}),
      platform: this.platform(),
    });
  }

  private assertRole(roleKey: string, isDevops: boolean | undefined, permissions: AgentPermissions): void {
    // Q68: a role without a shell runs only where the runner's harness sandbox makes the box's shell aom-only
    // GWP-487: a path-limited role on macOS runs where the runner's Seatbelt box starts (`osWriteLimit`)
    const role = { roleKey, isDevops: isDevops === true, permissions };
    const seatbelt = !isDevops && this.seatbeltScoped(isPathLimitedEdit(role));
    const problem = codexRoleProblem(role, {
      harness: this.sandboxKind() === 'harness',
      ...(seatbelt ? { osWriteLimit: this.seatbeltProbe().ok } : {}),
    });
    if (problem) throw new Error(`codex_role_refused: ${problem}`);
  }

  /**
   * GWP-444: the CEO's restricted profile, only in the runner's harness box (its bash is the aom-only shim). Codex in its own
   * sandbox always gives a full shell, so the CEO is refused there naming that guarantee (the shared rule's text).
   */
  private async startCeo(input: ShiftStartInput | ChatStartInput, chat: boolean): Promise<RuntimeSession> {
    const harness = this.sandboxKind() === 'harness';
    const problem = codexRoleProblem(
      { roleKey: input.agent.roleKey, permissions: input.agent.permissions },
      { harness },
    );
    if (problem || !harness)
      throw new Error(
        `codex_role_refused: ${problem ?? 'the CEO needs the private space of the Guildwise app here'}`,
      );
    let ceo: ReturnType<typeof harnessCeoProfile>;
    try {
      ceo = harnessCeoProfile({ ...input, chat });
    } catch (err) {
      // the adapter's own prefix, as for its other refusals
      throw new Error(
        String((err as Error).message).replace(/^runtime_role_refused:/, 'codex_role_refused:'),
      );
    }
    const ceoOpts = (i: ShiftStartInput | ChatStartInput, readBox: boolean) => ({
      prompt: 'message' in i ? i.message : i.prompt,
      chat,
      readOnlyCwd: chat,
      mayCommit: false,
      perms: ceo.perms,
      roleKey: i.agent.roleKey,
      extraHosts: ceo.extraHosts,
      ...(readBox ? { readBox } : {}),
    });
    // GWP-652: a woken CEO shift reads the project clones through `aom file` in the box; any failure starts today's
    // restricted profile instead. A chat never gets the read box.
    if (!chat && 'kind' in input && isCeoReadBoxShift(input)) {
      const why = this.ceoReadBoxMissing();
      if (!why) {
        try {
          return await this.runHarness(input, ceoOpts(input, true));
        } catch (err) {
          warnReadBox(err instanceof Error ? err.message : String(err));
        }
      } else warnReadBox(why);
      input = ceoReadBoxFallback(input);
    } else if ('ceoReadBox' in input && input.ceoReadBox) input = ceoReadBoxFallback(input);
    return this.runHarness(input, ceoOpts(input, false));
  }

  /**
   * The main sign-in is gone (signed out in a terminal, or its file deleted): every agent's copy of it goes, under the login's
   * lock, before any session can start with one. One read when the main is there.
   */
  private async dropCopiesIfSignedOut(account?: string): Promise<void> {
    if ((account && account !== 'main') || this.cfg.authMode === 'api_key' || !this.paths) return;
    const mainFile = this.loginFile();
    if (!mainSignedOut('codex', mainFile)) return;
    await dropSignedOutCopies('codex', {
      mainFile,
      locks: CODEX_DEF.lockFiles(dirname(mainFile)),
      agentsRoot: this.paths.agents,
      log: this.host.warn ?? ((m: string) => console.warn(`[codex] ${m}`)),
    });
  }

  private async assertCanRun(account?: string): Promise<void> {
    await this.dropCopiesIfSignedOut(account);
    const sb = await this.probeSandbox();
    if (!sb.ok)
      throw startFailure(START_FAILURE.privateSpace, `the Codex sandbox is unavailable: ${sb.reason}`);
    if (this.loginState(account) === 'expired')
      throw startFailure(
        this.cfg.authMode === 'api_key' ? START_FAILURE.apiKey : START_FAILURE.signIn,
        this.cfg.authMode === 'api_key'
          ? 'Codex has no API key: set runtimes.codex.apiKey in the Guildwise app config'
          : account && account !== 'main'
            ? `Codex account ${account} is not signed in on this computer: sign it in from Settings, AI accounts`
            : 'Codex is not signed in on this computer: run `codex login` as the Guildwise app user',
      );
  }

  /**
   * In-process chain plus the lock files of the login folder (`CODEX_DEF.lockFiles`, the ones sign-out and removal take), so
   * two runners or a concurrent `codex login` cannot interleave. `folder`: the folder bound at prepare (a harvest after removal).
   */
  private locked<T>(fn: () => T | Promise<T>, account?: string, folder?: string): Promise<T> {
    return withLoginLock('codex', CODEX_DEF.lockFiles(folder ?? this.loginFolder(account)), fn);
  }

  /**
   * Puts the owner's login (or nothing, in api_key mode) into the agent's private Codex home. Main account: the sign-out
   * generation the session starts in is kept for its harvest (by the session's own folder, `sessionHome`).
   */
  private prepareLogin(codexHome: string, account?: string, sessionHome?: string): Promise<void> {
    const folder = this.loginFolder(account);
    return this.locked(
      () => {
        mkdirSync(codexHome, { recursive: true, mode: 0o700 });
        const dest = join(codexHome, 'auth.json');
        if (this.cfg.authMode === 'api_key') {
          rmSync(dest, { force: true });
          return;
        }
        const src = join(folder, 'auth.json');
        const main = !account || account === 'main';
        if (!main && this.host.accounts?.registered(account as string) === false) {
          // removed while this start waited for the lock: no copy of it is made, and none stays
          removeHomeCopiesLocked('codex', codexHome);
          throw startFailure(
            START_FAILURE.accountMissing,
            `Codex account ${account} is not set up on this computer`,
          );
        }
        if (main && this.paths && mainSignedOut('codex', src)) {
          // signed out: no agent keeps a copy of the old login
          removeMainCopiesLocked('codex', this.paths.agents);
          rmSync(dest, { force: true });
          return;
        }
        if (!existsSync(src)) {
          // signed out (for instance from the page): no copy of the old login stays in the agent's home
          rmSync(dest, { force: true });
          return;
        }
        let gen: number | undefined;
        if (main) {
          noteMainSignedIn('codex');
          gen = signOutGeneration('codex');
          if (sessionHome) this.loginGens.set(sessionHome, { gen, folder });
        } else if (sessionHome)
          this.loginGens.set(sessionHome, { gen: signOutGeneration('codex', account), folder });
        // a copy written before a sign-out is never kept, whatever its refresh time
        const was = copyGeneration(codexHome);
        const crossed = gen !== undefined && was !== undefined && was !== gen;
        if (gen !== undefined) setCopyGeneration(codexHome, gen);
        // keep a copy that a running session of this agent already refreshed
        // (but not one that fails the checks of a login coming back: a private copy an agent edited is replaced by the owner's)
        if (
          !crossed &&
          existsSync(dest) &&
          lastRefresh(dest) > lastRefresh(src) &&
          !codexLoginProblem(
            readLoginJson(dest),
            readLoginJson(src),
            (this.host.now?.() ?? new Date()).getTime(),
          )
        ) {
          registerCodexLoginSecrets(dest);
          return;
        }
        writePrivate(dest, readFileSync(src, 'utf8'));
        registerCodexLoginSecrets(dest);
      },
      account,
      folder,
    );
  }

  /**
   * After a session: a refreshed login (newer `last_refresh`) goes back to the owner's file, so the next session starts valid.
   * GWP-77: the session's own home links `auth.json` to the agent's copy; a regular file there means Codex replaced the link
   * by a rename, and that newer login also goes back to the agent's copy (else it would keep a used refresh token).
   */
  private harvestLogin(codexHome: string, account?: string, sessionHome?: string): Promise<void> {
    if (this.cfg.authMode === 'api_key') return Promise.resolve();
    const bound = sessionHome ? this.loginGens.get(sessionHome) : undefined;
    if (sessionHome) this.loginGens.delete(sessionHome);
    const gen = bound?.gen;
    // the folder bound at prepare: after a removal the account's name no longer leads to its folder (nor to its lock)
    const folder = bound?.folder ?? this.loginFolder(account);
    return this.locked(
      () => {
        let mine = join(codexHome, 'auth.json');
        const own = sessionHome ? join(sessionHome, 'auth.json') : undefined;
        const src = join(folder, 'auth.json');
        if (account && account !== 'main') {
          const reg = this.host.accounts;
          const why = harvestBlocked('codex', {
            mainFile: src,
            agentsRoot: this.paths?.agents ?? '',
            account,
            gen,
            home: codexHome,
            extraFiles: own && isRegularFile(own) ? [own] : [],
            gone: () => reg?.registered(account) === false,
          });
          if (why) {
            (this.host.warn ?? ((m: string) => console.warn(`[codex] ${m}`)))(ACCOUNT_REMOVED);
            return;
          }
        } else if (this.paths) {
          // first, before any copy: a session that ran across a sign-out hands nothing back, not even to the agent's copy
          const why = harvestBlocked('codex', {
            mainFile: src,
            agentsRoot: this.paths.agents,
            gen,
            home: codexHome,
            extraFiles: own && isRegularFile(own) ? [own] : [],
          });
          if (why === 'crossed')
            (this.host.warn ?? ((m: string) => console.warn(`[codex] ${m}`)))(CROSSED_SIGN_OUT);
          if (why) return;
        }
        // an owner's login that is gone (signed out) is never re-created from a session's copy, nor kept in the agent's
        if (!existsSync(src)) return;
        if (own && isRegularFile(own)) {
          mine = own;
          if (lastRefresh(own) > lastRefresh(join(codexHome, 'auth.json'))) {
            registerCodexLoginSecrets(own);
            const ok = !codexLoginProblem(
              readLoginJson(own),
              readLoginJson(join(codexHome, 'auth.json')),
              (this.host.now?.() ?? new Date()).getTime(),
            );
            if (ok) writePrivate(join(codexHome, 'auth.json'), readFileSync(own, 'utf8'));
          }
        }
        if (!existsSync(mine)) return;
        if (lastRefresh(mine) <= lastRefresh(src)) return;
        // tokens the CLI refreshed are secrets from now on, whatever becomes of the file
        registerCodexLoginSecrets(mine);
        const parsed = readLoginJson(mine);
        const problem = codexLoginProblem(
          parsed,
          readLoginJson(src),
          (this.host.now?.() ?? new Date()).getTime(),
        );
        if (problem || !parsed) {
          (this.host.warn ?? ((m: string) => console.warn(`[codex] ${m}`)))(
            `the login left by a Codex session was not handed back to the owner: ${problem ?? 'unreadable'}`,
          );
          return;
        }
        writePrivate(src, `${JSON.stringify(parsed, null, 2)}\n`);
      },
      account,
      folder,
    );
  }

  private shellEnv(input: { env: Record<string, string> }): Record<string, string> {
    // CLAUDE_CONFIG_DIR names a folder the Codex agent has no use for (and a path the shell should not learn).
    const { CLAUDE_CONFIG_DIR: _c, ...rest } = input.env;
    return {
      ...agentEnv(rest, {}, this.parentEnv()),
      // git's background maintenance would take locks in the repository's `.git` root, which the sandbox keeps read-only
      GIT_CONFIG_COUNT: '2',
      GIT_CONFIG_KEY_0: 'maintenance.auto',
      GIT_CONFIG_VALUE_0: 'false',
      GIT_CONFIG_KEY_1: 'gc.auto',
      GIT_CONFIG_VALUE_1: '0',
    };
  }

  private profile(
    input: {
      cwd: string;
      sandbox: SandboxInfo;
      env: Record<string, string>;
      addDirs?: string[];
      readDirs?: string[];
      toolchainReadDirs?: string[];
      scopedVaults?: ScopedVaultInput[];
    },
    readOnlyCwd: boolean,
    mayCommit: boolean,
    shielded = false,
  ): CodexProfileInput {
    const root = this.paths?.root ?? dirname(dirname(input.sandbox.home));
    const script = selfCommand('aom').at(-1);
    const nuget = userNugetPackages(this.realHome());
    return {
      cwd: input.cwd,
      readOnlyCwd,
      platform: this.platform(),
      ...(shielded ? { shielded: true } : {}),
      sandbox: input.sandbox,
      gitDirs: gitCommonDirs(input.cwd),
      mayCommit,
      readDirs: input.readDirs ?? [],
      ...(input.scopedVaults?.length ? { scopedVaults: input.scopedVaults } : {}),
      addDirs: input.addDirs ?? [],
      toolchainReadPaths: toolchainReadPaths(
        [...this.cfg.toolchainPaths, ...(input.toolchainReadDirs ?? [])],
        process.execPath,
        this.realHome(),
      ),
      aomReadPaths: [this.paths?.bin ?? join(root, 'bin'), ...(script ? [dirname(script)] : [])],
      codexReadPaths: this.installPaths(),
      ...(nuget ? { nugetFallbackDir: nuget } : {}),
      ...(this.platform() === 'linux'
        ? { dotnetShmDir: DOTNET_SHM_DIR, pnpmLockDirs: usablePnpmLockDirs() }
        : {}),
    };
  }

  /** Returns the agent's shared Codex home (the login copy and the rollouts). */
  private prepareHome(sandbox: SandboxInfo): string {
    const home = codexHomeOf(sandbox);
    mkdirSync(home, { recursive: true, mode: 0o700 });
    return home;
  }

  /**
   * GWP-77: the session's own `CODEX_HOME` (`<codex home>/aom-sessions/<key>`): its global instructions (`AGENTS.md`) and
   * execpolicy (`rules/aom.rules`) are its own; `auth.json`, `sessions` and `archived_sessions` are relative links to the
   * agent's shared home (login refreshes and `resume <id>` keep working across sessions; no secret is copied).
   */
  private prepareSessionHome(
    codexHome: string,
    own: OwnSessionDir,
    instructionsMarkdown: string | undefined,
    permissions: AgentPermissions,
    roleKey: string,
    harness: boolean,
  ): { instructionsFile: string | undefined; rulesDir: string } {
    for (const d of SHARED_CODEX_DIRS) {
      mkdirSync(join(codexHome, d), { recursive: true, mode: 0o700 });
      symlinkSync(join('..', '..', d), join(own.dir, d));
    }
    if (this.cfg.authMode !== 'api_key')
      symlinkSync(join('..', '..', 'auth.json'), join(own.dir, 'auth.json'));
    // an earlier version's shared instructions and rules are not read any more (CODEX_HOME is the session's own)
    for (const f of ['AGENTS.md', 'AGENTS.override.md', join('rules', 'aom.rules')])
      rmSync(join(codexHome, f), { force: true });
    let instructionsFile: string | undefined;
    if (instructionsMarkdown !== undefined) {
      instructionsFile = join(own.dir, 'AGENTS.md');
      writeFileAtomic(instructionsFile, instructionsMarkdown);
    }
    const rulesDir = join(own.dir, 'rules');
    mkdirSync(rulesDir, { mode: 0o700 });
    writeFileAtomic(join(rulesDir, 'aom.rules'), codexRules(permissions, roleKey, harness));
    return { instructionsFile, rulesDir };
  }

  /**
   * Opens the session's own home and prepares it, and leases the skills; on failure nothing of it is left. The returned
   * `remove()` also releases the session's skills (after the own dir and its manifest are gone).
   */
  private openSession(
    input: ShiftStartInput | ChatStartInput,
    perms: AgentPermissions,
    roleKey: string,
    harness: boolean,
  ): { codexHome: string; own: OwnSessionDir; files: ReturnType<CodexAdapter['prepareSessionHome']> } {
    const codexHome = this.prepareHome(input.sandbox);
    const opened = openSessionDir(
      join(codexHome, AOM_SESSIONS_DIR),
      'shiftId' in input ? input.shiftId : input.chatId,
    );
    let lease: SkillLease | undefined;
    const own: OwnSessionDir = {
      ...opened,
      remove() {
        opened.remove();
        lease?.release();
      },
    };
    try {
      // The USER-scope skills folder, in the agent's private HOME (shared by its sessions, no flag points elsewhere): the
      // live sessions' grants, nothing from the owner or an earlier shift, never a change to another live session's skill,
      // and nothing written into the card's worktree.
      lease = leaseSkills({
        destRoot: codexSkillsDirOf(input.sandbox),
        trustedRoot: input.sandbox.home,
        // every account's Codex home of this agent shares the one HOME skills folder
        sessionsRoot: readdirSync(dirname(codexHome))
          .filter((n) => /^codex(-acct-[A-Za-z0-9_-]+)?$/.test(n))
          .map((n) => join(dirname(codexHome), n, AOM_SESSIONS_DIR)),
        ownDir: own.dir,
        skills: input.grantedSkills ?? [],
        warn: this.host.warn ?? ((m: string) => console.warn(`[codex] ${m}`)),
      });
      return {
        codexHome,
        own,
        files: this.prepareSessionHome(codexHome, own, input.instructionsMarkdown, perms, roleKey, harness),
      };
    } catch (err) {
      own.remove();
      throw err;
    }
  }

  private withExtra(cmd: CodexCommand): void {
    const x = this.host.extraArgs;
    if (x?.length)
      cmd.args.splice(
        cmd.args.indexOf('resume') >= 0 ? cmd.args.indexOf('resume') : cmd.args.lastIndexOf('--'),
        0,
        ...x,
      );
  }

  /**
   * Codex's own profile on Linux: the command inside the main-clone shield (as Claude Code's sessions), built with the stable
   * ref fence only (GWP-480). When the shield is off or cannot start, the command is built again with the whole fence in the
   * profile, so the other branches stay read-only. Other platforms: the command as built.
   */
  private async shieldedProfiled(
    cwd: string,
    build: (shielded: boolean) => CodexCommand,
  ): Promise<CodexCommand & { wrapped?: true }> {
    const platform = this.platform();
    if (platform !== 'linux') return build(false);
    const cmd = await shieldCommand(build(true), {
      gitDirs: gitCommonDirs(cwd),
      cwd,
      mainCloneShield: this.host.mainCloneShield ?? 'auto',
      sandboxMode: 'required',
      platform,
      ...(this.host.warn ? { warn: this.host.warn } : {}),
      ...(this.host.shieldBwrap ? { bwrap: this.host.shieldBwrap } : {}),
      ...(this.host.shieldProbe ? { probe: this.host.shieldProbe } : {}),
    });
    return cmd.wrapped ? cmd : build(false);
  }

  private spawn(
    cmd: CodexCommand & { wrapped?: true },
    cwd: string,
    parser: CodexStreamParser,
    logFile: string | undefined,
    codexHome: string,
    cleanup?: () => Promise<void>,
    account?: string,
    own?: OwnSessionDir,
  ): RuntimeSession {
    // GWP-538: the other branches are fenced inside the shield (Linux) or by Seatbelt (macOS); never by the table alone
    const fenced = !!cmd.wrapped || this.platform() === 'darwin';
    const session = this.spawnRaw(cmd, cwd, parser, logFile, codexHome, cleanup, account, own);
    session.otherBranchesFenced = fenced;
    return session;
  }

  private spawnRaw(
    cmd: CodexCommand & { wrapped?: true },
    cwd: string,
    parser: CodexStreamParser,
    logFile: string | undefined,
    codexHome: string,
    cleanup?: () => Promise<void>,
    account?: string,
    own?: OwnSessionDir,
  ): RuntimeSession {
    return spawnSession({
      bin: cmd.bin,
      args: cmd.args,
      cwd,
      env: cmd.env,
      inheritEnv: false,
      ...(cmd.wrapped ? { agentWrapped: true } : {}),
      input: cmd.stdin,
      parseLine: (l) => parser.parseLine(l),
      usage: () => parser.usage(),
      contextTokens: () => parser.contextTokens(),
      ...(logFile ? { logFile } : {}),
      exitError: () => (parser.resultError ? `codex: ${parser.resultError}` : undefined),
      authFailure: (stderr) => parser.authFailure || isCodexAuthFailureText(stderr),
      usageLimit: (stderr) =>
        codexUsageLimit(parser.usageLimitText ?? '', this.host.now?.()) ??
        codexUsageLimit(stderr, this.host.now?.()),
      onExit: async ({ code, authFailed, usageLimit }) => {
        try {
          const k = account ?? 'main';
          if (authFailed && this.cfg.authMode !== 'api_key' && !existsSync(this.loginFile(account))) {
            // the owner's login was removed while this session ran (signed out): not connected, not expired
            this.host.accounts?.get(k)?.auth.markNone();
          } else if (authFailed) {
            let mtimeMs = 0;
            try {
              mtimeMs = statSync(this.loginFile(account)).mtimeMs;
            } catch {
              /* no file */
            }
            // The owner's file was refreshed (by another session) after this session took its copy: the copy was stale,
            // not the login. The next session starts from the newer file, so the runtime stays available.
            const stale = lastRefresh(this.loginFile(account)) > lastRefresh(join(codexHome, 'auth.json'));
            if (!stale) {
              this.authBad.set(k, { mtimeMs });
              this.host.accounts?.get(k)?.auth.markExpired();
            }
          } else if (code === 0 && parser.usage().outputTokens > 0) this.authBad.delete(k);
          // the account hit its usage limit: it is paused (and reported) until the reset time
          if (usageLimit) this.host.accounts?.get(k)?.usage.markLimited(usageLimit.until);
          await this.harvestLogin(codexHome, account, own?.dir);
        } catch {
          /* best effort */
        } finally {
          await cleanup?.().catch(() => undefined);
          // the links go, never what they point at
          own?.remove();
        }
      },
    });
  }

  // -------------------------------------------------------------------------------------------- harness sandbox

  /** How Codex signs in right now (harness mode): the owner's login, or a stored OpenAI key that stays in the runner. */
  authSelection(
    orgId?: string,
    account?: string,
  ):
    | { via: 'login' }
    | { via: 'key'; apiKey: string; source: 'org' | 'workstation' }
    | { via: 'none'; reason: string } {
    if (this.cfg.authMode === 'api_key') {
      if (this.cfg.apiKey) return { via: 'key', apiKey: this.cfg.apiKey, source: 'workstation' };
      const k = this.host.store?.get('openai', orgId);
      if (k?.apiKey) return { via: 'key', apiKey: k.apiKey, source: k.source ?? 'workstation' };
      return {
        via: 'none',
        reason:
          'Codex has no API key: set runtimes.codex.apiKey in the Guildwise app config, or add an OpenAI key under Settings > AI accounts > Model keys',
      };
    }
    if (this.loginState(account) === 'ok') return { via: 'login' };
    return {
      via: 'none',
      reason:
        account && account !== 'main'
          ? `Codex account ${account} is not signed in on this computer: sign it in from Settings, AI accounts`
          : 'Codex is not signed in on this computer: run `codex login` as the Guildwise app user',
    };
  }

  private harnessSpec(
    input: {
      cwd: string;
      sandbox: SandboxInfo;
      env: Record<string, string>;
      addDirs?: string[];
      readDirs?: string[];
      toolchainReadDirs?: string[];
      scopedVaults?: ScopedVaultInput[];
    },
    readOnlyCwd: boolean,
    mayCommit: boolean,
    codexHome: string,
    /**
     * The session's own folder (its CODEX_HOME). It is its own writable bind: the access is the same as through `codexHome`, but
     * a mount point cannot be renamed away and recreated with a forged manifest, and the folder of all sessions around it is
     * read-only, so the other live sessions' manifests cannot be changed either.
     */
    ownDir: string,
    /** GWP-77: the session's own instructions, rules and skills manifest: read-only binds inside the writable own folder. */
    ownPaths: string[] = [],
  ): HarnessLaunch['sandbox'] {
    const root = this.paths?.root ?? dirname(dirname(input.sandbox.home));
    const script = selfCommand('aom').at(-1);
    const nuget = userNugetPackages(this.realHome());
    return {
      cwd: input.cwd,
      readOnlyCwd,
      home: input.sandbox.home,
      scratch: input.sandbox.scratch,
      tmp: input.sandbox.tmp,
      ...(input.sandbox.cacheRoot ? { cacheRoot: input.sandbox.cacheRoot } : {}),
      writable: [codexHome, ownDir],
      readonly: [
        ...toolchainReadPaths(
          [...this.cfg.toolchainPaths, ...(input.toolchainReadDirs ?? [])],
          process.execPath,
          this.realHome(),
        ),
        this.paths?.bin ?? join(root, 'bin'),
        ...(script ? [dirname(script)] : []),
        ...this.installPaths(),
        ...(input.addDirs ?? []),
        join(codexHome, AOM_SESSIONS_DIR),
        ...ownPaths,
      ],
      readDirs: input.readDirs ?? [],
      // a card shift: the other projects' folders and the `.git` of the organization vault are masked in the box
      ...(input.scopedVaults?.length ? { scopedVaults: input.scopedVaults } : {}),
      gitDirs: gitCommonDirs(input.cwd),
      mayCommit,
      ...(input.env.AOM_IPC_SOCKET ? { ipcSocket: input.env.AOM_IPC_SOCKET } : {}),
      ...(nuget ? { nugetFallbackDir: nuget } : {}),
      ...(process.platform === 'linux'
        ? { dotnetShmDir: DOTNET_SHM_DIR, pnpmLockDirs: usablePnpmLockDirs() }
        : {}),
    };
  }

  /**
   * One session in the runner's harness sandbox: bubblewrap around the whole CLI, the network only through the egress proxy
   * (domain allow-list, the owner's private endpoints), the model key (when there is one) added upstream by the proxy so it never
   * exists in the box, the login file (when there is one) hidden from the shell the agent's commands run in.
   */
  private async runHarness(
    input: ShiftStartInput | ChatStartInput,
    o: {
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
      /** GWP-652: the CEO read box (aom-only shell, no shell hosts, `aom file` granted). */
      readBox?: boolean;
    },
  ): Promise<RuntimeSession> {
    const seatbelt = this.seatbeltScoped(o.writeScope !== undefined);
    // a write check of this runtime still queued or running decides first
    if (!seatbelt) await this.writeCheck?.idle();
    const sb = seatbelt ? this.seatbeltProbe() : await this.probeSandbox();
    if (!sb.ok)
      throw startFailure(START_FAILURE.privateSpace, `the Codex sandbox is unavailable: ${sb.reason}`);
    await this.dropCopiesIfSignedOut(input.account);
    const sel = this.authSelection(input.orgId, input.account);
    if (sel.via === 'none')
      throw startFailure(
        this.cfg.authMode === 'api_key' ? START_FAILURE.apiKey : START_FAILURE.signIn,
        sel.reason,
      );
    // macOS has no second sandbox for the shell: the login file would be readable by the agent's commands
    if (seatbelt && sel.via === 'login')
      throw new Error(
        `runtime_role_refused: ${pathLimitedEditRefusal("the login file cannot be kept from the agent's commands in the private space on macOS; use an API key")}`,
      );
    const { codexHome, own, files } = this.openSession(input, o.perms, o.roleKey, true);
    try {
      return await this.runHarnessIn(input, o, sel, codexHome, own, files);
    } catch (err) {
      own.remove();
      throw err;
    }
  }

  private async runHarnessIn(
    input: ShiftStartInput | ChatStartInput,
    o: {
      prompt: string;
      chat: boolean;
      readOnlyCwd: boolean;
      mayCommit: boolean;
      perms: AgentPermissions;
      roleKey: string;
      writeScope?: WriteScope;
      extraHosts?: string[];
      readBox?: boolean;
    },
    sel: { via: 'login' } | { via: 'key'; apiKey: string; source: 'org' | 'workstation' },
    codexHome: string,
    own: OwnSessionDir,
    files: ReturnType<CodexAdapter['prepareSessionHome']>,
  ): Promise<RuntimeSession> {
    await this.prepareLogin(codexHome, input.account, own.dir);
    const seatbelt = this.seatbeltScoped(o.writeScope !== undefined);
    // macOS: the bridge's loopback port is reachable by other local processes, so the key route checks a stand-in of its own
    const bearer = seatbelt ? `aom-codex-box-${randomBytes(24).toString('base64url')}` : undefined;
    // Q68: no shell tool, or a chat: the box's shell runs `aom ...` and nothing else, whatever Codex's own rules say
    const aomOnly = !o.perms.allowedTools.includes('shell') || o.chat;
    // GWP-652: `aom file` reads with the box's masks only where every command runs in the box and the shell runs only aom
    if (o.readBox && (!aomOnly || seatbelt))
      throw new Error(
        "codex_role_refused: the read box needs the aom-only shell in the Guildwise app's private space",
      );
    const authFile = join(codexHome, 'auth.json');
    // GWP-657: every model answer of a session that may only run aom passes the exec gate (aom-only mode)
    const aomOnlyLogin =
      aomOnly && !seatbelt && sel.via === 'login'
        ? codexLoginUpstream(authFile, this.host.upstream?.url)
        : undefined;
    if (aomOnlyLogin && 'refuse' in aomOnlyLogin)
      throw new Error(`codex_role_refused: ${aomOnlyLogin.refuse}`);
    if (aomOnly && files.instructionsFile)
      writeFileAtomic(
        files.instructionsFile,
        `${readFileSync(files.instructionsFile, 'utf8')}${CODEX_AOM_ONLY_FORM_NOTE}`,
      );
    const cmdFor = (port: number): CodexCommand => {
      const shellEnv = withProxyEnv(this.shellEnv(input), port);
      // GWP-638: Codex sets these on every command it starts (shell_environment_policy), past the launch's own strip
      if (aomOnly) stripShellStartupEnv(shellEnv);
      const c = buildCodexHarnessCommand(
        {
          prompt: o.prompt,
          cwd: input.cwd,
          model: input.agent.model,
          ...(input.agent.effort ? { effort: input.agent.effort } : {}),
          ...(input.resumeSessionId ? { resumeSessionId: input.resumeSessionId } : {}),
          shellEnv,
          web: o.perms.allowedTools.includes('web'),
          codexHome: own.dir,
          auth: sel.via,
          bridgePort: port,
          ...(aomOnly ? { aomOnly: true as const } : {}),
          ...(aomOnlyLogin ? { baseUrl: `http://127.0.0.1:${port}${CODEX_LOGIN_ROUTE}` } : {}),
        },
        this.cfg,
        this.parentEnv(),
      );
      if (bearer && sel.via === 'key') c.env.CODEX_API_KEY = bearer;
      this.withExtra(c);
      return c;
    };
    const cmd = cmdFor(BRIDGE_PORT);
    const warn = this.host.warn ?? ((m: string) => console.warn(`[codex] ${m}`));
    const gated = (r: EgressRoute, responses: string): EgressRoute[] =>
      codexAomOnlyRoutes(r, responses, (callId, why) =>
        warn(`codex aom-only gate: refused ${callId.slice(0, 80)}: ${why.slice(0, 300)}`),
      );
    const keyRoute: EgressRoute | undefined =
      sel.via === 'key'
        ? {
            prefix: '/openai',
            upstream: this.host.upstream?.url ?? 'https://api.openai.com',
            headers: { authorization: `Bearer ${sel.apiKey}` },
            ...(bearer ? { bearer } : {}),
          }
        : undefined;
    const routes: EgressRoute[] | undefined = keyRoute
      ? aomOnly && !seatbelt
        ? gated(keyRoute, '/v1/responses')
        : [keyRoute]
      : aomOnlyLogin && 'upstream' in aomOnlyLogin
        ? gated(
            {
              prefix: CODEX_LOGIN_ROUTE,
              upstream: aomOnlyLogin.upstream,
              headers: {},
              dynamicHeaders: () => {
                const r = codexLoginUpstream(authFile, this.host.upstream?.url);
                if ('refuse' in r) throw new RouteCredentialError(r.refuse);
                return { authorization: `Bearer ${r.token}` };
              },
            },
            '/responses',
          )
        : undefined;
    const testServices = harnessTestServices(input, o.roleKey, o.chat);
    const launch: HarnessLaunch = {
      cliHosts: [
        ...(sel.via === 'key' ? ['api.openai.com'] : ['chatgpt.com', 'auth.openai.com', 'api.openai.com']),
        ...(this.host.upstream ? [new URL(this.host.upstream.url).hostname] : []),
      ],
      ...(this.host.upstream
        ? { proxyTest: { allowPrivate: true as const, resolve: async () => '127.0.0.1' } }
        : {}),
      extraHosts: o.extraHosts ?? this.cfg.extraAllowedDomains ?? [],
      ...(this.host.store?.endpoints().length ? { privateEndpoints: this.host.store.endpoints() } : {}),
      ...(testServices ? { testServices } : {}),
      ...(routes ? { routes } : {}),
      sandbox: {
        ...this.harnessSpec(input, o.readOnlyCwd, o.mayCommit, codexHome, own.dir, [
          ...(files.instructionsFile ? [files.instructionsFile] : []),
          files.rulesDir,
          // written by the runner before the launch: the next start trusts it to know which skills this session holds
          join(own.dir, SKILLS_MANIFEST),
        ]),
        ...(o.writeScope ? { writeScope: o.writeScope } : {}),
      },
      hiddenFromShell: sel.via === 'login' ? [authFile, join(own.dir, 'auth.json')] : [],
      unsetForShell: ['CODEX_API_KEY', 'CODEX_HOME'],
      // Codex starts `/bin/bash` by its absolute path: the masking shell is mounted over the box's bash
      replaceShell: true,
      ...(aomOnly ? { aomOnlyShell: true as const } : {}),
      // GWP-652: the read box's shell reaches no host of the workstation's list
      ...(o.readBox ? { noShellHosts: true as const } : {}),
      cmd: { bin: cmd.bin, args: cmd.args, env: cmd.env },
    };
    let harness: LaunchedHarness;
    if (seatbelt) {
      // no shell shim on macOS: a role that needs the aom-only shell is refused (fail closed), the login was refused above;
      // Codex's own `shell_environment_policy` (inherit none) keeps its key variable from the commands it starts
      if (launch.aomOnlyShell)
        throw new Error(
          `runtime_role_refused: ${pathLimitedEditRefusal('a shell limited to aom cannot be enforced in the private space on macOS')}`,
        );
      const root = this.paths?.root ?? dirname(dirname(input.sandbox.home));
      const { hiddenFromShell: _h, unsetForShell: _u, replaceShell: _r, cmd: _c, ...rest } = launch;
      harness = await (this.host.macLaunch ?? launchMacScopedBox)({
        ...rest,
        hiddenReads: macHiddenReads(root, this.realHome(), this.parentEnv(), [
          this.loginFolder(),
          ...(this.host.accounts?.list().map((a) => a.folder) ?? []),
        ]),
        home: this.realHome(),
        cmd: (port) => {
          const c = cmdFor(port);
          return { bin: c.bin, args: c.args, env: c.env };
        },
      });
    } else harness = await (this.host.launch ?? launchInHarnessSandbox)(launch);
    const parser = new CodexStreamParser({
      model: input.agent.model,
      chat: o.chat,
      ...(sel.via === 'key' ? { key: { source: sel.source, provider: 'openai' } } : {}),
    });
    // GWP-538: the harness box binds every ref fence read-only, so no other branch can change
    const session = this.spawn(
      { ...cmd, bin: harness.command.bin, args: harness.command.args, env: harness.command.env },
      input.cwd,
      parser,
      input.logFile,
      codexHome,
      () => harness.cleanup(),
      input.account,
      own,
    );
    session.otherBranchesFenced = true;
    // GWP-652: the folders `aom file` may read; the runner names them only to this session
    if (o.readBox) session.inBoxReadRoots = [input.cwd, ...(input.readDirs ?? [])];
    return session;
  }

  async start(input: ShiftStartInput): Promise<RuntimeSession> {
    this.assertRole(input.agent.roleKey, input.agent.isDevops, input.agent.permissions);
    if (input.devopsGuard || input.kind === 'devops' || isDevopsRole(input.agent)) {
      // GWP-509: DevOps on Codex runs only in the runner's safety box, in its harness sandbox (never Codex's own sandbox):
      // the inner box, or the outer box with the guard shell; fails closed where the guard shell cannot cover Codex's shell
      const refusal = harnessDevopsRefusal(CODEX_RUNTIME, input, this.devopsEnv());
      if (refusal) throw new Error(`codex_role_refused: ${refusal}`);
      return this.startBoxed(input, false);
    }
    if (isCeoSession(input)) return this.startCeo(input, false);
    const perms = input.agent.permissions;
    const edit = perms.allowedTools.includes('edit');
    // path-limited edit: the runner's sandbox with a write scope, or a refusal naming the guarantee. Codex's own profile is
    // not proven to keep writes inside the allowed paths, so it is refused here before any profile is built.
    const pathLimited = edit && isPathLimitedEdit(input.agent);
    const writeScope = harnessWriteScope({
      pathLimited,
      ...(await this.pathLimitedInput(pathLimited)),
      cwd: input.cwd,
      globs: input.writeScopeGlobs ?? perms.writableGlobs ?? [],
    });
    // macOS: a path-limited session runs in the runner's Seatbelt box, never in Codex's own profile
    if (this.sandboxKind() === 'harness' || (writeScope && this.seatbeltScoped(true)))
      return withWriteScope(
        await this.runHarness(input, {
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
    // never reached for a path-limited session (refused above), checked again: no unconfined launch
    if (writeScope)
      throw new Error("codex_role_refused: path-limited edit needs the Guildwise app's private space");
    await this.assertCanRun(input.account);
    const { codexHome, own } = this.openSession(input, perms, input.agent.roleKey, false);
    try {
      await this.prepareLogin(codexHome, input.account, own.dir);
      return await this.startProfiled(input, perms, edit, codexHome, own);
    } catch (err) {
      own.remove();
      throw err;
    }
  }

  private async startProfiled(
    input: ShiftStartInput,
    perms: AgentPermissions,
    edit: boolean,
    codexHome: string,
    own: OwnSessionDir,
  ): Promise<RuntimeSession> {
    const cmd = await this.shieldedProfiled(input.cwd, (shielded) => {
      const c = buildCodexCommand(
        {
          prompt: input.prompt,
          cwd: input.cwd,
          model: input.agent.model,
          ...(input.agent.effort ? { effort: input.agent.effort } : {}),
          ...(input.resumeSessionId ? { resumeSessionId: input.resumeSessionId } : {}),
          shellEnv: this.shellEnv(input),
          profile: this.profile(input, !edit, edit && perms.mayCommit, shielded),
          web: perms.allowedTools.includes('web'),
          codexHome: own.dir,
        },
        this.cfg,
        this.parentEnv(),
      );
      this.withExtra(c);
      return c;
    });
    return this.spawn(
      cmd,
      input.cwd,
      new CodexStreamParser({ model: input.agent.model }),
      input.logFile,
      codexHome,
      undefined,
      input.account,
      own,
    );
  }

  async startChat(input: ChatStartInput): Promise<RuntimeSession> {
    if (isDevopsRole(input.agent)) {
      // GWP-509: a DevOps chat turn runs in the inner box (harness sandbox only); never anywhere else
      if (input.devopsBox !== true || this.sandboxKind() !== 'harness')
        throw new Error(
          `codex_role_refused: ${devopsUnboxedProblem(CODEX_RUNTIME, { ...this.devopsEnvironment(), platform: this.platform() })}`,
        );
      return this.startBoxed(input, true);
    }
    if (input.agent.roleKey === 'ceo') return this.startCeo(input, true);
    if (input.intake)
      throw new Error(
        'codex_role_refused: the intake chat needs the Jira tool (MCP), which Codex does not get',
      );
    if (this.sandboxKind() === 'harness')
      // A chat reads: its working folder is read-only (a card's worktree, or the scratch folder of a session turn).
      return this.runHarness(input, {
        prompt: input.message,
        chat: true,
        readOnlyCwd: true,
        mayCommit: false,
        perms: input.agent.permissions,
        roleKey: input.agent.roleKey,
      });
    await this.assertCanRun(input.account);
    const { codexHome, own } = this.openSession(input, input.agent.permissions, input.agent.roleKey, false);
    try {
      await this.prepareLogin(codexHome, input.account, own.dir);
      return await this.startChatProfiled(input, codexHome, own);
    } catch (err) {
      own.remove();
      throw err;
    }
  }

  private async startChatProfiled(
    input: ChatStartInput,
    codexHome: string,
    own: OwnSessionDir,
  ): Promise<RuntimeSession> {
    // A chat reads: its working folder is read-only (a card's worktree, or the scratch folder of a session turn).
    const readDirs = [...new Set([...(input.readDirs ?? [])])];
    const cmd = await this.shieldedProfiled(input.cwd, (shielded) => {
      const c = buildCodexCommand(
        {
          prompt: input.message,
          cwd: input.cwd,
          model: input.agent.model,
          ...(input.agent.effort ? { effort: input.agent.effort } : {}),
          ...(input.resumeSessionId ? { resumeSessionId: input.resumeSessionId } : {}),
          shellEnv: this.shellEnv(input),
          profile: this.profile({ ...input, readDirs }, true, false, shielded),
          web: input.agent.permissions.allowedTools.includes('web'),
          codexHome: own.dir,
        },
        this.cfg,
        this.parentEnv(),
      );
      this.withExtra(c);
      return c;
    });
    return this.spawn(
      cmd,
      input.cwd,
      new CodexStreamParser({ model: input.agent.model, chat: true }),
      input.logFile,
      codexHome,
      undefined,
      input.account,
      own,
    );
  }
}

/** What every session's own `CODEX_HOME` links to in the agent's shared home (the rollouts `resume <id>` reads). */
const SHARED_CODEX_DIRS = ['sessions', 'archived_sessions'] as const;

const isRegularFile = (p: string): boolean => {
  try {
    return lstatSync(p).isFile();
  } catch {
    return false;
  }
};

/** The main repository's `.git` dir of a linked worktree (empty for a plain clone, whose `.git` is inside the workspace). */
export function gitCommonDirs(cwd: string): string[] {
  const admin = gitAdminDirOf(cwd);
  if (!admin) return [];
  return /[\\/]worktrees[\\/][^\\/]+$/.test(admin) ? [resolve(admin, '..', '..')] : [admin];
}
