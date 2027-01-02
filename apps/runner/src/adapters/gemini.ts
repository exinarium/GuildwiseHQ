import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';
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
  type Stats,
  statSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { homedir, hostname, tmpdir, userInfo } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import {
  type AgentPermissions,
  devopsMacRuntimeText,
  devopsUnboxedProblem,
  GEMINI_RUNTIME,
  isDevopsRole,
  isPathLimitedEdit,
  RUNTIME_GUARANTEES,
  type RuntimeEnvironment,
  runtimeRoleProblem,
} from '@aom/shared';
import { execa } from 'execa';
import { KEEP_NOTHING, type KeepRule, resetBoxDir, roOverlay } from '../box/config-dir.ts';
import { devopsBoxProbe, devopsGuardShellProbe } from '../box/devops-launch.ts';
import {
  type HarnessBoxCli,
  type HarnessModelRoute,
  harnessDevopsRefusal,
  launchHarnessDevopsBox,
  modelRouteProblem,
} from '../box/harness-devops-box.ts';
import { PROVIDER_UPSTREAMS } from '../box/launch.ts';
import { launchMacScopedBox, macHiddenReads } from '../box/macos-launch.ts';
import { leaseSkills, type SkillLease } from '../capabilities/live-skills.ts';
import type { GeminiRuntimeConfig } from '../config.ts';
import type { ProviderStore } from '../direct/store.ts';
import type { RunnerPaths } from '../paths.ts';
import type { ProbeDirs, probeAgentBoxWrites } from '../sandbox/agent-box-probe.ts';
import type { BoxWriteCheck, WriteCheckQueue } from '../sandbox/box-write-check.ts';
import {
  harnessWriteScope,
  type PathLimitedEnforcement,
  pathLimitedEnforcement,
  withWriteScope,
} from '../sandbox/path-limited.ts';
import { runtimeWriteCheck } from '../sandbox/runtime-write-check.ts';
import { agentTmpRoot, DOTNET_SHM_DIR, usablePnpmLockDirs, userNugetPackages } from '../sandbox/sandbox.ts';
import type { WriteScope } from '../sandbox/write-scope.ts';
import { registerSecret } from '../secrets/redact.ts';
import { selfCommand } from '../shims.ts';
import { toolchainsRoot } from '../toolchain/user-install.ts';
import { lookupBin } from './bin-lookup.ts';
import { ceoReadBoxFallback, harnessReadBoxMissing, isCeoReadBoxShift, warnReadBox } from './ceo-read-box.ts';
import { agentEnv, toolchainReadPaths } from './claude-policy.ts';
import {
  AOM_SESSIONS_DIR,
  geminiInstructionsName,
  type OwnSessionDir,
  openSessionDir,
  writeFileAtomic,
} from './claude-session-settings.ts';
import { findBinary, gitCommonDirs } from './codex.ts';
import { deniedShellPrefixes } from './denied-shell.ts';
import {
  GeminiStreamParser,
  geminiSignInExit,
  geminiUsageLimit,
  isGeminiAuthFailureText,
} from './gemini-stream-parser.ts';
import { harnessBoxFor, probeHarnessBox } from './harness-box.ts';
import { harnessCeoProfile, isCeoSession } from './harness-ceo.ts';
import {
  BRIDGE_PORT,
  type HarnessLaunch,
  harnessTestServices,
  installDirsOf,
  type LaunchedHarness,
  launchInHarnessSandbox,
} from './harness-session.ts';
import { GEMINI_DEF, type LoginAccountRegistry } from './login-accounts.ts';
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
 * The Gemini CLI runtime (docs/RUNNER.md, "Gemini CLI runtime"). Verified against @google/gemini-cli 0.65.0 (npm, 2026-10-24) by
 * running the real binary against a fake Gemini API; the facts used are:
 * - `gemini -p '' --output-format stream-json --approval-mode yolo --skip-trust -m <model>` reads the prompt from stdin (the `-p`
 *   value is appended to it) and prints one JSON event per line (`gemini-stream-parser.ts`). `--resume <session id>` continues a
 *   session by its id. Headless mode refuses a folder that is not trusted, hence `--skip-trust`.
 * - `GEMINI_CLI_HOME` is the root of its user folder (`<root>/.gemini`: settings, GEMINI.md, credentials, sessions, skills,
 *   policies); `<root>/.agents/skills` and `<root>/.gemini/skills` are its user-scope skills (Agent Skills, SKILL.md).
 * - A system settings or defaults file (`GEMINI_CLI_SYSTEM_SETTINGS_PATH`, `GEMINI_CLI_SYSTEM_DEFAULTS_PATH`) is skipped unless
 *   its folder is owned by root; the user file `<root>/.gemini/settings.json` is read without that check (GWP-698). Without an
 *   auth type in its settings the CLI guesses one from the environment and ends with exit code 41.
 * - The policy engine (`--admin-policy <file.toml>`, tier "admin", above user and workspace settings) allows, denies or asks per
 *   tool and per shell command prefix; in headless mode "ask" is a refusal. This is how a role without a shell is limited to `aom`.
 * - Its own sandbox (docker, podman, seatbelt, runsc) is not used: seatbelt is macOS only, the containers do not carry the `aom`
 *   command or the runner's socket, and its Linux "tool sandbox" binds the whole filesystem read-only (the owner's home included).
 *   The runner puts the whole CLI in its own bubblewrap sandbox instead (`sandbox/harness-sandbox.ts`).
 * - Sign-in: the Google login is kept in the OS keychain, or in `<home>/.gemini/gemini-credentials.json` (AES-GCM under a key
 *   derived from host and user name) when the keychain is not used (`GEMINI_FORCE_FILE_STORAGE=true`, WSL), or in the older
 *   `oauth_creds.json`. An API key is `GEMINI_API_KEY`.
 */
export const GEMINI_VERIFIED_VERSION = '0.65.0';
export const GEMINI_MIN_VERSION: readonly [number, number, number] = [0, 65, 0];

type GeminiConfig = Omit<GeminiRuntimeConfig, 'accounts'> & {
  accounts?: GeminiRuntimeConfig['accounts'];
  bin: string;
};
type SandboxInfo = Pick<ShiftStartInput['sandbox'], 'home' | 'configDir' | 'scratch' | 'tmp' | 'cacheRoot'>;

/** Under tests and the mock runtime a binary on PATH is NOT picked up (a real `gemini` could spend tokens): only an explicit `bin`. */
export function detectGemini(
  cfg: GeminiRuntimeConfig | undefined,
  opts: { platform?: NodeJS.Platform; pathVar?: string; home?: string; blocked?: boolean } = {},
): string | undefined {
  if (cfg?.enabled === false) return undefined;
  const platform = opts.platform ?? process.platform;
  if (platform !== 'linux' && platform !== 'darwin') return undefined;
  if (opts.blocked && !cfg?.bin) return undefined;
  return findBinary(cfg?.bin ?? 'gemini', opts.pathVar, opts.home);
}

/** The agent's private Gemini root: `agents/<id>/gemini` (`GEMINI_CLI_HOME`); the CLI's files are in its `.gemini` folder. */
export const geminiHomeOf = (sandbox: Pick<SandboxInfo, 'configDir'>): string => {
  // one Gemini home per account per agent (S-A), like the Claude config dir
  const m = /^claude-acct-(.+)$/.exec(basename(sandbox.configDir));
  return join(dirname(sandbox.configDir), m ? `gemini-acct-${m[1]}` : 'gemini');
};

/** The main account's `.gemini` folder: `loginDir`, else `$GEMINI_CLI_HOME/.gemini`, else `~/.gemini`. */
export function geminiMainFolder(
  cfg: { loginDir?: string | undefined } | undefined,
  home: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (cfg?.loginDir) return expandHome(cfg.loginDir, home);
  return env.GEMINI_CLI_HOME ? join(env.GEMINI_CLI_HOME, '.gemini') : join(home, '.gemini');
}
const dotGemini = (ghome: string): string => join(ghome, '.gemini');
const GEMINI_SHORT = RUNTIME_GUARANTEES[GEMINI_RUNTIME]?.short ?? 'Gemini CLI';

/** The CLI's install folders (the bundle and its package), read-only inside the sandbox. */
export function geminiInstallDirs(bin: string): string[] {
  return installDirsOf(bin, ['@google/gemini-cli'], realpathSync);
}

// ------------------------------------------------------------------------------------------------ settings and policy

export interface GeminiSettingsInput {
  /** The API key goes through the runner's proxy: the CLI is told to use a key (a dummy) and a local base URL. */
  auth: 'oauth-personal' | 'gemini-api-key';
  /** GWP-570 (macOS): no pseudo-terminal shell (the Seatbelt box opens no pty); the CLI runs shell commands through a pipe. */
  noInteractiveShell?: boolean;
}

/** GWP-710/GWP-720: no MCP server is granted to any session (normal or DevOps box); the CLI reads an empty allow-list as
 * "allow all", so the allow-list (on argv and in the settings) holds this name, which no configured server has. */
export const GEMINI_NO_MCP_SERVER = 'aom-no-mcp-server';

/**
 * GWP-654: the DevOps box's system settings (`GEMINI_CLI_SYSTEM_SETTINGS_PATH`, a read-only file the runner writes at every
 * start; the same pins go into the box's user `settings.json`). They switch off what the CLI honours from a settings file:
 * hooks, tool discovery and call commands, the MCP servers of the settings, the Gemma router's server and the variables of a
 * `.env` file in the request folder.
 *
 * GWP-720: what these pins do NOT do, and what enforces it instead (Gemini CLI 0.65.0 and 0.74.1):
 * - Extensions and MCP servers are kept off by argv (`buildGeminiCommand`): `-e none` and `--allowed-mcp-server-names` with
 *   {@link GEMINI_NO_MCP_SERVER}, plus the `mcp_*` deny of the admin-tier `--admin-policy` (`geminiBoxPolicy`).
 * - No extension, policy, command or `.env` a turn leaves survives the next start: the box reset (`geminiBoxKeepState`).
 * - There is no `admin` key, and it must not come back: the CLI ignores `admin.*` from every settings file (only remote admin
 *   controls count).
 * - `mcp.allowed` is never `[]`: the CLI reads an empty list as "no limit".
 */
export function geminiBoxSystemSettings(): Record<string, unknown> {
  return {
    hooksConfig: { enabled: false },
    hooks: {},
    tools: { discoveryCommand: '', callCommand: '', sandbox: false },
    mcp: { serverCommand: '', allowed: [GEMINI_NO_MCP_SERVER] },
    mcpServers: {},
    experimental: { gemmaModelRouter: { enabled: false, autoStartServer: false }, extensionReloading: false },
    advanced: { ignoreLocalEnv: true },
    // no effect on the CLI by itself (an empty list falls back to <home>/.gemini/policies, which the box reset empties at every
    // start); kept so that the merge with the computer's settings (mergeUnderPins) drops a policyPaths set there
    policyPaths: [],
  };
}

const isPlainObject = (x: unknown): x is Record<string, unknown> =>
  !!x && typeof x === 'object' && !Array.isArray(x);

/** `over` on top of `base`, object by object; an empty object or any other value in `over` replaces what `base` has. */
function mergeSettings(
  base: Record<string, unknown>,
  over: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(over)) {
    const b = out[k];
    out[k] = isPlainObject(b) && isPlainObject(v) && Object.keys(v).length ? mergeSettings(b, v) : v;
  }
  return out;
}

/**
 * GWP-665: the computer's own Gemini system settings file: `GEMINI_CLI_SYSTEM_SETTINGS_PATH` of the runner's own environment,
 * else the platform's default (the box overrides that variable, so without the merge below the computer's file is not read).
 */
export function computerGeminiSystemSettingsPath(
  parent: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): string {
  const own = parent.GEMINI_CLI_SYSTEM_SETTINGS_PATH;
  if (own) return own;
  if (platform === 'darwin') return '/Library/Application Support/GeminiCli/settings.json';
  if (platform === 'win32') return 'C:\\ProgramData\\gemini-cli\\settings.json';
  return '/etc/gemini-cli/settings.json';
}

/** JSON with comments and trailing commas (as the Gemini CLI reads its settings) to plain JSON text. */
function stripJsonc(text: string): string {
  let out = '';
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i] as string;
    const n = text[i + 1];
    if (inString) {
      out += c;
      if (c === '\\') {
        out += n ?? '';
        i++;
      } else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') {
      inString = true;
      out += c;
    } else if (c === '/' && n === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      out += '\n';
    } else if (c === '/' && n === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end < 0 ? text.length : end + 1;
    } else if (c === ',') {
      // a trailing comma: the next non-space character closes the object or array
      const rest = text.slice(i + 1).match(/^\s*(\S)/);
      if (rest?.[1] !== '}' && rest?.[1] !== ']') out += c;
    } else out += c;
  }
  return out;
}

/**
 * GWP-665: the computer's Gemini system settings as an object (comments and trailing commas allowed), or null when the file is
 * missing, unreadable, not JSON or not an object. `warn` gets one line naming the path on a parse error (never the content).
 */
export function readComputerGeminiSettings(
  file: string,
  warn?: (m: string) => void,
): Record<string, unknown> | null {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  try {
    const v: unknown = JSON.parse(stripJsonc(text));
    return isPlainObject(v) ? v : null;
  } catch {
    warn?.(
      `the computer's Gemini settings file ${file} could not be read as JSON; the box uses the Guildwise app's settings only`,
    );
    return null;
  }
}

/**
 * GWP-665: the computer's settings under the runner's pins: every key the runner sets wins (a primitive, an array or an EMPTY
 * object replaces, so `hooks: {}` and `mcpServers: {}` drop the computer's hooks and servers; a non-empty object recurses, so
 * `security.auth.enforcedType` stays next to the pinned `security.auth.selectedType`), and the computer's other keys are kept.
 * The computer's `admin` keys pass through as they are (the runner pins none; the CLI ignores `admin.*` from files).
 */
export function mergeUnderPins(
  computer: Record<string, unknown> | null,
  pins: Record<string, unknown>,
): Record<string, unknown> {
  return computer ? mergeSettings(computer, pins) : pins;
}

/**
 * GWP-654: the DevOps box's user `settings.json` (`home/.gemini/settings.json`, rewritten at every start): the agent's settings
 * with the box pins of {@link geminiBoxSystemSettings} on top. The CLI skips a system settings file whose folder is not owned by
 * root, which a file the runner writes never is, so the pins have to be in the user layer too; the workspace layer that could
 * outrank them is hidden behind the tmpfs mask on `<cwd>/.gemini`.
 */
export function geminiBoxSettings(i: GeminiSettingsInput): Record<string, unknown> {
  return mergeSettings(geminiSettings(i), geminiBoxSystemSettings());
}

/**
 * GWP-654: what of a DevOps box's config dir survives a start on the Gemini CLI: only the saved chats
 * (`home/.gemini/tmp/<project hash>/chats/`) and the project hash map (`home/.gemini/projects.json`) when a session is resumed.
 * Never extensions, commands, policies, `.env` files, the Gemma router's binary or anything else in the box home.
 */
export function geminiBoxKeepState(resume?: string): KeepRule {
  if (!resume || !GEMINI_SESSION_ID.test(resume)) return KEEP_NOTHING;
  const chats = ['home', '.gemini', 'tmp', '*', 'chats'];
  return (rel, isFile) => {
    if (isFile)
      return (
        (rel.length === 3 && rel[0] === 'home' && rel[1] === '.gemini' && rel[2] === 'projects.json') ||
        (rel.length === chats.length + 1 && chats.every((x, n) => x === '*' || rel[n] === x))
      );
    return rel.length <= chats.length && rel.every((x, n) => chats[n] === '*' || chats[n] === x);
  };
}

/**
 * GWP-654: the request folder's `.gemini` (the workspace layer), made a real, empty-able folder the DevOps box hides behind a
 * tmpfs: a link or a file planted at that name is removed first (a mask on a link would land wherever it points). Returns it.
 */
export function workspaceGeminiDir(cwd: string): string {
  const p = join(cwd, '.gemini');
  try {
    if (!lstatSync(p).isDirectory()) rmSync(p, { force: true });
  } catch {
    // not there yet
  }
  mkdirSync(p, { recursive: true, mode: 0o700 });
  return p;
}

// ------------------------------------------------------------------------------------------------ the session home (GWP-710)

/**
 * GWP-710: what a normal session's Gemini home keeps across starts. Everything else under the home and its `.gemini` folder is
 * removed at every start (a name the runner does not know is untrusted), and so is a link at any name.
 */
export const GEMINI_HOME_KEEP = {
  root: {
    /** `.gemini`: walked below. `aom-sessions`: the per-session folders, owned by the sweep, read-only in every box. */
    dirs: ['.gemini', AOM_SESSIONS_DIR],
    /** The runner's empty stand-in (the CLI reads `<home>/.env` even with `advanced.ignoreLocalEnv`); read-only in every box. */
    files: ['.env'],
    /** The runner's empty stand-in for the user agent skills; emptied at every start, read-only in every box. */
    emptyDirs: ['.agents'],
  },
  gemini: {
    files: [
      // the runner's file and the mount point of every session's own settings: rewritten, never removed
      'settings.json',
      // the login copy (prepareLogin / harvestLogin)
      'oauth_creds.json',
      'gemini-credentials.json',
      'google_accounts.json',
      'installation_id',
      // the project registry: a resumed session finds its `tmp/<id>` through it
      'projects.json',
      // the runner's empty stand-in, read-only in every box
      '.env',
    ],
    /** A live session's instructions (a read-only bind in its box); a dead session's go with the sweep. */
    filePatterns: [/^GEMINI\.aom-[^/]+\.md$/],
    /**
     * `tmp`: the chats and other session data, kept whole except `tmp/bin` (binaries the CLI downloads and runs, such as
     * ripgrep; a session of the same agent that is still running loses them and the CLI falls back to its own search or
     * downloads them again). `skills`: left to the skill lease.
     */
    dirs: ['tmp', 'skills'],
    /** Kept as folders, their content removed at every start; read-only in every box (the CLI loads code from them). */
    emptyDirs: ['extensions', 'commands', 'policies', 'agents'],
  },
} as const;

/**
 * The data files the CLI writes under a lock (proper-lockfile: the folder `<name>.lock`) through a temp file
 * (`<name>.<id>.tmp`) renamed over it. Such a lock or temp file of a session that is starting now is kept; one older than
 * {@link GEMINI_STALE_WRITE_MS} is a leftover and goes. Data only: the CLI loads no code from these names.
 */
const GEMINI_LOCKED_DATA = [
  'projects.json',
  'oauth_creds.json',
  'gemini-credentials.json',
  'google_accounts.json',
  'installation_id',
];
export const GEMINI_STALE_WRITE_MS = 10 * 60_000;

/** The kind a kept lock or temp name must have, or undefined when the name is none of them. */
function lockedDataKind(name: string): 'dir' | 'file' | undefined {
  for (const base of GEMINI_LOCKED_DATA) {
    if (name === `${base}.lock`) return 'dir';
    if (name.startsWith(`${base}.`) && /^[A-Za-z0-9_-]+\.tmp$/.test(name.slice(base.length + 1)))
      return 'file';
  }
  return undefined;
}

const rmAll = (p: string): void => rmSync(p, { recursive: true, force: true });

/** Empties a folder in place (GWP-654's reset with nothing kept: the folder itself stays, links inside are removed). */
function emptyDirInPlace(p: string, st: Stats | undefined): void {
  if (st && !st.isDirectory()) rmAll(p);
  else if (st) resetBoxDir(p, KEEP_NOTHING);
}

/** Truncates a stand-in file in place (it may be a mount point of a live session: never removed or renamed). */
function emptyFileInPlace(p: string, st: Stats | undefined): void {
  if (st && !st.isFile()) rmAll(p);
  else if (st && st.size > 0) truncateSync(p, 0);
}

const lstatOrUndefined = (p: string): Stats | undefined => {
  try {
    return lstatSync(p);
  } catch {
    return undefined;
  }
};

/**
 * GWP-710: resets a normal session's Gemini home before a start, by {@link GEMINI_HOME_KEEP}. Synchronous: two starts in this
 * process never interleave with it. Never follows a link, and never removes or renames a path that is a mount point in a live
 * session's box (the read-only overlays, the settings file, `.gemini` and `aom-sessions`): those are emptied in place.
 */
export function resetGeminiHome(ghome: string, now: number = Date.now()): void {
  const root = GEMINI_HOME_KEEP.root;
  for (const name of readdirSync(ghome)) {
    const p = join(ghome, name);
    const st = lstatOrUndefined(p);
    if (!st) continue;
    if ((root.dirs as readonly string[]).includes(name)) {
      if (!st.isDirectory()) rmAll(p);
    } else if ((root.files as readonly string[]).includes(name)) emptyFileInPlace(p, st);
    else if ((root.emptyDirs as readonly string[]).includes(name)) emptyDirInPlace(p, st);
    else rmAll(p);
  }
  const dir = dotGemini(ghome);
  if (!lstatOrUndefined(dir)?.isDirectory()) return;
  const g = GEMINI_HOME_KEEP.gemini;
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = lstatOrUndefined(p);
    if (!st) continue;
    if (name === '.env') emptyFileInPlace(p, st);
    else if ((g.files as readonly string[]).includes(name) || g.filePatterns.some((r) => r.test(name))) {
      // settings.json on Linux is a mount point and a regular file: writeIfChanged rewrites it
      if (!st.isFile()) rmAll(p);
    } else if ((g.emptyDirs as readonly string[]).includes(name)) emptyDirInPlace(p, st);
    else if ((g.dirs as readonly string[]).includes(name)) {
      if (!st.isDirectory()) rmAll(p);
      else if (name === 'tmp') rmAll(join(p, 'bin'));
    } else {
      const kind = lockedDataKind(name);
      const fresh = now - st.mtimeMs < GEMINI_STALE_WRITE_MS;
      const keep = fresh && ((kind === 'dir' && st.isDirectory()) || (kind === 'file' && st.isFile()));
      if (!keep) rmAll(p);
    }
  }
}

/**
 * GWP-710: the paths every normal session's box shows read-only (folders and files), each a mount point the reset keeps.
 * Not `skills/`: the skill lease removes that folder when no live session holds a skill (a mount on it would be detached), and
 * a skill is instruction text the CLI does not run; the next start's lease removes what no live session holds.
 */
export function geminiHomeOverlays(ghome: string): { dirs: string[]; files: string[] } {
  const dir = dotGemini(ghome);
  return {
    dirs: [...GEMINI_HOME_KEEP.gemini.emptyDirs.map((n) => join(dir, n)), join(ghome, '.agents')],
    files: [join(dir, '.env'), join(ghome, '.env')],
  };
}

/** GWP-710: creates the missing overlay mount points (empty folders and files). */
export function ensureGeminiHomeOverlays(ghome: string): void {
  const o = geminiHomeOverlays(ghome);
  for (const d of o.dirs) if (!lstatOrUndefined(d)) mkdirSync(d, { recursive: true, mode: 0o700 });
  for (const f of o.files) if (!lstatOrUndefined(f)) writeFileSync(f, '', { mode: 0o600 });
}

/**
 * GWP-710: fail closed before a launch: the sandbox skips a missing path silently, which would leave the CLI's code folders
 * writable. Each overlay must exist with its kind (never a link).
 */
export function assertGeminiHomeOverlays(ghome: string): string[] {
  const o = geminiHomeOverlays(ghome);
  const check = (p: string, dir: boolean): void => {
    const st = lstatOrUndefined(p);
    if (!st || (dir ? !st.isDirectory() : !st.isFile())) throw new Error(`gemini_home_overlay_missing: ${p}`);
  };
  for (const d of o.dirs) check(d, true);
  for (const f of o.files) check(f, false);
  return [...o.dirs, ...o.files];
}

/** GWP-710: what the CLI loads from `<cwd>/.gemini` and the runner hides from a normal session (docs/RUNNER.md). */
export const GEMINI_WORKSPACE_MASKED = {
  files: ['settings.json', '.env'],
  dirs: ['commands', 'policies', 'agents', 'extensions'],
} as const;

/**
 * GWP-710: per-entry masks for the repository's `.gemini` (never the whole folder: it is in a git worktree, and tracked files
 * such as `styleguide.md` must stay). Only entries that exist are masked, and nothing is created in the worktree. A file gets
 * a read-only stand-in from `<ownDir>/mask` (`{}` for the settings, an empty `.env`); a folder an empty tmpfs. A link, or an
 * entry of the wrong kind, refuses the start: a mount would land on the link's target.
 */
export function geminiWorkspaceMasks(
  cwd: string,
  ownDir: string,
): { fileBinds: Array<{ src: string; dest: string }>; maskDirs: string[]; present: string[] } {
  const out = {
    fileBinds: [] as Array<{ src: string; dest: string }>,
    maskDirs: [] as string[],
    present: [] as string[],
  };
  const ws = join(cwd, '.gemini');
  const top = lstatOrUndefined(ws);
  if (!top) return out;
  if (top.isSymbolicLink())
    throw new Error(
      `gemini_workspace_config_link: ${ws} is a link; the Gemini CLI would load configuration through it`,
    );
  // a file named .gemini: the CLI loads nothing from it
  if (!top.isDirectory()) return out;
  const entry = (name: string, dir: boolean): Stats | undefined => {
    const p = join(ws, name);
    const st = lstatOrUndefined(p);
    if (!st) return undefined;
    if (st.isSymbolicLink())
      throw new Error(
        `gemini_workspace_config_link: ${p} is a link; the Gemini CLI would load configuration through it`,
      );
    if (dir ? !st.isDirectory() : !st.isFile())
      throw new Error(`gemini_workspace_config_kind: ${p} is not a ${dir ? 'folder' : 'file'}`);
    out.present.push(p);
    return st;
  };
  for (const name of GEMINI_WORKSPACE_MASKED.files) {
    if (!entry(name, false)) continue;
    const mask = join(ownDir, 'mask');
    mkdirSync(mask, { recursive: true, mode: 0o700 });
    const src = join(mask, name === '.env' ? 'env' : name);
    // `{}`, not an empty file: an empty settings file is a parse error
    writeFileAtomic(src, name === 'settings.json' ? '{}\n' : '');
    out.fileBinds.push({ src, dest: join(ws, name) });
  }
  for (const name of GEMINI_WORKSPACE_MASKED.dirs) if (entry(name, true)) out.maskDirs.push(join(ws, name));
  return out;
}

/**
 * GWP-710: the pins of a normal session's settings: GWP-654's box pins, with an allow-list that allows nothing (never `[]`).
 * No hooks, no tool discovery or call command, no MCP server, no local `.env`.
 */
export function geminiSessionPins(): Record<string, unknown> {
  return mergeSettings(geminiBoxSystemSettings(), {
    hooksConfig: { enabled: false },
    hooks: {},
    tools: { discoveryCommand: '', callCommand: '' },
    mcpServers: {},
    mcp: { allowed: [GEMINI_NO_MCP_SERVER], serverCommand: '' },
    advanced: { ignoreLocalEnv: true },
  });
}

/** GWP-710: a normal session's settings: the agent's settings with {@link geminiSessionPins} on top. */
export function geminiNormalSettings(i: GeminiSettingsInput): Record<string, unknown> {
  return mergeSettings(geminiSettings(i), geminiSessionPins());
}

/** The agent's `settings.json` (user scope). Written at every session start, so nothing an earlier session wrote stays. */
export function geminiSettings(i: GeminiSettingsInput): Record<string, unknown> {
  return {
    security: { auth: { selectedType: i.auth } },
    general: {
      enableAutoUpdate: false,
      enableAutoUpdateNotification: false,
      checkpointing: { enabled: false },
    },
    privacy: { usageStatisticsEnabled: false },
    telemetry: { enabled: false },
    // GEMINI.md is the CLI's own name; the repository's AGENTS.md is read as well (as Claude Code and Codex read theirs)
    context: { fileName: ['GEMINI.md', 'AGENTS.md'] },
    // a cloned repository's hooks would run commands outside the shell shim
    hooksConfig: { enabled: false },
    // no MCP server of the repository (never [], which the CLI reads as "every server")
    mcp: { allowed: [GEMINI_NO_MCP_SERVER] },
    tools: { sandbox: false, ...(i.noInteractiveShell ? { shell: { enableInteractiveShell: false } } : {}) },
    skills: { enabled: true },
    ui: { hideBanner: true, hideTips: true },
  };
}

/**
 * GWP-77: splits the settings into the agent-wide part (the host's user file, the same for every session, so a second session
 * never changes it) and the session's own part: the auth type and the instruction file names, the session's own
 * `GEMINI.aom-<key>.md` first. GWP-698: the CLI reads the session's part only through its user file (`geminiSessionUserSettings`).
 */
export function geminiSessionSettings(
  full: Record<string, unknown>,
  instructionsName: string,
): { shared: Record<string, unknown>; session: Record<string, unknown> } {
  const { security, context, ...shared } = full as {
    security?: Record<string, unknown>;
    context?: { fileName?: string[] };
  } & Record<string, unknown>;
  return {
    shared,
    session: {
      ...(security ? { security } : {}),
      context: { ...context, fileName: [instructionsName, ...(context?.fileName ?? [])] },
    },
  };
}

/**
 * GWP-698: the session's whole user settings (the layer the CLI reads without root; it skips system settings and defaults files
 * whose folder is not owned by root): the shared settings, the session's auth type, and its own instructions file first in
 * `context.fileName`. Equal to the merge of `geminiSessionSettings`' two parts.
 */
export function geminiSessionUserSettings(
  full: Record<string, unknown>,
  instructionsName: string,
): Record<string, unknown> {
  const ctx = (full.context ?? {}) as { fileName?: string[] };
  return { ...full, context: { ...ctx, fileName: [instructionsName, ...(ctx.fileName ?? [])] } };
}

/**
 * Atomic, and not written when equal: running sessions watching the file see no change (and a bind over it in a running box
 * stays attached). A link at the name is replaced, never followed.
 */
function writeIfChanged(file: string, text: string): void {
  try {
    if (lstatSync(file).isFile() && readFileSync(file, 'utf8') === text) return;
  } catch {
    // missing: write it
  }
  writeFileAtomic(file, text);
}

/** The folder the CLI reads its system policies from (they outrank `--admin-policy`). */
export function geminiSystemPoliciesDir(platform: NodeJS.Platform): string {
  return platform === 'darwin'
    ? '/Library/Application Support/GeminiCli/policies'
    : '/etc/gemini-cli/policies';
}

/**
 * GWP-698: the CLI ignores `--admin-policy` (the runner's role policy) when its system policies folder holds policy files. The
 * runner then refuses to start it. null: no system policies.
 */
export function geminiSystemPoliciesProblem(
  platform: NodeJS.Platform,
  list: (dir: string) => string[] = (d) => readdirSync(d),
): string | null {
  const dir = geminiSystemPoliciesDir(platform);
  let n: number;
  try {
    n = list(dir).filter((f) => f.endsWith('.toml')).length;
  } catch {
    return null; // no folder: no system policies
  }
  return n
    ? `the Gemini CLI would ignore the Guildwise app's role policy: ${dir} holds system policies (${n} files); remove them or use another runtime`
    : null;
}

/** The variables that would hand the CLI a settings layer or an auth type the runner did not choose for this session. */
const GEMINI_SETTINGS_ENV = [
  'GEMINI_CLI_SYSTEM_DEFAULTS_PATH',
  'GEMINI_CLI_SYSTEM_SETTINGS_PATH',
  'GEMINI_CLI_AUTH_OVERRIDE',
] as const;

export interface GeminiPolicyInput {
  perms: Pick<AgentPermissions, 'allowedTools' | 'deniedShellPatterns'>;
  roleKey: string;
  /** A chat: it reads and talks, its shell is `aom` only. */
  chat: boolean;
}

const q = (s: string): string => JSON.stringify(s);

/** The tools that take a path or a command, for the rule that keeps the login files out of reach of file tool calls. */
/** GWP-576: the Gemini CLI's shell tool, as the model ledger records it. */
export const GEMINI_SHELL_TOOLS: readonly string[] = ['run_shell_command'];

const GEMINI_PATH_TOOLS = [
  'read_file',
  'read_many_files',
  'list_directory',
  'glob',
  'grep_search',
  'search_file_content',
  'write_file',
  'replace',
  'run_shell_command',
];
/** Matched against a tool call's arguments: the names of the login files, whatever the path in front of them. */
export const GEMINI_LOGIN_ARGS_PATTERN =
  '(oauth_creds|gemini-credentials|google_accounts|\\.gemini[/\\\\]+(?:credentials|oauth|auth))';

/**
 * The policy file passed with `--admin-policy` (TOML; docs/reference/policy-engine.md of the CLI). Admin rules beat user and
 * workspace rules, so a repository's `.gemini/settings.json` cannot loosen them. Higher `priority` wins within the tier.
 * - the role's denied shell prefixes (`git push`, ...): deny;
 * - a role without `shell`, and every chat: the shell runs `aom ...` only (the way Claude Code allows `Bash(aom:*)`);
 * - a role or chat without `edit`: no write tools (the read-only mount of the working folder is the structure behind it);
 * - a role without `web`: no search or fetch;
 * - always: no MCP tools, no memory writes (`save_memory` would write the global GEMINI.md), no questions to a person (`ask_user`
 *   would wait for nobody).
 */
export function geminiPolicy(i: GeminiPolicyInput): string {
  const tools = i.perms.allowedTools;
  const out: string[] = [];
  const rule = (lines: string[]): void => {
    out.push(`[[rule]]\n${lines.join('\n')}\n`);
  };
  const prefixes = deniedShellPrefixes(i.perms, i.roleKey);
  if (prefixes.length)
    rule([
      'toolName = "run_shell_command"',
      `commandPrefix = [${prefixes.map(q).join(', ')}]`,
      'decision = "deny"',
      'priority = 900',
      `denyMessage = ${q('not allowed for this agent')}`,
    ]);
  const aomOnly = !tools.includes('shell') || i.chat;
  if (aomOnly) {
    rule(['toolName = "run_shell_command"', 'commandPrefix = "aom"', 'decision = "allow"', 'priority = 500']);
    rule([
      'toolName = "run_shell_command"',
      'decision = "deny"',
      'priority = 400',
      `denyMessage = ${q('this agent may run only the aom command in the shell')}`,
    ]);
  }
  const deny = (names: string[], message: string): void =>
    rule([
      `toolName = [${names.map(q).join(', ')}]`,
      'decision = "deny"',
      'priority = 800',
      `denyMessage = ${q(message)}`,
    ]);
  if (!tools.includes('edit') || i.chat) deny(['write_file', 'replace'], 'this agent cannot edit files');
  if (!tools.includes('web')) deny(['google_web_search', 'web_fetch'], 'this agent has no web access');
  deny(['save_memory', 'ask_user', 'enter_plan_mode', 'exit_plan_mode'], 'not available to an agent');
  // The Google login lives in the agent's private Gemini home, which the file tools can reach: no tool call may name it, whatever the
  // role. (The shell cannot see it either: the sandbox hides it from the shell.) Above every other rule.
  rule([
    `toolName = [${GEMINI_PATH_TOOLS.map(q).join(', ')}]`,
    `argsPattern = ${q(GEMINI_LOGIN_ARGS_PATTERN)}`,
    'decision = "deny"',
    'priority = 990',
    `denyMessage = ${q('the sign-in files are not available to an agent')}`,
  ]);
  rule(['toolName = "mcp_*"', 'decision = "deny"', 'priority = 800']);
  return out.join('\n');
}

/**
 * GWP-509: the Gemini CLI's policy inside the DevOps box. The box is the boundary (its mounts, the fd grants, the egress, the
 * guard shell in the outer box), so the CLI's own layer is opened as opencode's is: the shell (the role's denied prefixes stay)
 * and the write tools. Never the web, a search, a question, memory or an MCP tool. No ask rule: an ask is a refusal headless.
 */
export function geminiBoxPolicy(
  perms: Pick<AgentPermissions, 'allowedTools' | 'deniedShellPatterns'>,
  roleKey: string,
): string {
  const out: string[] = [];
  const rule = (lines: string[]): void => {
    out.push(`[[rule]]\n${lines.join('\n')}\n`);
  };
  const prefixes = deniedShellPrefixes(perms, roleKey);
  if (prefixes.length)
    rule([
      'toolName = "run_shell_command"',
      `commandPrefix = [${prefixes.map(q).join(', ')}]`,
      'decision = "deny"',
      'priority = 900',
      `denyMessage = ${q('not allowed for this agent')}`,
    ]);
  rule(['toolName = ["run_shell_command", "write_file", "replace"]', 'decision = "allow"', 'priority = 100']);
  rule([
    `toolName = [${['google_web_search', 'web_fetch'].map(q).join(', ')}]`,
    'decision = "deny"',
    'priority = 800',
    `denyMessage = ${q('the DevOps safety box has no web tool')}`,
  ]);
  rule([
    `toolName = [${['save_memory', 'ask_user', 'enter_plan_mode', 'exit_plan_mode'].map(q).join(', ')}]`,
    'decision = "deny"',
    'priority = 800',
    `denyMessage = ${q('not available to an agent')}`,
  ]);
  rule(['toolName = "mcp_*"', 'decision = "deny"', 'priority = 800']);
  return out.join('\n');
}

// ------------------------------------------------------------------------------------------------ command

export interface GeminiCommandInput {
  prompt: string;
  model: string;
  resumeSessionId?: string;
  /** The folders added to the CLI's workspace (the vault, reference repositories). */
  includeDirs: string[];
  policyFile: string;
  /** The variables of the session (`AOM_*`, caches, PATH, HOME ...). Never a secret of the runner. */
  sessionEnv: Record<string, string>;
  ghome: string;
  /** `key`: the CLI is pointed at the runner's proxy route and given a dummy key. */
  auth: 'login' | 'key';
  bridgePort: number;
  /** GWP-570 (macOS): the per-session route bearer the CLI sends instead of the fixed stand-in. */
  keyStandIn?: string;
  /**
   * GWP-576 (the DevOps box): the audited model route (its prefix behind the bridge port) and the per-session bearer the CLI
   * sends as its key, in place of the `/gemini` stand-in.
   */
  route?: { prefix: string; bearer: string };
  /** GWP-654 (the DevOps box): the runner's read-only system settings file (`GEMINI_CLI_SYSTEM_SETTINGS_PATH`). */
  systemSettings?: string;
  /**
   * GWP-710/GWP-720: the MCP servers the runner grants this session, on argv (it outranks every settings layer). Absent or
   * empty means none: the placeholder {@link GEMINI_NO_MCP_SERVER} goes on argv, never an empty list.
   */
  allowedMcp?: string[];
}

/** A Gemini session id is a UUID. */
const GEMINI_SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The exact argv/env of a `gemini` session (docs/RUNNER.md). The prompt is on stdin: never in argv or `ps`. Pure; unit tested. */
export function buildGeminiCommand(
  i: GeminiCommandInput,
  cfg: Pick<GeminiConfig, 'bin'>,
  parent: NodeJS.ProcessEnv = process.env,
): { bin: string; args: string[]; env: Record<string, string>; stdin: string } {
  const mcpNames = (i.allowedMcp ?? []).map((n) => n.trim()).filter((n) => n && !n.includes(','));
  const args = [
    // the prompt arrives on stdin; the (empty) -p value only switches on headless mode
    '-p',
    '',
    '--output-format',
    'stream-json',
    '--approval-mode',
    'yolo',
    // headless mode refuses a folder that is not trusted; the sandbox, not the trust check, is the boundary
    '--skip-trust',
    // GWP-710/GWP-720, every session (normal or DevOps box): no extension loads, whatever a settings file or a planted
    // extension says (admin.extensions.enabled in a file is ignored by the CLI); never an empty allow-list (the CLI reads an
    // empty one as "every server")
    '-e',
    'none',
    '--allowed-mcp-server-names',
    (mcpNames.length ? mcpNames : [GEMINI_NO_MCP_SERVER]).join(','),
    `--model=${i.model}`,
    '--admin-policy',
    i.policyFile,
  ];
  if (i.includeDirs.length) args.push('--include-directories', i.includeDirs.join(','));
  if (i.resumeSessionId && GEMINI_SESSION_ID.test(i.resumeSessionId))
    args.push('--resume', i.resumeSessionId);
  const provider: Record<string, string> = {};
  if (i.auth === 'key') {
    // the real key stays in the runner: the proxy adds it to the request
    provider.GEMINI_API_KEY = i.route?.bearer ?? i.keyStandIn ?? 'aom-key-is-added-by-the-runner';
    provider.GOOGLE_GEMINI_BASE_URL = `http://127.0.0.1:${i.bridgePort}${i.route?.prefix ?? '/gemini'}`;
  }
  const env = agentEnv(i.sessionEnv, provider, parent);
  // GWP-698: no settings layer or auth type from the parent or the session: the CLI reads the session's own user settings
  for (const k of GEMINI_SETTINGS_ENV) delete env[k];
  Object.assign(env, {
    GEMINI_CLI_HOME: i.ghome,
    // never the OS keychain: the login is a file in the agent's private home
    GEMINI_FORCE_FILE_STORAGE: 'true',
    NO_COLOR: '1',
    GEMINI_CLI_TRUST_WORKSPACE: 'true',
    ...(i.systemSettings ? { GEMINI_CLI_SYSTEM_SETTINGS_PATH: i.systemSettings } : {}),
  });
  return { bin: cfg.bin, args, env, stdin: i.prompt };
}

// ------------------------------------------------------------------------------------------------ login files

const KEYCHAIN_SERVICE = 'gemini-cli-oauth';
const KEYCHAIN_ACCOUNT = 'main-account';

/** The key `gemini-credentials.json` is sealed under (the CLI derives it from the host and user name). */
export function credentialsKey(): Buffer {
  return scryptSync('gemini-cli-oauth', `${hostname()}-${userInfo().username}-gemini-cli`, 32);
}

/** The token record inside `gemini-credentials.json`, or undefined (not readable here). */
export function readEncryptedGeminiLogin(
  file: string,
  key: Buffer = credentialsKey(),
):
  | {
      accessToken?: string;
      refreshToken?: string;
      expiresAt?: number;
      scope?: string;
      tokenType?: string;
      updatedAt?: number;
    }
  | undefined {
  try {
    const [iv, tag, enc] = readFileSync(file, 'utf8').trim().split(':');
    if (!iv || !tag || !enc) return undefined;
    const d = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'hex'), { authTagLength: 16 });
    d.setAuthTag(Buffer.from(tag, 'hex'));
    const json = JSON.parse(d.update(enc, 'hex', 'utf8') + d.final('utf8')) as Record<
      string,
      Record<string, string>
    >;
    const rec = JSON.parse(json[KEYCHAIN_SERVICE]?.[KEYCHAIN_ACCOUNT] ?? 'null') as {
      token?: Record<string, unknown>;
      updatedAt?: number;
    } | null;
    if (!rec?.token) return undefined;
    const t = rec.token;
    return {
      ...(typeof t.accessToken === 'string' ? { accessToken: t.accessToken } : {}),
      ...(typeof t.refreshToken === 'string' ? { refreshToken: t.refreshToken } : {}),
      ...(typeof t.expiresAt === 'number' ? { expiresAt: t.expiresAt } : {}),
      ...(typeof t.scope === 'string' ? { scope: t.scope } : {}),
      ...(typeof t.tokenType === 'string' ? { tokenType: t.tokenType } : {}),
      ...(typeof rec.updatedAt === 'number' ? { updatedAt: rec.updatedAt } : {}),
    };
  } catch {
    return undefined;
  }
}

/** How fresh a login file is: the token's expiry (a refresh moves it forward), else the file's mtime. 0: unreadable. */
export function geminiLoginFreshness(file: string): number {
  try {
    if (!existsSync(file)) return 0;
    if (file.endsWith('oauth_creds.json')) {
      const j = JSON.parse(readFileSync(file, 'utf8')) as { expiry_date?: unknown };
      if (typeof j.expiry_date === 'number') return j.expiry_date;
    } else {
      const t = readEncryptedGeminiLogin(file);
      if (t?.expiresAt) return t.expiresAt;
      if (t?.updatedAt) return t.updatedAt;
    }
    return statSync(file).mtimeMs;
  } catch {
    return 0;
  }
}

// ---- reading, checking and writing back a login (finding 5: a login the agent's session wrote is never trusted as it is)

/** A login in either form, reduced to what the runner checks and writes back. */
export interface ParsedGeminiLogin {
  form: 'plain' | 'encrypted';
  accessToken?: string;
  refreshToken?: string;
  expiresAt?: number;
  scope?: string;
  tokenType?: string;
  idToken?: string;
  /** Keys the file has beyond the ones a Google login carries (a plain file only): a login with any is not handed back. */
  unknownKeys: string[];
}

const PLAIN_LOGIN_KEYS = new Set([
  'access_token',
  'refresh_token',
  'scope',
  'token_type',
  'expiry_date',
  'id_token',
]);

export function parseGeminiLogin(file: string): ParsedGeminiLogin | undefined {
  try {
    if (file.endsWith('oauth_creds.json')) {
      const j = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
      if (!j || typeof j !== 'object' || Array.isArray(j)) return undefined;
      const str = (k: string): string | undefined =>
        typeof j[k] === 'string' ? (j[k] as string) : undefined;
      return {
        form: 'plain',
        ...(str('access_token') ? { accessToken: str('access_token') as string } : {}),
        ...(str('refresh_token') ? { refreshToken: str('refresh_token') as string } : {}),
        ...(typeof j.expiry_date === 'number' ? { expiresAt: j.expiry_date } : {}),
        ...(str('scope') ? { scope: str('scope') as string } : {}),
        ...(str('token_type') ? { tokenType: str('token_type') as string } : {}),
        ...(str('id_token') ? { idToken: str('id_token') as string } : {}),
        unknownKeys: Object.keys(j).filter((k) => !PLAIN_LOGIN_KEYS.has(k)),
      };
    }
    const t = readEncryptedGeminiLogin(file);
    if (!t) return undefined;
    return {
      form: 'encrypted',
      ...(t.accessToken ? { accessToken: t.accessToken } : {}),
      ...(t.refreshToken ? { refreshToken: t.refreshToken } : {}),
      ...(t.expiresAt !== undefined ? { expiresAt: t.expiresAt } : {}),
      ...(t.scope ? { scope: t.scope } : {}),
      ...(t.tokenType ? { tokenType: t.tokenType } : {}),
      unknownKeys: [],
    };
  } catch {
    return undefined;
  }
}

/** The longest an access token is believed to live: Google issues one hour; anything beyond this is not a refresh. */
const MAX_TOKEN_LIFETIME_MS = 2 * 3_600_000;

const TOKEN_TEXT = /^[\x21-\x7e]{16,4096}$/;
const REFRESH_TEXT = /^[\x21-\x7e]{1,4096}$/;

const jwtSubject = (jwt: string | undefined): string | undefined => {
  try {
    const part = jwt?.split('.')[1];
    if (!part) return undefined;
    const sub = (JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as { sub?: unknown }).sub;
    return typeof sub === 'string' ? sub : undefined;
  } catch {
    return undefined;
  }
};

/**
 * Whether a login found in an agent's private home after a session may go back to the owner's file. The agent's tools could write
 * that file, so it is checked as input: it parses, it is the same Google account (the refresh token of a Google login does not
 * change when it is used, and the id token names the same subject), its scopes are not wider, its access token is one token and its
 * expiry is a plausible refresh (later than the owner's, no more than a token's lifetime ahead). Undefined: all fine.
 */
export function geminiLoginProblem(
  mine: ParsedGeminiLogin | undefined,
  src: ParsedGeminiLogin | undefined,
  nowMs: number,
): string | undefined {
  if (!mine) return 'it cannot be read';
  if (mine.unknownKeys.length) return `it has unexpected fields (${mine.unknownKeys.slice(0, 3).join(', ')})`;
  if (!mine.accessToken || !TOKEN_TEXT.test(mine.accessToken)) return 'its access token is not a token';
  if (mine.refreshToken && !REFRESH_TEXT.test(mine.refreshToken)) return 'its refresh token is not a token';
  if (typeof mine.expiresAt !== 'number' || !Number.isFinite(mine.expiresAt)) return 'it has no expiry';
  if (mine.expiresAt > nowMs + MAX_TOKEN_LIFETIME_MS) return 'its expiry is further ahead than a token lives';
  if (!src) return undefined;
  if ((src.refreshToken ?? null) !== (mine.refreshToken ?? null))
    return 'it is not the owner’s account (another refresh token)';
  const a = jwtSubject(src.idToken);
  const b = jwtSubject(mine.idToken);
  if (a && b && a !== b) return 'it is not the owner’s account (another subject)';
  if (src.scope && mine.scope) {
    const had = new Set(src.scope.split(/\s+/).filter(Boolean));
    for (const sc of mine.scope.split(/\s+/).filter(Boolean))
      if (!had.has(sc)) return 'its scopes are wider than the owner’s';
  }
  return undefined;
}

/** Registers the tokens of a login with the redaction registry, so no log line, tool result or error shows one. */
export function registerGeminiLoginSecrets(file: string): void {
  const l = parseGeminiLogin(file);
  for (const t of [l?.accessToken, l?.refreshToken, l?.idToken]) if (t && t.length >= 12) registerSecret(t);
}

/**
 * The owner's login file in its own form, with the token fields of `mine` (already checked) put in. A plain file is written fresh
 * from the checked fields; an encrypted one is decrypted, updated and sealed again under the same key and layout, so a login is
 * never downgraded from the encrypted store to a plain file. Undefined when the owner's file cannot be read or is encrypted and
 * `mine` is not (nothing is written then).
 */
export function loginTextFor(
  srcFile: string,
  mine: ParsedGeminiLogin,
  now: number,
  key: Buffer = credentialsKey(),
): string | undefined {
  if (srcFile.endsWith('oauth_creds.json')) {
    return `${JSON.stringify({
      access_token: mine.accessToken,
      ...(mine.refreshToken ? { refresh_token: mine.refreshToken } : {}),
      ...(mine.scope ? { scope: mine.scope } : {}),
      token_type: mine.tokenType ?? 'Bearer',
      ...(mine.expiresAt !== undefined ? { expiry_date: mine.expiresAt } : {}),
      ...(mine.idToken ? { id_token: mine.idToken } : {}),
    })}\n`;
  }
  try {
    const [iv, tag, enc] = readFileSync(srcFile, 'utf8').trim().split(':');
    if (!iv || !tag || !enc) return undefined;
    const d = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'hex'), { authTagLength: 16 });
    d.setAuthTag(Buffer.from(tag, 'hex'));
    const all = JSON.parse(d.update(enc, 'hex', 'utf8') + d.final('utf8')) as Record<
      string,
      Record<string, string>
    >;
    const rec = JSON.parse(all[KEYCHAIN_SERVICE]?.[KEYCHAIN_ACCOUNT] ?? 'null') as {
      token?: Record<string, unknown>;
      updatedAt?: number;
    } | null;
    if (!rec?.token) return undefined;
    rec.token = {
      ...rec.token,
      accessToken: mine.accessToken,
      ...(mine.expiresAt !== undefined ? { expiresAt: mine.expiresAt } : {}),
      ...(mine.tokenType ? { tokenType: mine.tokenType } : {}),
      ...(mine.scope ? { scope: mine.scope } : {}),
    };
    rec.updatedAt = now;
    (all[KEYCHAIN_SERVICE] as Record<string, string>)[KEYCHAIN_ACCOUNT] = JSON.stringify(rec);
    return encryptGeminiStore(all, key);
  } catch {
    return undefined;
  }
}

/** `gemini-credentials.json` content: `iv:tag:ciphertext` (hex), AES-256-GCM of the store's JSON under the host-derived key. */
export function encryptGeminiStore(store: unknown, key: Buffer = credentialsKey()): string {
  const nonce = randomBytes(16);
  const c = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: 16 });
  const out = c.update(JSON.stringify(store), 'utf8', 'hex') + c.final('hex');
  return `${nonce.toString('hex')}:${c.getAuthTag().toString('hex')}:${out}`;
}

function writePrivate(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600 });
  try {
    chmodSync(tmp, 0o600);
  } catch {
    // not supported everywhere
  }
  renameSync(tmp, file);
}

/** GWP-698 (macOS): how long a CLI that never reports its start keeps the next session of its agent waiting. */
export const GEMINI_START_LOCK_MS = 120_000;
const startChains = new Map<string, Promise<void>>();

/**
 * GWP-698 (macOS): serialises the starts of one agent's sessions (per Gemini home), so each CLI reads its own session's user
 * settings from the shared file. Resolves to the release (idempotent; also run after `GEMINI_START_LOCK_MS`).
 */
export async function geminiStartLock(
  ghome: string,
  limitMs: number = GEMINI_START_LOCK_MS,
): Promise<() => void> {
  const before = startChains.get(ghome) ?? Promise.resolve();
  let release!: () => void;
  const held = new Promise<void>((r) => {
    release = r;
  });
  const chain = before.then(() => held);
  startChains.set(ghome, chain);
  await before;
  let done = false;
  const timer = setTimeout(() => free(), limitMs);
  timer.unref?.();
  function free(): void {
    if (done) return;
    done = true;
    clearTimeout(timer);
    release();
    if (startChains.get(ghome) === chain) startChains.delete(ghome);
  }
  return free;
}

const LOGIN_FILES = ['gemini-credentials.json', 'oauth_creds.json'] as const;

const expandHome = (p: string, home: string): string => (p.startsWith('~') ? join(home, p.slice(1)) : p);

// ------------------------------------------------------------------------------------------------ the adapter

/** GWP-570: why a Gemini login does not run on macOS. */
export const MAC_GEMINI_LOGIN_REASON =
  "On macOS the Gemini CLI runs only with a Google Gemini key: its Google sign-in cannot be kept from the agent's commands in the macOS private space. Add a Google Gemini key under Settings > AI accounts > Model keys.";

export interface GeminiHost {
  platform?: NodeJS.Platform;
  /** The owner's real home (where `~/.gemini` is). */
  home?: string;
  parent?: NodeJS.ProcessEnv;
  now?: () => Date;
  /** Told when a login is not handed back to the owner (so the owner can find out why). */
  warn?: (message: string) => void;
  /** Test hook: the result of the sandbox self-test. */
  sandboxProbe?: () => { ok: boolean; reason: string };
  /** Test hook: more hosts the CLI may reach, and the key's upstream (a fake Gemini API on localhost). */
  upstream?: { url: string; allowPrivate?: boolean };
  /** Test hook: extra argv before the policy flag. */
  extraArgs?: string[];
  /** Test hook: start the command without the sandbox (unit tests with a fake binary run where there is no bubblewrap). */
  launch?: (l: HarnessLaunch) => Promise<LaunchedHarness>;
  /** Test hook (macOS): start the command without sandbox-exec (default: `launchMacScopedBox`). */
  macLaunch?: typeof launchMacScopedBox;
  /** The named Google-login accounts of this workstation (S-A); absent: only the main login exists. */
  accounts?: LoginAccountRegistry;
  /** Test hook: the DevOps safety box's probe (null: the box can start here). */
  boxProbe?: () => string | null;
  /** Test hook: why the DevOps guard shell cannot run here (null: it can). */
  guardShellProbe?: () => string | null;
  /** Test hook: the checked binary of a boxed start. */
  boxedBin?: () => { path: string; real: string };
  /** Test hook: the runner's PATH for the box's probe and the binary lookup. */
  pathVar?: string;
  /** Test hook: lists the CLI's system policies folder (default: the real folder). */
  listSystemPolicies?: (dir: string) => string[];
  /** Test hook: the write check of the box (default: `probeAgentBoxWrites`, a real shell in the box). */
  writeProbe?: typeof probeAgentBoxWrites;
  /** Test hook: the queue of the write checks (default: the runner's one queue). */
  writeCheckQueue?: WriteCheckQueue;
}

export class GeminiAdapter implements RuntimeAdapter {
  readonly id = GEMINI_RUNTIME;
  /** The login failed in a session: unavailable until the login file changes or a session works. One per account. */
  private readonly authBad = new Map<string, { freshness: number }>();
  /** By agent home: the login folder of the named account it was prepared from (for its harvest). */
  private readonly loginFolders = new Map<string, string>();

  constructor(
    private readonly cfg: GeminiConfig,
    private readonly paths?: RunnerPaths,
    private readonly store?: ProviderStore,
    private readonly host: GeminiHost = {},
  ) {
    this.writeCheck =
      this.platform() === 'linux'
        ? runtimeWriteCheck({
            runtime: this.id,
            label: 'Gemini CLI',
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
    cmd?: HarnessLaunch['cmd'],
  ): Promise<LaunchedHarness> {
    const sandbox = this.probeBoxSpec(dirs, readOnlyCwd);
    return (this.host.launch ?? launchInHarnessSandbox)({
      cliHosts: [],
      noShellHosts: true,
      hiddenFromShell: [],
      sandbox,
      cmd: cmd ?? { bin: '/bin/sh', args: ['-c', 'exit 0'], env: {} },
    });
  }

  /** The box spec of the write check: the session builder with the probe's folders (every bound folder made first). */
  probeBoxSpec(dirs: ProbeDirs, readOnlyCwd: boolean): HarnessLaunch['sandbox'] {
    const ghome = join(dirs.configDir, 'gemini');
    for (const d of [ghome, dotGemini(ghome), join(ghome, AOM_SESSIONS_DIR)])
      mkdirSync(d, { recursive: true });
    return this.launchSpec(
      {
        cwd: dirs.cwd,
        sandbox: { ...dirs } as SandboxInfo,
        env: {},
        toolchainReadDirs: [toolchainsRoot(this.realHome())],
      },
      readOnlyCwd,
      false,
      ghome,
    );
  }

  private realHome(): string {
    return this.host.home ?? homedir();
  }

  private parentEnv(): NodeJS.ProcessEnv {
    return this.host.parent ?? process.env;
  }

  /**
   * The owner's own `.gemini` folder: `loginDir`, else `$GEMINI_CLI_HOME/.gemini`, else `~/.gemini`. Resolved at each call (main
   * from the registry, the configuration as it is now), so prepare, harvest, the checks and sign-out use the same folder and lock.
   */
  loginDir(account?: string): string {
    if (account && account !== 'main') {
      const a = this.host.accounts?.get(account);
      return a ? a.folder : join(this.realHome(), `.gemini-gw-unknown-${account}`, '.gemini');
    }
    return this.host.accounts?.mainFolder() ?? geminiMainFolder(this.cfg, this.realHome(), this.parentEnv());
  }

  /** The login file of an account in use: the encrypted store first, then the older plain file. Main by default. */
  loginFile(account?: string, dir: string = this.loginDir(account)): string | undefined {
    for (const n of LOGIN_FILES) {
      const f = join(dir, n);
      if (existsSync(f)) return f;
    }
    return undefined;
  }

  private loginUsable(account?: string): boolean {
    const f = this.loginFile(account);
    if (!f) return false;
    const k = account ?? 'main';
    const bad = this.authBad.get(k);
    if (bad) {
      if (geminiLoginFreshness(f) === bad.freshness) return false;
      this.authBad.delete(k);
    }
    return true;
  }

  /** Brings the registry's login state of every account in line with the files and the last sessions. */
  private syncAccounts(): void {
    const reg = this.host.accounts;
    if (!reg || this.effectiveAuthMode() === 'api_key') return;
    reg.poll();
    for (const a of reg.list()) {
      if (!a.hasLogin()) a.auth.markNone();
      else if (!this.loginUsable(a.key)) a.auth.markExpired();
      else if (a.auth.state !== 'ok') a.auth.markOk();
    }
  }

  /** May a shift run on this account now? The server picked it from the last report; this closes the race. */
  accountGate(account: string): AccountGate {
    const reg = this.host.accounts;
    if (account === 'main' && !reg)
      return this.loginUsable() ? { state: 'ok' } : { state: 'login', login: 'expired' };
    this.syncAccounts();
    const a = reg?.get(account);
    if (!a) {
      // a key account of the Google key (the workstation runs the CLI on a key): known to the store, not the login registry
      if (account === 'org' || this.store?.holdsAccount('google', account)) return { state: 'ok' };
      return { state: 'missing' };
    }
    // the main account also runs on the Google key when there is one (authMode auto/api_key)
    const keyRuns = a.main && this.effectiveAuthMode() !== 'login' && !!this.store?.holds('google');
    if (this.effectiveAuthMode() !== 'api_key' && a.auth.state !== 'ok' && !keyRuns)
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
    return this.loginUsable(account) ? 'ok' : 'expired';
  }

  /** How this workstation signs the CLI in right now. */
  authSelection(
    orgId?: string,
    account?: string,
  ):
    | { via: 'login' }
    | { via: 'key'; apiKey: string; source: 'org' | 'workstation' }
    | { via: 'none'; reason: string } {
    const mode = this.effectiveAuthMode();
    if (this.cfg.authMode === 'login' && this.macKeyOnly())
      return { via: 'none', reason: MAC_GEMINI_LOGIN_REASON };
    // An account the project chose: a named LOGIN account of this workstation when one has that name, else a named key
    // account (or `org`) of the Google key. A name that is neither selects nothing (the server only sends known names).
    const named = account && account !== 'main';
    const isLoginAccount = !!named && !!this.host.accounts?.get(account as string);
    const key = this.store?.get('google', orgId, named && !isLoginAccount ? account : undefined);
    if (mode !== 'api_key' && (!named || isLoginAccount) && this.loginUsable(account))
      return { via: 'login' };
    if (mode !== 'login' && key?.apiKey)
      return { via: 'key', apiKey: key.apiKey, source: key.source ?? 'workstation' };
    return {
      via: 'none',
      reason: this.macKeyOnly()
        ? MAC_GEMINI_LOGIN_REASON
        : mode === 'api_key'
          ? 'Gemini has no API key on this computer: add a Google Gemini key under Settings > AI accounts > Model keys'
          : 'Gemini is not signed in on this computer: run `GEMINI_FORCE_FILE_STORAGE=true gemini` as the Guildwise app user and sign in with Google (or add a Google Gemini key under Settings > AI accounts > Model keys)',
    };
  }

  /** The inputs of the enforcement decision, one place for the shift start and the runtime report (they must not drift). */
  private pathLimitedInput() {
    return {
      runtime: 'gemini' as const,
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
    const policies = this.systemPoliciesProblem();
    if (policies) return { ok: false, reason: policies };
    // a write that got through in this runtime's box: its sessions do not start
    const leak = this.writeCheck?.problem();
    return leak ? { ok: false, reason: leak } : sb;
  }

  /** GWP-698: the CLI would ignore the role policy (`--admin-policy`) because the host has system policies. */
  private systemPoliciesProblem(): string | null {
    return geminiSystemPoliciesProblem(this.platform(), this.host.listSystemPolicies);
  }

  private assertPolicyRead(): void {
    const problem = this.systemPoliciesProblem();
    if (problem) throw new Error(problem);
  }

  /** GWP-625: why a woken CEO shift cannot get the read box here, or null. */
  ceoReadBoxMissing(): string | null {
    return harnessReadBoxMissing({
      runtime: 'Gemini CLI',
      platform: this.platform(),
      probe: () => this.sandboxProblem(),
    });
  }

  private platform(): NodeJS.Platform {
    return this.host.platform ?? process.platform;
  }

  /** GWP-570: on macOS the Google sign-in cannot be kept from the agent's commands, so the CLI runs on a Google Gemini key only. */
  private macKeyOnly(): boolean {
    return this.platform() === 'darwin';
  }

  private effectiveAuthMode(): GeminiConfig['authMode'] {
    return this.macKeyOnly() ? 'api_key' : this.cfg.authMode;
  }

  /** The Gemini CLI always runs in the harness box: its shell reaches the network through the runner's egress proxy only. */
  usesEgressProxy(): boolean {
    return true;
  }

  async capabilities(): Promise<RuntimeCapabilities> {
    const caps = ['shell', 'edit', 'web', 'skills', 'resume'];
    const sel = this.authSelection();
    this.syncAccounts();
    // availability only: a key of some organization counts, but a run uses it only for the organization it names
    const keyHeld = this.effectiveAuthMode() !== 'login' && !!this.store?.holds('google');
    const reg = this.host.accounts;
    const anyLogin = !!reg && this.effectiveAuthMode() !== 'api_key' && reg.anyUsable();
    const auth = sel.via === 'none' && !keyHeld && !anyLogin ? ('expired' as const) : ('ok' as const);
    const models = this.cfg.models.map((id) => ({ id, label: id }));
    let version = 'unknown';
    const down = (reason: string): RuntimeCapabilities => ({
      runtime: this.id,
      version,
      available: false,
      capabilities: [],
      sandbox: 'unavailable',
      sandboxReason: reason,
      auth,
      ...(models.length ? { models } : {}),
    });
    try {
      const r = await execa(this.cfg.bin, ['--version'], { reject: false, timeout: 20_000, stdin: 'ignore' });
      const m = /(\d+)\.(\d+)\.(\d+)/.exec(String(r.stdout));
      if (r.exitCode !== 0 || !m) return down('gemini --version failed');
      version = m[0];
      const [a, b, c] = [Number(m[1]), Number(m[2]), Number(m[3])];
      const [x, y, z] = GEMINI_MIN_VERSION;
      if (a < x || (a === x && (b < y || (b === y && c < z))))
        return down(
          `gemini ${version} is older than ${GEMINI_MIN_VERSION.join('.')}, the oldest version whose flags and policy engine were checked: update it (npm i -g @google/gemini-cli)`,
        );
    } catch {
      return down('the gemini binary does not run');
    }
    // the write check of this version: a stored result applies now, a new version is checked in the background
    this.writeCheck?.note(version);
    const sb = this.sandboxProblem();
    const ok = sb.ok && auth === 'ok';
    return {
      runtime: this.id,
      version,
      available: ok,
      capabilities: ok ? caps : [],
      sandbox: sb.ok ? 'enforced' : 'unavailable',
      sandboxReason: sb.reason,
      auth,
      ...(sel.via !== 'none' || keyHeld
        ? { authVia: sel.via === 'login' ? ('login' as const) : ('key' as const) }
        : {}),
      ...(reg && this.effectiveAuthMode() !== 'api_key' ? { accounts: reg.infos() } : {}),
      ...(reg?.main.usage.state === 'limited' && reg.main.usage.limitedUntil
        ? { usage: 'limited' as const, limitedUntil: reg.main.usage.limitedUntil }
        : {}),
      ...(models.length ? { models } : {}),
    };
  }

  /**
   * GWP-77: instructions travel with the start input (`instructionsMarkdown`) into the session's own
   * `GEMINI.aom-<key>.md`; nothing shared is written, so an overlapping session of the same agent never sees them.
   */
  async writeInstructions(_sandbox: Pick<SandboxInfo, 'configDir'>, _markdown: string): Promise<void> {}

  // -------------------------------------------------------------------------------------- DevOps safety box

  /** GWP-509: the Google key a DevOps box's route carries (a login never enters the box), whatever `authMode` says. */
  private devopsKey(
    orgId?: string,
    account?: string,
  ): { apiKey: string; source: 'org' | 'workstation' } | null {
    const named = account && account !== 'main' && !this.host.accounts?.get(account) ? account : undefined;
    const k = this.store?.get('google', orgId, named);
    return k?.apiKey ? { apiKey: k.apiKey, source: k.source ?? 'workstation' } : null;
  }

  /**
   * GWP-509: why the DevOps safety box cannot start here for this agent (Linux, bubblewrap, the harness sandbox, the box itself,
   * then a Google key the box's route can carry), or null. The runner parks a DevOps request whose box cannot start; it is
   * never run outside the box.
   */
  boxMissing(agent?: { model: string; orgId?: string; account?: string }): string | null {
    const platform = this.platform();
    if (platform === 'darwin') return devopsMacRuntimeText(GEMINI_RUNTIME);
    if (platform !== 'linux') return 'the Gemini CLI runs only on Linux here';
    const probe = (this.host.boxProbe ?? (() => devopsBoxProbe(platform, this.host.pathVar)))();
    if (probe) return probe;
    const policies = this.systemPoliciesProblem();
    if (policies) return policies;
    if (!agent) return null;
    if (!this.devopsKey(agent.orgId, agent.account))
      return 'the Gemini CLI has no Google Gemini key on this computer for DevOps: add one under Settings > AI accounts > Model keys (the safety box never holds a Google login or a key)';
    // GWP-576: the same dry check as the boxed start: the audited model route must be buildable
    const why = modelRouteProblem(this.devopsModelRoute(agent));
    if (why)
      return `the Gemini CLI cannot be carried by the Guildwise app's audited model route for DevOps: ${why}`;
    return null;
  }

  /**
   * GWP-576: the audited model route of a Gemini DevOps box: the `google` provider route (the session model's two generate
   * paths, the Gemini request filter, the ledger reading `run_shell_command`), its key added outside the box.
   */
  private devopsModelRoute(agent: {
    model: string;
    orgId?: string | undefined;
    account?: string | undefined;
  }): HarnessModelRoute | { provider: string; problem: string } {
    const key = this.devopsKey(agent.orgId, agent.account);
    if (!key) return { provider: 'google', problem: 'no Google Gemini key on this computer' };
    return {
      provider: 'google',
      cred: {
        kind: 'provider',
        provider: 'google',
        apiKey: key.apiKey,
        baseUrl: this.host.upstream?.url ?? PROVIDER_UPSTREAMS.google,
        model: agent.model,
        source: key.source,
      },
      dialect: 'gemini',
      shellTools: GEMINI_SHELL_TOOLS,
    };
  }

  /** GWP-509: why the DevOps guard shell cannot be put in front of the outer box's bash on this computer, or null. */
  guardShellMissing(): string | null {
    return (this.host.guardShellProbe ?? (() => devopsGuardShellProbe()))();
  }

  private guardShellEnv(): RuntimeEnvironment {
    const missing = this.guardShellMissing();
    return missing ? { guardShellMissing: missing } : {};
  }

  /** The gemini binary of a boxed start, looked up on the runner's own PATH and checked (as opencode's). */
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
    if (!r.ok) throw new Error(`could not start the Gemini CLI: ${r.reason}`);
    return { path: r.path, real: r.real };
  }

  /** GWP-509: the Gemini CLI as the DevOps box launches it: a key through the route, never a login, skills or the owner's files. */
  private boxCli(): HarnessBoxCli {
    const route = (input: ShiftStartInput | ChatStartInput) => {
      const key = this.devopsKey(input.orgId, input.account);
      if (!key)
        throw startFailure(
          START_FAILURE.apiKey,
          'the safety box for DevOps cannot start on this computer: no Google Gemini key',
        );
      return key;
    };
    return {
      runtime: GEMINI_RUNTIME,
      short: GEMINI_SHORT,
      bin: () => this.boxedBin(),
      installDirs: (real) => geminiInstallDirs(real),
      boxMissing: (agent) => this.boxMissing(agent),
      guardShellEnv: () => this.guardShellEnv(),
      modelRoute: (input) =>
        this.devopsModelRoute({ model: input.agent.model, orgId: input.orgId, account: input.account }),
      keepState: (resume) => geminiBoxKeepState(resume),
      command: (o) => {
        this.assertPolicyRead();
        // GWP-654: the system settings, read-only in the box. The CLI skips them where their folder is not owned by root (it
        // never is here), so the same pins are in the user settings below, which the runner rewrites at every start
        const systemSettings = join(o.roDir, 'gemini-system.json');
        // GWP-665: the computer's system settings under the runner's pins (the runner wins on every key it sets), written to
        // both layers: the user file is the one the CLI really reads here, and it is read-only for the turn
        const merged = `${JSON.stringify(
          mergeUnderPins(
            readComputerGeminiSettings(
              computerGeminiSystemSettingsPath(this.parentEnv(), process.platform),
              (m) => (this.host.warn ?? ((x: string) => console.warn(`[gemini] ${x}`)))(m),
            ),
            geminiBoxSettings({ auth: 'gemini-api-key' }),
          ),
          null,
          2,
        )}\n`;
        writeFileAtomic(systemSettings, merged);
        // GWP-654: the request folder's workspace config (`.gemini`: settings, `.env`) is hidden behind an empty tmpfs; a link
        // or file planted at that name is removed first, so the mask lands on a real folder inside the request folder
        const workspace = workspaceGeminiDir(o.input.cwd);
        const dir = dotGemini(o.boxHome);
        const instructionsFile = join(dir, 'GEMINI.md');
        const policyFile = join(o.configDir, 'aom-policy.toml');
        // GWP-665: the user settings, the instructions and the policy file, read-only for the turn
        const roOverlays = [
          roOverlay(join(dir, 'settings.json'), merged),
          roOverlay(instructionsFile, o.instructions),
          roOverlay(policyFile, geminiBoxPolicy(o.input.agent.permissions, o.input.agent.roleKey)),
        ];
        const cmd = buildGeminiCommand(
          {
            prompt: o.chat ? (o.input as ChatStartInput).message : (o.input as ShiftStartInput).prompt,
            model: o.input.agent.model,
            ...(o.input.resumeSessionId ? { resumeSessionId: o.input.resumeSessionId } : {}),
            includeDirs: [...new Set([...o.grantDirs, ...(o.input.readDirs ?? [])])],
            policyFile,
            sessionEnv: { ...this.sessionEnv(o.input), HOME: o.boxHome, TMPDIR: o.tmp },
            ghome: o.boxHome,
            auth: 'key',
            bridgePort: BRIDGE_PORT,
            // GWP-576: the audited route and its per-session bearer (never the key)
            route: { prefix: o.plan.route.prefix, bearer: o.plan.bearer },
            systemSettings,
            // GWP-720: no allowedMcp: the box grants no MCP server (mcpServers: {} and the mcp_* deny of geminiBoxPolicy), so
            // argv carries -e none and the placeholder allow-list
          },
          this.cfg,
          this.parentEnv(),
        );
        return {
          args: cmd.args,
          env: cmd.env,
          stdin: cmd.stdin,
          files: [instructionsFile],
          maskDirs: [workspace],
          roOverlays,
        };
      },
      session: (input, chat, ledger) => {
        const parser = new GeminiStreamParser({
          model: input.agent.model,
          chat,
          key: { source: route(input).source, provider: 'google' },
        });
        return {
          parseLine: (l) => parser.parseLine(l),
          usage: () => parser.usage(),
          contextTokens: () => parser.contextTokens(),
          exitError: () => (parser.resultError ? `gemini: ${parser.resultError}` : undefined),
          failureText: (code, stderr) => geminiSignInExit(code, stderr, 'gemini-api-key'),
          // GWP-576: the proxy's view (the upstream status, outside the box) first
          authFailure: () => ledger.authFailed || parser.authFailure,
          usageLimit: (stderr) =>
            ledger.usageLimit() ??
            geminiUsageLimit(parser.usageLimitText ?? '', this.host.now?.()) ??
            geminiUsageLimit(stderr, this.host.now?.()),
        };
      },
    };
  }

  private startBoxed(input: ShiftStartInput | ChatStartInput, chat: boolean): Promise<RuntimeSession> {
    return launchHarnessDevopsBox(this.boxCli(), input, chat, {
      paths: this.paths,
      realHome: this.realHome(),
      toolchainPaths: this.cfg.toolchainPaths,
      extraAllowedDomains: this.cfg.extraAllowedDomains,
      endpoints: this.store?.endpoints() ?? [],
      launch: this.host.launch,
      ...(this.host.upstream
        ? { proxyTest: { allowPrivate: true as const, resolve: async () => '127.0.0.1' } }
        : {}),
      platform: this.platform(),
    });
  }

  // -------------------------------------------------------------------------------------------- session

  private assertRole(roleKey: string, isDevops: boolean | undefined, permissions: AgentPermissions): void {
    const problem = runtimeRoleProblem(GEMINI_RUNTIME, { roleKey, isDevops: isDevops === true, permissions });
    if (problem) throw new Error(`runtime_role_refused: ${problem}`);
  }

  private assertCanRun(
    orgId?: string,
    account?: string,
  ): ReturnType<GeminiAdapter['authSelection']> & { via: 'login' | 'key' } {
    const sb = this.sandboxProblem();
    if (!sb.ok)
      throw startFailure(START_FAILURE.privateSpace, `the Gemini CLI sandbox is unavailable: ${sb.reason}`);
    const sel = this.authSelection(orgId, account);
    if (sel.via === 'none')
      throw startFailure(
        this.effectiveAuthMode() === 'api_key' ? START_FAILURE.apiKey : START_FAILURE.signIn,
        sel.reason,
      );
    return sel;
  }

  /**
   * Writes the settings, policy, instructions and skills. GWP-77: what varies per session (the auth type, the instructions
   * file's name, the policy) lives in the session's own folder; the shared user settings are the same for every session.
   * GWP-698: the CLI reads a settings layer without root only from its user file, so the session's WHOLE settings are in its
   * own `settings.json`, shown read-only at the user file's path inside its box (Linux) or written there under the start lock
   * (macOS). The host's shared file stays constant: it is the mount point.
   */
  private prepareHome(
    sandbox: SandboxInfo,
    sel: { via: 'login' } | { via: 'key' },
    grantedSkills: ShiftStartInput['grantedSkills'],
    policy: GeminiPolicyInput,
    own: OwnSessionDir,
    instructionsMarkdown: string | undefined,
  ): {
    ghome: string;
    policyFile: string;
    loginFiles: string[];
    /** The session's whole user settings (`<own>/settings.json`). */
    userSettingsFile: string;
    /** Their text (macOS writes it to the shared user file under the start lock). */
    userSettings: string;
    instructionsFile: string | undefined;
    lease: SkillLease;
  } {
    const ghome = geminiHomeOf(sandbox);
    const dir = dotGemini(ghome);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    // GWP-710: nothing an earlier session left that the CLI loads (extensions, commands, policies, agents, .env ...) survives.
    // Synchronous from here to ensureGeminiHomeOverlays: no `await` may come between the reset and the overlays.
    // (the files' own clock, not a test's: a lock's age is compared with its modification time)
    resetGeminiHome(ghome);
    const full = geminiNormalSettings({
      auth: sel.via === 'login' ? 'oauth-personal' : 'gemini-api-key',
      ...(this.macKeyOnly() ? { noInteractiveShell: true } : {}),
    });
    const split = geminiSessionSettings(full, geminiInstructionsName(own.key));
    // Linux: the mount point of every session's own file (no session reads it); macOS rewrites it under the start lock
    if (!this.macKeyOnly())
      writeIfChanged(join(dir, 'settings.json'), `${JSON.stringify(split.shared, null, 2)}\n`);
    const userSettings = `${JSON.stringify(geminiSessionUserSettings(full, geminiInstructionsName(own.key)), null, 2)}\n`;
    const userSettingsFile = join(own.dir, 'settings.json');
    writeFileAtomic(userSettingsFile, userSettings);
    // an earlier version's shared instructions would be read by every session as well
    rmSync(join(dir, 'GEMINI.md'), { force: true });
    let instructionsFile: string | undefined;
    if (instructionsMarkdown !== undefined) {
      instructionsFile = join(dir, geminiInstructionsName(own.key));
      writeFileAtomic(instructionsFile, instructionsMarkdown);
    }
    const policyFile = join(own.dir, 'aom-policy.toml');
    writeFileAtomic(policyFile, geminiPolicy(policy));
    // the shared policy file of an earlier version is not read any more
    rmSync(join(dir, 'aom-policy.toml'), { force: true });
    // the CLI's user-scope skills (shared by the agent's sessions, no flag points elsewhere): the live sessions' grants,
    // nothing from the owner or an earlier shift, and never a change to another live session's skill
    const lease = leaseSkills({
      destRoot: join(dir, 'skills'),
      trustedRoot: ghome,
      sessionsRoot: join(ghome, AOM_SESSIONS_DIR),
      ownDir: own.dir,
      skills: grantedSkills ?? [],
      warn: this.host.warn ?? ((m: string) => console.warn(`[gemini] ${m}`)),
    });
    // GWP-710: the read-only mount points (`.agents` is the reset's empty stand-in, no longer removed: it may be one)
    ensureGeminiHomeOverlays(ghome);
    // The login copy is shared by the agent's sessions: a key session leaves it alone. Its auth type comes from its own
    // user settings (GWP-698) and GEMINI_API_KEY; its egress cannot reach the OAuth hosts, and its shell does not see the
    // login files (hiddenFromShell).
    const loginFiles = LOGIN_FILES.map((n) => join(dir, n));
    return { ghome, policyFile, loginFiles, userSettingsFile, userSettings, instructionsFile, lease };
  }

  /**
   * In-process chain plus every lock folder of the login folder (`GEMINI_DEF.lockFiles`, the same set sign-out and removal take,
   * whichever login file exists), so two runners or the owner's own CLI cannot interleave with us. `dir`: the folder bound at
   * prepare (a harvest after removal).
   */
  private locked<T>(fn: () => T | Promise<T>, account?: string, dir?: string): Promise<T> {
    return withLoginLock('gemini', GEMINI_DEF.lockFiles(dir ?? this.loginDir(account)), fn);
  }

  /**
   * The main sign-in is gone (signed out in a terminal, or its files deleted): every agent's copy of it goes, under the login's
   * locks, before any session can start with one (a key session too: it leaves the copy alone otherwise).
   */
  private async dropCopiesIfSignedOut(account?: string): Promise<void> {
    if ((account && account !== 'main') || !this.paths) return;
    const dir = this.loginDir();
    if (!mainSignedOut('gemini', dir)) return;
    await dropSignedOutCopies('gemini', {
      mainFile: dir,
      locks: GEMINI_DEF.lockFiles(dir),
      agentsRoot: this.paths.agents,
      log: this.host.warn ?? ((m: string) => console.warn(`[gemini] ${m}`)),
    });
  }

  /**
   * Returns the generation the session starts in (main: the sign-out generation; a named account: its removal generation), for
   * its harvest. The login folder used is bound to the agent home for that harvest.
   */
  private prepareLogin(ghome: string, account?: string): Promise<number | undefined> {
    const folder = this.loginDir(account);
    return this.locked(
      () => {
        const src = this.loginFile(account, folder);
        const dir = dotGemini(ghome);
        const main = !account || account === 'main';
        if (!main) {
          if (this.host.accounts?.registered(account as string) === false) {
            // removed while this start waited for the lock: no copy of it is made, and none stays
            removeHomeCopiesLocked('gemini', ghome);
            throw startFailure(
              START_FAILURE.accountMissing,
              `Gemini account ${account} is not set up on this computer`,
            );
          }
          this.loginFolders.set(resolve(ghome), folder);
        }
        if (main && this.paths && mainSignedOut('gemini', this.loginDir())) {
          // signed out: no agent keeps a copy of the old login
          removeMainCopiesLocked('gemini', this.paths.agents);
          for (const n of LOGIN_FILES) rmSync(join(dir, n), { force: true });
          return undefined;
        }
        if (!src) {
          // signed out (for instance from the page): no copy of the old login stays in the agent's home
          for (const n of LOGIN_FILES) rmSync(join(dir, n), { force: true });
          return undefined;
        }
        let gen: number | undefined;
        if (main) {
          noteMainSignedIn('gemini');
          gen = signOutGeneration('gemini');
        }
        const accountGen = main ? gen : signOutGeneration('gemini', account);
        // a copy written before a sign-out is never kept, whatever its expiry
        const was = copyGeneration(ghome);
        const crossed = gen !== undefined && was !== undefined && was !== gen;
        if (gen !== undefined) setCopyGeneration(ghome, gen);
        const name = src.endsWith('oauth_creds.json') ? 'oauth_creds.json' : 'gemini-credentials.json';
        const dest = join(dir, name);
        // keep a copy that an earlier session of this agent already refreshed
        // (but not one that fails the checks of a login coming back: a private copy an agent edited is replaced by the owner's)
        if (
          !crossed &&
          existsSync(dest) &&
          geminiLoginFreshness(dest) > geminiLoginFreshness(src) &&
          !geminiLoginProblem(
            parseGeminiLogin(dest),
            parseGeminiLogin(src),
            (this.host.now?.() ?? new Date()).getTime(),
          )
        ) {
          registerGeminiLoginSecrets(dest);
          return accountGen;
        }
        for (const n of LOGIN_FILES) rmSync(join(dir, n), { force: true });
        writePrivate(dest, readFileSync(src, 'utf8'));
        registerGeminiLoginSecrets(dest);
        return accountGen;
      },
      account,
      folder,
    );
  }

  /**
   * After a session: a refreshed login (a later expiry) goes back to the owner's file, in the form it is kept in. What the session
   * left in the agent's home is checked first (`geminiLoginProblem`): a file an agent wrote cannot overwrite the owner's login.
   * Main account, first: a session that ran across a sign-out (`gen` is the generation it started in) hands nothing back.
   */
  private harvestLogin(ghome: string, account?: string, gen?: number): Promise<void> {
    const main = !account || account === 'main';
    // a named account: the folder bound at prepare (after a removal its name no longer leads to its folder, nor to its lock)
    const folder = (main ? undefined : this.loginFolders.get(resolve(ghome))) ?? this.loginDir(account);
    return this.locked(
      () => {
        if (!main) {
          const reg = this.host.accounts;
          const why = harvestBlocked('gemini', {
            mainFile: folder,
            agentsRoot: this.paths?.agents ?? '',
            account,
            gen,
            home: ghome,
            gone: () => reg?.registered(account as string) === false,
          });
          if (why) {
            (this.host.warn ?? ((m: string) => console.warn(`[gemini] ${m}`)))(ACCOUNT_REMOVED);
            return;
          }
        } else if (this.paths) {
          const why = harvestBlocked('gemini', {
            mainFile: this.loginDir(),
            agentsRoot: this.paths.agents,
            gen,
            home: ghome,
          });
          if (why === 'crossed')
            (this.host.warn ?? ((m: string) => console.warn(`[gemini] ${m}`)))(CROSSED_SIGN_OUT);
          if (why) return;
        }
        const src = this.loginFile(account, folder);
        if (!src) return;
        const dir = dotGemini(ghome);
        const now = (this.host.now?.() ?? new Date()).getTime();
        for (const n of LOGIN_FILES) {
          const file = join(dir, n);
          if (!existsSync(file) || geminiLoginFreshness(file) <= geminiLoginFreshness(src)) continue;
          // tokens the CLI refreshed are secrets from now on, whatever becomes of the file
          registerGeminiLoginSecrets(file);
          const mine = parseGeminiLogin(file);
          const problem = geminiLoginProblem(mine, parseGeminiLogin(src), now);
          if (problem || !mine) {
            (this.host.warn ?? ((m: string) => console.warn(`[gemini] ${m}`)))(
              `the login left by a Gemini session was not handed back to the owner: ${problem ?? 'unreadable'}`,
            );
            return;
          }
          // the owner's file keeps its form; an encrypted store is never replaced by a plain file
          if (!src.endsWith('oauth_creds.json') && mine.form === 'plain') {
            (this.host.warn ?? ((m: string) => console.warn(`[gemini] ${m}`)))(
              'the login left by a Gemini session is a plain file but the owner keeps an encrypted one: not handed back',
            );
            return;
          }
          const srcLogin = parseGeminiLogin(src);
          // an id token comes along only when the owner's login has one (and it is the same subject: checked above)
          const keep: ParsedGeminiLogin = { ...mine };
          if (!srcLogin?.idToken) delete keep.idToken;
          const text = loginTextFor(src, keep, now);
          if (text) writePrivate(src, text);
          return;
        }
      },
      account,
      folder,
    );
  }

  private sessionEnv(input: { env: Record<string, string> }): Record<string, string> {
    // CLAUDE_CONFIG_DIR names a folder this agent has no use for
    const { CLAUDE_CONFIG_DIR: _c, ...rest } = input.env;
    return {
      ...rest,
      // GWP-698: never a system settings layer: the CLI skips one whose folder is not owned by root (the session's own
      // settings are its user file, see prepareHome)
      // git's background maintenance would take locks in the repository's `.git` root, which the sandbox keeps read-only
      GIT_CONFIG_COUNT: '2',
      GIT_CONFIG_KEY_0: 'maintenance.auto',
      GIT_CONFIG_VALUE_0: 'false',
      GIT_CONFIG_KEY_1: 'gc.auto',
      GIT_CONFIG_VALUE_1: '0',
    };
  }

  private launchSpec(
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
    ghome: string,
    /** GWP-77: the session's own files: read-only binds inside the writable home (stricter than the shared files they replace). */
    ownPaths: string[] = [],
  ): HarnessLaunch['sandbox'] {
    const root = this.paths?.root ?? dirname(dirname(input.sandbox.home));
    const script = selfCommand('aom').at(-1);
    const nuget = userNugetPackages(this.realHome());
    const readonly = [
      ...toolchainReadPaths(
        [...this.cfg.toolchainPaths, ...(input.toolchainReadDirs ?? [])],
        process.execPath,
        this.realHome(),
      ),
      this.paths?.bin ?? join(root, 'bin'),
      ...(script ? [dirname(script)] : []),
      ...geminiInstallDirs(this.cfg.bin),
      ...(input.addDirs ?? []),
      // the folder of all sessions is read-only: another live session's own folder (its skills.json) cannot be created,
      // changed or removed from this box; the own folder is a separate (read-only) bind below it
      join(ghome, AOM_SESSIONS_DIR),
      ...ownPaths,
    ];
    const gitDirs = gitCommonDirs(input.cwd);
    return {
      cwd: input.cwd,
      readOnlyCwd,
      home: input.sandbox.home,
      scratch: input.sandbox.scratch,
      tmp: input.sandbox.tmp,
      ...(input.sandbox.cacheRoot ? { cacheRoot: input.sandbox.cacheRoot } : {}),
      // GWP-710: `.gemini` bound on itself is a mount point in the box: it cannot be renamed or replaced from inside
      writable: [ghome, dotGemini(ghome)],
      readonly,
      readDirs: input.readDirs ?? [],
      // a card shift: the other projects' folders and the `.git` of the organization vault are masked in the box
      ...(input.scopedVaults?.length ? { scopedVaults: input.scopedVaults } : {}),
      gitDirs,
      mayCommit,
      ...(input.env.AOM_IPC_SOCKET ? { ipcSocket: input.env.AOM_IPC_SOCKET } : {}),
      ...(nuget ? { nugetFallbackDir: nuget } : {}),
      ...(process.platform === 'linux'
        ? { dotnetShmDir: DOTNET_SHM_DIR, pnpmLockDirs: usablePnpmLockDirs() }
        : {}),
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
      /** GWP-625: a woken CEO's read box: the box's aom-only shim and no shell host (the clones come in `readDirs`). */
      readBox?: boolean;
    },
  ): Promise<RuntimeSession> {
    await this.dropCopiesIfSignedOut(input.account);
    // a write check of this runtime still queued or running decides first
    await this.writeCheck?.idle();
    const sel = this.assertCanRun(input.orgId, input.account);
    const own = openSessionDir(
      join(geminiHomeOf(input.sandbox), AOM_SESSIONS_DIR),
      'shiftId' in input ? input.shiftId : input.chatId,
    );
    let instructionsFile: string | undefined;
    let lease: SkillLease | undefined;
    // the lease goes after the own dir (and its manifest): only what no live session holds is removed
    const dropOwn = (): void => {
      own.remove();
      if (instructionsFile) rmSync(instructionsFile, { force: true });
      lease?.release();
    };
    try {
      const home = this.prepareHome(
        input.sandbox,
        sel,
        input.grantedSkills,
        { perms: opts.perms, roleKey: opts.roleKey, chat: opts.chat },
        own,
        input.instructionsMarkdown,
      );
      instructionsFile = home.instructionsFile;
      lease = home.lease;
      return await this.runPrepared(input, opts, sel, home, own, dropOwn);
    } catch (err) {
      dropOwn();
      throw err;
    }
  }

  private async runPrepared(
    input: ShiftStartInput | ChatStartInput,
    opts: {
      prompt: string;
      chat: boolean;
      readOnlyCwd: boolean;
      mayCommit: boolean;
      perms: AgentPermissions;
      roleKey: string;
      writeScope?: WriteScope;
      /** The allowed domains besides the model routes (the CEO: none); absent: the workstation's list. */
      extraHosts?: string[];
      readBox?: boolean;
    },
    sel: ReturnType<GeminiAdapter['assertCanRun']>,
    home: ReturnType<GeminiAdapter['prepareHome']>,
    own: OwnSessionDir,
    dropOwn: () => void,
  ): Promise<RuntimeSession> {
    const { ghome, policyFile } = home;
    const gen = sel.via === 'login' ? await this.prepareLogin(ghome, input.account) : undefined;
    const includeDirs = [
      ...new Set([...(('addDirs' in input ? input.addDirs : []) ?? []), ...(input.readDirs ?? [])]),
    ];
    // macOS: the CLI holds a per-session bearer for the route, never the key (the key stays in the runner's proxy)
    const seatbelt = harnessBoxFor(this.platform()) === 'seatbelt';
    const bearer = seatbelt ? `aom-gemini-box-${randomBytes(24).toString('base64url')}` : undefined;
    const cmdFor = (port: number): ReturnType<typeof buildGeminiCommand> => {
      const c = buildGeminiCommand(
        {
          prompt: opts.prompt,
          model: input.agent.model,
          ...(input.resumeSessionId ? { resumeSessionId: input.resumeSessionId } : {}),
          includeDirs,
          policyFile,
          sessionEnv: this.sessionEnv(input),
          ghome,
          auth: sel.via,
          bridgePort: port,
          ...(bearer ? { keyStandIn: bearer } : {}),
          // GWP-710: the adapter grants no MCP server (its policy denies mcp_*)
          allowedMcp: [GEMINI_NO_MCP_SERVER],
        },
        this.cfg,
        this.parentEnv(),
      );
      if (this.host.extraArgs?.length)
        c.args.splice(c.args.indexOf('--admin-policy'), 0, ...this.host.extraArgs);
      return c;
    };
    const cmd = cmdFor(3128);
    const loginPaths = LOGIN_FILES.map((n) => join(dotGemini(ghome), n));
    // GWP-698: the user settings file the CLI reads (the only settings layer it takes without root)
    const userFile = join(dotGemini(ghome), 'settings.json');
    // GWP-710: the CLI's code-loading paths in the agent's home, read-only in this box (each must exist: fail closed)
    const overlays = assertGeminiHomeOverlays(ghome);
    // GWP-710: the repository's `.gemini` configuration is not loaded (its GEMINI.md and skills still are)
    const ws = geminiWorkspaceMasks(input.cwd, own.dir);
    if (seatbelt && ws.present.length)
      throw new Error(
        `gemini_workspace_config: ${ws.present.join(', ')}: the Gemini CLI would load this configuration of the repository, ` +
          'and the macOS box cannot hide it; remove it from the working folder',
      );
    // macOS: Seatbelt cannot hide a file, so the names may not be created during the session either
    const wsDeny = seatbelt
      ? [
          ...GEMINI_WORKSPACE_MASKED.files.map((n) => join(input.cwd, '.gemini', n)),
          ...GEMINI_WORKSPACE_MASKED.dirs.map((n) => join(input.cwd, '.gemini', n)),
        ]
      : [];
    // A key session never reads the login copy, but its tokens are still redacted from anything it logs.
    if (sel.via === 'key') for (const p of loginPaths) if (existsSync(p)) registerGeminiLoginSecrets(p);
    const testServices = harnessTestServices(input, opts.roleKey, opts.chat);
    const launch: HarnessLaunch = {
      cliHosts: [
        ...(sel.via === 'key'
          ? ['generativelanguage.googleapis.com']
          : ['cloudcode-pa.googleapis.com', 'oauth2.googleapis.com', 'www.googleapis.com']),
        ...(this.host.upstream ? [new URL(this.host.upstream.url).hostname] : []),
      ],
      ...(this.host.upstream
        ? { proxyTest: { allowPrivate: true as const, resolve: async () => '127.0.0.1' } }
        : {}),
      extraHosts: opts.extraHosts ?? this.cfg.extraAllowedDomains,
      ...(this.store?.endpoints().length ? { privateEndpoints: this.store.endpoints() } : {}),
      ...(testServices ? { testServices } : {}),
      ...(sel.via === 'key'
        ? {
            routes: [
              {
                prefix: '/gemini',
                upstream: this.host.upstream?.url ?? 'https://generativelanguage.googleapis.com',
                headers: { 'x-goog-api-key': sel.apiKey },
                ...(bearer ? { bearer } : {}),
              },
            ],
          }
        : {}),
      sandbox: {
        ...this.launchSpec(input, opts.readOnlyCwd, opts.mayCommit, ghome, [
          own.dir,
          ...(home.instructionsFile ? [home.instructionsFile] : []),
          // macOS: the user file itself, written under the start lock, is read-only in the box
          ...(seatbelt ? [userFile] : []),
          ...overlays,
          ...wsDeny,
        ]),
        ...(opts.writeScope ? { writeScope: opts.writeScope } : {}),
        // GWP-698 (bubblewrap): the session's own settings, read-only at the user file's path in this box only; GWP-710: the
        // repository's settings and .env behind read-only stand-ins
        ...(seatbelt ? {} : { fileBinds: [{ src: home.userSettingsFile, dest: userFile }, ...ws.fileBinds] }),
        ...(ws.maskDirs.length ? { maskDirs: ws.maskDirs } : {}),
      },
      // Both modes: a key session leaves the agent's login copy in place, so its shell must not see it either.
      hiddenFromShell: loginPaths.filter((p) => existsSync(dirname(p))),
      // GEMINI_CLI_SYSTEM_DEFAULTS_PATH is no longer set (GWP-698); unset anyway, should an older environment carry it
      unsetForShell: ['GEMINI_API_KEY', 'GEMINI_CLI_HOME', 'GEMINI_CLI_SYSTEM_DEFAULTS_PATH'],
      ...(opts.readBox ? { aomOnlyShell: true, replaceShell: true, noShellHosts: true as const } : {}),
      cmd: { bin: cmd.bin, args: cmd.args, env: cmd.env },
    };
    if (seatbelt && opts.readBox)
      throw new Error("the read box needs the Guildwise app's private space with bubblewrap, not Seatbelt");
    // GWP-698 (macOS): no mount namespace, so the session's settings go into the shared user file, and the next session of
    // this agent waits until this CLI has read them (its first event, its exit, or a time limit)
    const releaseStart = seatbelt ? await geminiStartLock(ghome) : () => undefined;
    try {
      if (seatbelt) writeFileAtomic(userFile, home.userSettings);
      return await this.launchAndSpawn(
        input,
        opts,
        sel,
        launch,
        cmd,
        cmdFor,
        ghome,
        loginPaths,
        dropOwn,
        releaseStart,
        gen,
      );
    } catch (err) {
      releaseStart();
      throw err;
    }
  }

  private async launchAndSpawn(
    input: ShiftStartInput | ChatStartInput,
    opts: { chat: boolean },
    sel: ReturnType<GeminiAdapter['assertCanRun']>,
    launch: HarnessLaunch,
    cmd: ReturnType<typeof buildGeminiCommand>,
    cmdFor: (port: number) => ReturnType<typeof buildGeminiCommand>,
    ghome: string,
    loginPaths: string[],
    dropOwn: () => void,
    releaseStart: () => void,
    /** The sign-out generation the session started in (main login), for its harvest. */
    gen?: number,
  ): Promise<RuntimeSession> {
    const seatbelt = harnessBoxFor(this.platform()) === 'seatbelt';
    const signInType = sel.via === 'login' ? 'oauth-personal' : 'gemini-api-key';
    let harness: LaunchedHarness;
    if (seatbelt) {
      // macOS: the whole CLI in the runner's Seatbelt box. No second sandbox for the shell exists there, so nothing is
      // hidden by a shim: the key is not in the box (route + bearer) and the login copies are masked outright.
      const root = this.paths?.root ?? dirname(dirname(input.sandbox.home));
      const { hiddenFromShell: _h, unsetForShell: _u, cmd: _c, ...rest } = launch;
      const accountFolders = this.host.accounts?.list().map((a) => a.folder) ?? [];
      harness = await (this.host.macLaunch ?? launchMacScopedBox)({
        ...rest,
        wholeCli: true,
        hiddenReads: macHiddenReads(root, this.realHome(), this.parentEnv(), [
          this.loginDir(),
          ...accountFolders,
        ]),
        home: this.realHome(),
        masked: { files: [...loginPaths, join(dotGemini(ghome), 'google_accounts.json')] },
        cmd: (port) => {
          const c = cmdFor(port);
          return { bin: c.bin, args: c.args, env: c.env };
        },
      });
      (this.host.warn ?? ((m: string) => console.warn(`[gemini] ${m}`)))(
        "started in the Guildwise app's private space (Seatbelt, sandbox-exec)",
      );
    } else harness = await (this.host.launch ?? launchInHarnessSandbox)(launch);
    const parser = new GeminiStreamParser({
      model: input.agent.model,
      chat: opts.chat,
      ...(sel.via === 'key' ? { key: { source: sel.source, provider: 'google' } } : {}),
    });
    return spawnSession({
      otherBranchesFenced: true,
      bin: harness.command.bin,
      args: harness.command.args,
      cwd: input.cwd,
      env: harness.command.env,
      inheritEnv: false,
      input: cmd.stdin,
      parseLine: (l) => {
        const events = parser.parseLine(l);
        // the CLI's `init` line comes after it read its settings and memory: the next session may write its own
        if (events.some((e) => e.kind === 'session')) releaseStart();
        return events;
      },
      usage: () => parser.usage(),
      contextTokens: () => parser.contextTokens(),
      ...(input.logFile ? { logFile: input.logFile } : {}),
      exitError: () => (parser.resultError ? `gemini: ${parser.resultError}` : undefined),
      failureText: (code, stderr) => geminiSignInExit(code, stderr, signInType),
      // GWP-698: an auth type the CLI could not use is the runner's configuration, never an expired login
      authFailure: (stderr, code) =>
        parser.authFailure ||
        (sel.via === 'login' &&
          geminiSignInExit(code ?? null, stderr, signInType)?.configError !== true &&
          isGeminiAuthFailureText(stderr)),
      usageLimit: (stderr) =>
        geminiUsageLimit(parser.usageLimitText ?? '', this.host.now?.()) ??
        geminiUsageLimit(stderr, this.host.now?.()),
      onExit: async ({ code, authFailed, usageLimit }) => {
        releaseStart();
        try {
          const k = input.account ?? 'main';
          if (authFailed && sel.via === 'login' && !this.loginFile(input.account)) {
            // the owner's login was removed while this session ran (signed out): not connected, not expired
            this.host.accounts?.get(k)?.auth.markNone();
          } else if (authFailed && sel.via === 'login') {
            const f = this.loginFile(input.account);
            this.authBad.set(k, { freshness: f ? geminiLoginFreshness(f) : 0 });
            this.host.accounts?.get(k)?.auth.markExpired();
          } else if (code === 0 && parser.usage().outputTokens > 0) this.authBad.delete(k);
          if (usageLimit && sel.via === 'login')
            this.host.accounts?.get(k)?.usage.markLimited(usageLimit.until);
          if (sel.via === 'login') await this.harvestLogin(ghome, input.account, gen);
        } catch {
          // best effort
        } finally {
          try {
            await harness.cleanup();
          } finally {
            dropOwn();
          }
        }
      },
    });
  }

  async start(input: ShiftStartInput): Promise<RuntimeSession> {
    this.assertRole(input.agent.roleKey, input.agent.isDevops, input.agent.permissions);
    if (input.devopsGuard || input.kind === 'devops' || isDevopsRole(input.agent)) {
      // GWP-509: DevOps on the Gemini CLI runs only in the runner's safety box (the inner box, or the outer box with the guard
      // shell), never in the plain harness sandbox; fails closed where the guard shell cannot run here
      const refusal = harnessDevopsRefusal(GEMINI_RUNTIME, input, this.guardShellEnv());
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
      // GWP-509: a DevOps chat turn runs in the inner box; never in the plain harness sandbox
      if (input.devopsBox !== true)
        throw new Error(`runtime_role_refused: ${devopsUnboxedProblem(GEMINI_RUNTIME)}`);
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
        'runtime_role_refused: the intake chat needs the Jira tool (MCP), which the Gemini CLI does not get',
      );
    // A chat reads: its working folder is read-only (a card's worktree, or the scratch folder of a session turn).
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
