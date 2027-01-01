import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join, relative, resolve, sep } from 'node:path';
import { type AgentPermissions, TEST_SERVICE_HOSTS, testServiceDomain } from '@aom/shared';
import {
  captureSignInEnv,
  HOME_SECRET_ENTRIES,
  homeSecretGlobs,
  homeSecretPaths,
  ownerSignInDirs,
} from '../devops/home-secrets.ts';
import { commonDirFence, gitWriteScope, protectedGitPaths, refFence, stableRefFence } from '../git/harden.ts';
import { cliHint } from '../policy/local-command.ts';
import {
  TEST_SERVICE_ROLES,
  TEST_SERVICES_SETTING,
  type TestServiceDecision,
  type TestServicesSeen,
} from '../sandbox/test-services.ts';
import {
  isSecretFileName,
  sandboxReadEntries,
  scanCloneEntries,
  scanMasksFor,
  secretReadDenies,
} from './read-only-dirs.ts';

/**
 * What an agent session may touch, expressed in Claude Code's own settings (verified against
 * https://code.claude.com/docs/en/settings-reference, /permissions and /sandboxing for Claude Code 2.1.288):
 *
 * - `permissions.allow` / `permissions.deny`: rules for the built-in tools. Read and Edit rules use gitignore
 *   patterns; `//path` is an absolute path (a single `/` anchors at the settings file, so every path below is `//`).
 *   `Edit(...)` rules cover Edit, Write and NotebookEdit. Deny rules win over allow rules in every scope.
 * - `permissions.defaultMode: "dontAsk"`: whatever no allow rule approves is denied (a headless run cannot ask).
 *   `acceptEdits` would approve every edit inside the working directory whatever the role may do.
 * - `permissions.blockReadsOutsideWorkingDirectories`: the Read/Grep/Glob tools refuse paths outside the working
 *   directories (the worktree or scratch dir, plus `additionalDirectories` and `--add-dir`).
 * - `sandbox.*`: an OS-level (bubblewrap / Seatbelt) boundary around Bash. It does NOT cover the built-in file tools,
 *   which is why the permission rules above exist as well. Sandbox filesystem paths are plain absolute paths.
 */

export type SandboxMode = 'required' | 'best_effort' | 'off';

export interface ClaudePolicyContext {
  /** A "Scan with DevOps" shift: Edit, Write and NotebookEdit work only inside the shift's scratch folder. */
  readOnlyScan?: boolean;
  /** Config dirs of the additional Claude accounts (`~/.claude-work`): credential stores no agent may read. */
  accountDirs?: string[];
  /** The runner data dir (`~/.aom-runner`): config (runner token, provider credentials), outbox, all agents. */
  runnerRoot: string;
  /**
   * The session's own env-file dir (`<runnerRoot>/session-env/<id>`, see session/shift-credential.ts): readable to this
   * session's shell, never to another's. Set only from a strictly validated `AOM_SHIFT_ENV_FILE`. Concurrent sessions of
   * one agent share the agent's settings file, and Claude Code applies changes to it live, so the adapter does NOT leave this dir
   * in the shared file: it is part of the policy in the session's own `--settings` file (adapters/claude-session-settings.ts),
   * which holds the session's whole policy; the shared `settings.json` holds only the agent-wide constants.
   */
  sessionEnvDir?: string;
  /** This agent's own sandbox root (`<runnerRoot>/agents/<id>`: HOME, CLAUDE_CONFIG_DIR, scratch). */
  agentDir: string;
  /** Worktree of the card, or the agent's scratch dir. */
  cwd: string;
  /** Vault folder(s) passed with `--add-dir`: readable context, never writable by an agent. */
  addDirs: string[];
  /** The main repository's git dir(s) a linked worktree commits into. */
  gitDirs: string[];
  /**
   * Read-only folders, outside the working directory: a project's reference repositories, the project's own clones
   * in a chat, the card's repository metadata in a chat, and per-role extras (a future Architect reads every
   * repository under the organization's source folder: pass that list here). Readable by the built-in tools and the
   * shell, never writable, and their secret files (`.env`, keys, ...) stay unreadable. See read-only-dirs.ts.
   */
  readDirs?: string[];
  /**
   * Read-only folders split off `readDirs` because they hold the working folder or a git dir (the card's own main clone).
   * Only their secret-file Read denies are kept (see `splitOwnRepository`).
   */
  ownRepoDirs?: string[];
  /**
   * Read-only vault clones (also in `readDirs`) of which only part is readable: the organization vault in a card shift.
   * `keep` is the card's own project folder inside `dir` (resolved by the server). Every other entry of `<dir>/projects/`
   * is unreadable to the Read tool and to the shell (`vaultSiblingMasks`). Absent: every read-only folder opens whole.
   */
  scopedVaults?: ScopedVault[];
  /** The runner's `bin/` (the `aom` shim) and where the shim's script lives: readable although inside the data dir. */
  aomReadPaths: string[];
  /** Unix socket of the runner's IPC server (the `aom` CLI talks over it: the sandbox has no loopback route out). */
  ipcSocket?: string;
  /**
   * The runner's loopback IPC endpoint (`AOM_IPC_URL`, `http://127.0.0.1:<port>`). Its exact `host:port` is the one
   * network entry every sandboxed session gets: with the credential scrub on, Claude Code runs `aom` inside the sandbox,
   * where Unix sockets are refused, and the sandbox's proxy is the only way out (see `ipcDomains`).
   */
  ipcUrl?: string;
  /** The real home directory of the runner's OS user (agents run with a private HOME). */
  realHome: string;
  mode: SandboxMode;
  extraAllowedDomains?: string[];
  /**
   * The project's local test services this shift may reach, already decided (sandbox/test-services.ts): exact loopback
   * `host:port` allowlist entries. Only `buildShiftSettings` reads it, and only for builder, reviewer and tester.
   */
  testServiceDomains?: string[];
  /** Other agents' private temp dirs (under /tmp, outside the data dir): never readable by this agent. */
  otherAgentTmps?: string[];
  /** Toolchain dirs (the Node install, configured toolchainPaths) sandboxed commands may read despite the read block. */
  toolchainReadPaths?: string[];
  /**
   * The runner's shared package caches (`<runner root>/cache`): writable for every agent of this runner, so a package
   * restored once is reused by all. The trade-off (agents of one runner share caches) is in docs/RUNNER.md.
   */
  sharedCacheDir?: string;
  /** The user's own `~/.nuget/packages`: readable (never writable) as a NuGet fallback folder. */
  nugetFallbackDir?: string;
  /** `/tmp/.dotnet` (Linux): .NET's named-mutex files; without write access every `dotnet build` fails. */
  dotnetShmDir?: string;
  /** pnpm 12's fixed lock folders under /tmp that passed `usablePnpmLockDirs` (Linux); writable. */
  pnpmLockDirs?: string[];
  /** OS user id (default: the runner's), for `/run/user/<uid>`. Injectable for tests. */
  uid?: number;
  /** Names in `/tmp` (default: read from the disk), to mask ssh-agent directories. Injectable for tests. */
  tmpEntries?: string[];
  /**
   * The runner's own OS (default `process.platform`, read when the settings are generated). Injectable for tests only:
   * no production caller sets it, and no config key or environment variable feeds it.
   */
  platform?: NodeJS.Platform;
  /**
   * The command of the DevOps guard hook (`aom devops-guard`): a PreToolUse hook on every Bash command of the DevOps
   * engineer's shifts and chats (devops/guard.ts). Absent (unit tests without runner paths): no hook. When set, the
   * role's `rm` deny patterns are left out of the DevOps settings: the guard judges deletes.
   */
  guardHookCommand?: string;
  /**
   * runner-authority-fixes T2: the local authority's folder (`~/.config/aom-runner`: policy.json, its key, held items,
   * paired browsers). No agent tool reads or writes it (the DevOps engineer's included), and sandboxed shells cannot see it.
   */
  policyDir?: string;
  /**
   * runner-authority-fixes T10: the DevOps engineer's Edit and Write tools are scoped to its scratch, tmp and home plus
   * these folders (the OS temp folders, the allowed paths, and with installs on the toolchain folders). Absent (release
   * prep, unit tests without access): the tools stay unscoped as before.
   */
  devopsWriteRoots?: string[];
}

/** A read-only vault clone of which only the root, everything outside `projects/` and `keep` are readable. */
export interface ScopedVault {
  /** The vault clone (one of `readDirs`). */
  dir: string;
  /** The card's own folder inside it, e.g. `<dir>/projects/a` (it need not exist yet). */
  keep: string;
}

/**
 * The entries of `<vault>/projects/` a shift must not read: every one except the folder on the path to `keep`. Listed when
 * the settings are built, so a project folder created after the shift started is not covered (settings are rebuilt at
 * every shift start). No `projects/` folder: nothing to mask.
 *
 * `strict` (the runner's box, which must fail closed): only a missing `projects/` (or one that is not a folder) means
 * nothing to mask; any other listing error is thrown, and so is a `projects` that is a symbolic link (it would list
 * another folder's entries). Without it every listing error means nothing to mask, as the Claude Code settings expect.
 */
export function vaultSiblingMasks(v: ScopedVault, opts: { strict?: boolean } = {}): string[] {
  const projects = join(resolve(v.dir), 'projects');
  const rel = relative(projects, resolve(v.keep)).split(sep).filter(Boolean);
  const own = rel.length > 0 && rel[0] !== '..' ? rel[0] : undefined;
  let names: string[];
  try {
    if (opts.strict && lstatSync(projects).isSymbolicLink())
      throw new Error(`${projects} is a symbolic link`);
    names = readdirSync(projects);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (!opts.strict || code === 'ENOENT' || code === 'ENOTDIR') return [];
    throw err;
  }
  return names.filter((n) => n !== own).map((n) => join(projects, n));
}

/**
 * Everything of a scoped vault the shift must not read: the other projects' folders and the clone's own git metadata
 * (`<dir>/.git`: its history holds every project, so `git show HEAD:projects/b/...` would undo the mask). Agents never
 * need the vault history: vault writes go through `aom` and the runner syncs the clone outside the sandbox.
 * The single list of hidden paths: the Claude Code settings and the runner's box (`harnessMounts`, `codexFilesystem`) both
 * read it. `strict`: see `vaultSiblingMasks`.
 */
export function scopedVaultHidden(v: ScopedVault, opts: { strict?: boolean } = {}): string[] {
  return [join(resolve(v.dir), '.git'), ...vaultSiblingMasks(v, opts)];
}

/**
 * `sandboxReadEntries` for a scoped vault: the clone opened entry by entry so the masked project folders and the
 * clone's `.git` stay out (allowRead beats denyRead in the sandbox, so allowing the clone whole would re-open them).
 * Secret files stay out as everywhere else. Symbolic links at the root and in `projects/` are left out too: the sandbox
 * binds a link's target, so a link into a masked folder would open it. A folder too large to scan is left closed (fail
 * closed, like `sandboxReadEntries`).
 */
function scopedVaultReadEntries(v: ScopedVault): string[] {
  const root = resolve(v.dir);
  const hidden = new Set(scopedVaultHidden(v));
  const projects = join(root, 'projects');
  const open = (dir: string): string[] => {
    let entries: Array<{ name: string; isDir: boolean; isLink: boolean }>;
    try {
      entries = readdirSync(dir, { withFileTypes: true }).map((e) => ({
        name: e.name,
        isDir: e.isDirectory(),
        isLink: e.isSymbolicLink(),
      }));
    } catch {
      return [];
    }
    return entries.flatMap((e) => {
      const path = join(dir, e.name);
      if (hidden.has(path) || e.isLink) return [];
      if (path === projects && e.isDir) return open(path);
      if (e.isDir) return sandboxReadEntries(path) ?? [];
      return isSecretFileName(e.name) ? [] : [path];
    });
  };
  return open(root);
}

/** What a shift's sandbox is allowed, beyond what its tools imply. */
export interface SandboxProfile {
  /** Runs browsers: Unix sockets are open (see `BROWSER_MASKED`), and the mask below is added. */
  browser: boolean;
  /** Cannot edit and may not commit: the worktree is read-only to its shell. */
  readOnlyWorktree: boolean;
  /** macOS: keeps `allowLocalBinding` (`DARWIN_LOCAL_BINDING_ROLES` / browser roles). Ignored on Linux. Default false. */
  darwinLocalBinding?: boolean;
  /** No network for the shell at all (a reviewer reads a local checkout and needs no host): `allowedDomains` holds only the runner's IPC endpoint (`ipcDomains`). */
  offline?: boolean;
  /**
   * gate-fixes-1 F1b: the role may move its own card branch (the builder): its worktree's own `HEAD` stays writable. Every
   * other role gets that `HEAD` read-only too. The main clone's `HEAD` is read-only for every role in a linked worktree.
   */
  movesBranch?: boolean;
}

/**
 * Hosts a shell may reach: package registries (npm, PyPI, crates, Go, RubyGems, Maven Central, NuGet, Gradle and
 * Google's Maven for Android) and source hosts, enough to install dependencies. Exact hosts only.
 * The single list for every runtime: Claude Code's sandbox and the harness box (`SHELL_DOMAINS`).
 */
export const REGISTRY_DOMAINS = [
  'registry.npmjs.org',
  '*.npmjs.org',
  'registry.yarnpkg.com',
  'pypi.org',
  'files.pythonhosted.org',
  'crates.io',
  'static.crates.io',
  'index.crates.io',
  'proxy.golang.org',
  'sum.golang.org',
  'rubygems.org',
  'index.rubygems.org',
  'repo.maven.apache.org',
  'repo1.maven.org',
  'api.nuget.org',
  '*.nuget.org',
  'plugins.gradle.org',
  'services.gradle.org',
  'dl.google.com',
  'maven.google.com',
  'github.com',
  'codeload.github.com',
  'objects.githubusercontent.com',
];

/** The folders a session is given to work in; no sign-in folder covering one of them is denied. */
function ownDirs(ctx: Pick<ClaudePolicyContext, 'agentDir'>): string[] {
  return [ctx.agentDir];
}

/** Credential stores in the real home that no agent has any business reading (devops/home-secrets.ts). */
export const HOME_SECRETS: readonly string[] = HOME_SECRET_ENTRIES;

/**
 * Every concrete secret path in the real home: globs expanded, folders moved by the runner's own variables, and the
 * owner-chosen account folders in `extra`. Never `join(home, entry)`: a glob entry would match nothing.
 */
export function homeSecretsOf(
  realHome: string,
  extra?: readonly string[],
  own: readonly string[] = [],
): string[] {
  return homeSecretPaths(realHome, {
    env: captureSignInEnv(),
    extra: [...ownerSignInDirs(own), ...(extra ?? [])],
  });
}

/**
 * Browsers (Playwright/Chromium) need `socket(AF_UNIX)`, which the Linux sandbox's seccomp filter blocks entirely
 * (`allowUnixSockets` is ignored on Linux; the only switch is `allowAllUnixSockets`, which on WSL2 also reopens
 * the interop socket that launches Windows binaries). Opening it lets a shell connect to any socket it can reach,
 * so the sockets worth connecting to are hidden instead: a path in `denyRead` is masked and cannot be connected to.
 */
export const BROWSER_MASKED = [
  '/var/run/docker.sock',
  '/run/docker.sock',
  '/run/containerd',
  '/run/podman',
  // container runtimes and sockets that are not the sandboxed process's own (owner standing order: zero known gaps)
  '/run/docker',
  '/run/docker-svc', // a shared daemon of a service user (deps-without-sudo `docker-svc`)
  '/run/crio',
  '/run/buildkit',
  '/run/k3s',
  '/run/libpod',
  '/run/lxd',
  '/run/incus',
  '/run/user', // every user's runtime dir: rootless Docker/Podman sockets, session buses, agents (the own one too)
  '/run/WSL', // WSL2 interop: launches Windows binaries
  '/run/dbus', // system bus
  '/run/systemd',
];

/** Names under /run that belong to a container runtime (any `docker*`, `containerd*`, `podman*`, ...). */
const CONTAINER_RUN =
  /^(docker|containerd|podman|crio|cri-|buildkit|k3s|k0s|libpod|lxd|incus|nerdctl|rootless)/i;

/**
 * The container sockets and runtime dirs present on this machine: `BROWSER_MASKED`, every container-looking entry of `/run`
 * (and `/var/run`), and the real target of each that is a symlink (`/run/docker.sock -> /run/docker-svc/docker.sock`),
 * since a mask on a symlink does not cover what it points at.
 */
export function containerRuntimeMasks(runDirs: string[] = ['/run', '/var/run']): string[] {
  const out = new Set<string>(BROWSER_MASKED);
  for (const d of runDirs) {
    let names: string[] = [];
    try {
      names = readdirSync(d);
    } catch {}
    for (const n of names) if (CONTAINER_RUN.test(n)) out.add(join(d, n));
  }
  for (const p of [...out]) {
    try {
      if (lstatSync(p).isSymbolicLink()) out.add(realpathSync(p));
    } catch {}
  }
  return [...out];
}

/** `/run/user/<uid>` (session bus, keyrings, ssh/gpg agent sockets) and ssh-agent directories in `/tmp`. */
export function browserMask(ctx: Pick<ClaudePolicyContext, 'uid' | 'tmpEntries'>): string[] {
  const uid = ctx.uid ?? process.getuid?.();
  let tmpNames = ctx.tmpEntries;
  if (!tmpNames) {
    try {
      tmpNames = readdirSync('/tmp');
    } catch {
      tmpNames = [];
    }
  }
  return [
    ...containerRuntimeMasks(),
    ...(uid !== undefined ? [`/run/user/${uid}`] : []),
    // ssh-agent: /tmp/ssh-XXXXXX/agent.<pid>; gpg-agent and keyring sockets may sit directly in /tmp too
    ...tmpNames.filter((n) => /^(ssh-|keyring-|gpg-|\.?dbus-)/.test(n)).map((n) => join('/tmp', n)),
  ];
}

/** The runner's own state: nothing in it is for an agent (its own sandbox and worktree are carved out below). */
export const RUNNER_PRIVATE = [
  'config.json',
  'outbox',
  'outbound',
  'active-shifts',
  'vaults.json',
  'status.json',
  'logs',
  'mock-state',
  'secrets',
  'keys',
  'session-env',
  // runner-authority-fixes: toolchains the DevOps engineer registered, and the runner's card branch and conflict records
  'toolchains.json',
  'card-branches.json',
  'conflicts.json',
  // the runner's own recorded moves of card branches (a read-only shift's guard accepts only these)
  'branch-moves.json',
  // quiet-approvals R2: the exact DevOps jobs approved on this computer
  'approved-requests.json',
  // D1: the runner's private merge repositories (one bare repository per clone)
  'merge',
  // the build stamps of card worktrees built for E2E (a tester must not forge one)
  'worktree-builds',
];

/**
 * Claude Code tools that reach outside the shift: other sessions on this machine, remote triggers, schedules and
 * notifications. In dontAsk mode a tool that needs no approval still runs, so these are denied by name.
 */
export const SESSION_TOOLS_DENIED = [
  'ListAgents',
  'SendMessage',
  'RemoteTrigger',
  'CronCreate',
  'CronDelete',
  'CronList',
  'ScheduleWakeup',
  'PushNotification',
  'EnterWorktree',
  'ExitWorktree',
];

/**
 * Claude Code tools no session of the runner uses: over 10,324 sessions Workflow was never called and ReportFindings 9
 * times, yet their definitions cost about 8,300 and 900 tokens of every session's context. A bare-name deny removes a
 * tool from the model's context; an older Claude Code that does not know a name only warns at start. A cost rule, not a
 * safety rule (those are SESSION_TOOLS_DENIED).
 */
export const UNUSED_TOOLS_DENIED = ['Workflow', 'ReportFindings'];

/**
 * The stash list is shared by every worktree of a clone, and repository hygiene keeps the user's saved work there: an
 * agent may stash and `git stash apply` its own changes, but never drop, pop or clear an entry.
 */
export const STASH_REMOVING_DENIED = [
  'Bash(git stash drop:*)',
  'Bash(git stash pop:*)',
  'Bash(git stash clear:*)',
];

/**
 * `Bash(git push:*)` is a prefix rule, so `git -C <dir> push` and `git -c k=v push` would slip past it. Claude Code rules
 * accept `*` anywhere in a pattern, so the global-option forms are denied too. (Compound commands such as
 * `cd x && git push` are split by Claude Code and each part is matched.) The real guard is the sandbox: it holds no
 * git credentials, and the runner never hands an agent a push (backlog #61).
 */
export const GIT_PUSH_DENIED = [
  'Bash(git push:*)',
  'Bash(git -C * push)',
  'Bash(git -C * push *)',
  'Bash(git -c * push)',
  'Bash(git -c * push *)',
];

const ALWAYS_DENIED = [
  ...SESSION_TOOLS_DENIED,
  ...UNUSED_TOOLS_DENIED,
  ...GIT_PUSH_DENIED,
  'Bash(git reset --hard:*)',
  ...STASH_REMOVING_DENIED,
];

/**
 * G-Q12: rebase, checkout and switch were denied for every role. The builder may now run them to
 * reconcile their card branch: the worktree is the only repository they can write to (the sandbox and the Edit denies
 * keep every other path read-only), so this can only move their own branch. Other roles keep the deny.
 */
export const BRANCH_MOVING_DENIED = ['Bash(git rebase:*)', 'Bash(git checkout:*)', 'Bash(git switch:*)'];

/** gate-fixes-1 F1b: the git verbs every Claude role is denied in all their written forms (push, reset --hard, stash). */
export const GIT_ALWAYS_VERBS = [
  'push',
  'reset --hard',
  'stash drop',
  'stash pop',
  'stash clear',
  // gate-fixes-2 S7: no ref surgery and no packing (the fence binds the loose ref files)
  'update-ref',
  'pack-refs',
] as const;
/** gate-fixes-1 F1b: the branch-moving verbs, denied in all their forms to every role but the builder and the inner box. */
export const GIT_BRANCH_VERBS = ['checkout', 'switch', 'rebase', 'symbolic-ref'] as const;

/**
 * gate-fixes-1 F1b: the wildcard deny forms of git verbs (Claude Code rules only; the bare constants above stay as they are
 * for Codex and the denied-shell list). `Bash(git push:*)` is a prefix rule, so a global option (`git -C d push`,
 * `git --git-dir=d push`), an environment assignment (`GIT_DIR=d git push`), an absolute path (`/usr/bin/git push`), an
 * alias (`git -c alias.p=push p`, a persistent alias or include) or the exec-path binary (`git-push`) slips past it. These
 * forms close the ones a rule can name; wrappers, `bash -c` and scripts cannot be listed: the OS fence (read-only HEAD
 * files, no credentials) is the protection. Over-match is accepted (`git -C d commit -m "push"` is refused).
 */
export function gitDenyForms(verbs: readonly string[]): string[] {
  const out: string[] = [];
  for (const v of verbs) {
    out.push(
      `Bash(git -* ${v})`,
      `Bash(git -* ${v} *)`,
      `Bash(*=* git ${v})`,
      `Bash(*=* git ${v} *)`,
      `Bash(*=* git -* ${v} *)`,
      `Bash(*/git ${v})`,
      `Bash(*/git ${v} *)`,
      `Bash(*/git -* ${v} *)`,
      `Bash(*git-${v}*)`,
    );
    // GWP-358: the plain prefix rule for every verb (`git update-ref`, `git pack-refs` had none). `git symbolic-ref` is
    // over-matched in its read form too (`git branch --show-current` reads it)
    out.push(`Bash(git ${v}:*)`);
  }
  out.push(
    'Bash(git -*alias.*)',
    'Bash(git *config *alias.*)',
    'Bash(git *config *include*)',
    'Bash(*GIT_CONFIG_KEY*)',
    'Bash(*GIT_CONFIG_PARAMETERS*)',
    'Bash(*GIT_CONFIG_GLOBAL=*)',
  );
  return [...new Set(out)];
}

/** `git push*` -> `Bash(git push:*)`, `rm -rf /*` -> `Bash(rm -rf /*)`. */
export function shellDeny(pattern: string): string {
  const p = pattern.trim();
  if (p.endsWith(' *')) return `Bash(${p.slice(0, -2)}:*)`;
  if (p.endsWith('*') && !p.endsWith('/*')) return `Bash(${p.slice(0, -1).trimEnd()}:*)`;
  return `Bash(${p})`;
}

/** A denied shell pattern whose command is `rm` (`rm -rf /*`). Not `rmdir`, not `rm*`. */
function isRmPattern(pattern: string): boolean {
  return pattern.trim().split(/\s+/)[0] === 'rm';
}

/** `/abs/path` -> `//abs/path` (the absolute-path anchor of permission rules). */
export const ruleAbs = (p: string): string => `/${resolve(p)}`;

/** A role glob (relative to the worktree) as an absolute `Edit(...)` rule. */
export function editRule(cwd: string, glob: string): string {
  const g = glob.replace(/^\.?\//, '');
  return `Edit(${ruleAbs(join(cwd, g))})`;
}

/**
 * The server tools a boxed session's model route admits: `web_search` only where the session's own settings allow
 * WebSearch and do not deny it, so the route and the CLI agree.
 */
export function serverToolsFor(settings: Pick<ClaudeSettings, 'permissions'>): 'none' | 'web_search' {
  const p = settings.permissions;
  return p.allow.includes('WebSearch') && !p.deny.includes('WebSearch') ? 'web_search' : 'none';
}

export interface ClaudeSettings {
  permissions: {
    allow: string[];
    deny: string[];
    defaultMode: 'dontAsk';
    /** Absent for the workstation's DevOps engineer, which reads anywhere. */
    blockReadsOutsideWorkingDirectories?: true;
    /** A session in the runner's agent box instead (`agentBoxPermissions`): only the file tools are fenced. */
    blockFileToolReadsOutsideWorkingDirectories?: true;
    additionalDirectories: string[];
  };
  sandbox?: {
    enabled: true;
    failIfUnavailable: boolean;
    allowUnsandboxedCommands: false;
    autoAllowBashIfSandboxed: true;
    filesystem: { allowWrite: string[]; denyWrite: string[]; denyRead: string[]; allowRead: string[] };
    excludedCommands: string[];
    network: {
      allowedDomains: string[];
      strictAllowlist: true;
      allowUnixSockets: string[];
      /** Browser roles only (Linux seccomp blocks every AF_UNIX socket otherwise). */
      allowAllUnixSockets?: true;
      allowLocalBinding: boolean;
    };
  };
  /** The DevOps engineer's guard (a PreToolUse hook on Bash); no other role has hooks. */
  hooks?: {
    PreToolUse: Array<{
      matcher: string;
      hooks: Array<{ type: 'command'; command: string; timeout: number }>;
    }>;
    /** R3c: the end of a native subagent's call takes its time-limit marker away. */
    PostToolUse?: Array<{
      matcher: string;
      hooks: Array<{ type: 'command'; command: string; timeout: number }>;
    }>;
  };
  includeCoAuthoredBy: false;
  /** Claude Code's newer switch: no "Co-Authored-By" trailer and no "Generated with" line in commits and pull requests. */
  attribution: { commit: ''; pr: '' };
}

function sandboxBlock(
  tools: Set<string>,
  ctx: ClaudePolicyContext,
  agentHome: string,
  scratch: string,
  tmp: string,
  profile: SandboxProfile = { browser: false, readOnlyWorktree: false },
  /** Exact `host:port` entries of the project's local test services (empty: the settings are exactly as before). */
  testDomains: string[] = [],
): ClaudeSettings['sandbox'] {
  if (ctx.mode === 'off') return undefined;
  const runnerPrivate = RUNNER_PRIVATE.map((p) => join(ctx.runnerRoot, p));
  const shell = tools.has('shell') || tools.has('bash');
  // A role that cannot edit and may not commit gets a read-only worktree; its scratch, tmp and home stay writable.
  // (When its cwd is its own scratch dir there is no worktree to protect.)
  const worktreeLocked = profile.readOnlyWorktree && !inside(ctx.cwd, ctx.agentDir);
  const denyRead = [
    // the whole data dir: config.json (runner token, Jira/provider credentials), the outbox, every other agent's
    // sandbox and every other card's worktree; the agent's own areas are re-opened below.
    // Exception: a read-only worktree is masked entry by entry, leaving only the path down to it open (a mask over a
    // parent of the worktree also hides the worktree's own folder from the shell's view of its siblings). NOTE this does
    // NOT cause "bwrap: Can't create file <worktree>/.gitconfig: Read-only file system"; that comes from Claude Code
    // mounting its protected dotfile names over a read-only cwd, handled by sandbox-placeholders.ts.
    ...(worktreeLocked && inside(ctx.cwd, ctx.runnerRoot)
      ? denyAround(ctx.runnerRoot, ctx.cwd)
      : [ctx.runnerRoot]),
    ...(ctx.otherAgentTmps ?? []),
    ...homeSecretsOf(ctx.realHome, undefined, ownDirs(ctx)),
    ...(ctx.accountDirs ?? []),
    ...(ctx.policyDir ? [ctx.policyDir] : []),
    ...(profile.browser ? browserMask(ctx) : []),
  ];
  const readDirs = ctx.readDirs ?? [];
  const scoped = ctx.scopedVaults ?? [];
  const scopeOf = (d: string) => scoped.find((v) => resolve(v.dir) === resolve(d));
  // A read-only folder is opened to the shell entry by entry so its secret files stay out (allowRead beats denyRead);
  // a scoped vault also leaves out the other projects' folders.
  const readEntries = readDirs.flatMap((d) => {
    const v = scopeOf(d);
    return v ? scopedVaultReadEntries(v) : (sandboxReadEntries(d) ?? []);
  });
  // the other projects' folders and the git metadata of a scoped vault, named too (already outside every allowRead entry)
  denyRead.push(
    ...readDirs.flatMap((d) => {
      const v = scopeOf(d);
      return v ? scopedVaultHidden(v) : [];
    }),
  );
  return {
    enabled: true,
    failIfUnavailable: ctx.mode === 'required',
    allowUnsandboxedCommands: false,
    autoAllowBashIfSandboxed: true,
    filesystem: {
      allowWrite: [
        agentHome,
        scratch,
        tmp,
        // gate-fixes-2 B1: only this worktree's admin dir, objects, refs and logs, and only for a role that may commit
        ...(profile.readOnlyWorktree ? [] : gitWriteScope(ctx.cwd, ctx.gitDirs)),
        ...(ctx.sharedCacheDir ? [ctx.sharedCacheDir] : []),
        ...(ctx.dotnetShmDir ? [ctx.dotnetShmDir] : []),
        ...(ctx.pnpmLockDirs ?? []),
      ],
      // never the repository's hooks or config (they run outside the sandbox when the user next uses git), the
      // vault, or the runner's private state
      denyWrite: [
        ...ctx.gitDirs.flatMap((g) => [join(g, 'hooks'), join(g, 'config')]),
        // the other cards' worktree admin dirs: NOT listed (gate-fixes-6 Rework 1). Claude Code (2.1.332) keeps
        // `<common>/worktrees` read-only apart from this card's own admin dir by itself (real-sandbox test
        // gate-fixes-6-git-common-real), and a listed one that another card's cleanup removed during the session made
        // every Bash call fail ("bwrap: Can't create file at .../worktrees/<card>: Read-only file system").
        // the pointers and the configuration git reads when the runner (or the owner) next runs it in this worktree: the
        // `.git` file and the worktree's admin entries `commondir`, `gitdir`, `config`, `config.worktree`, `hooks`
        // (security review, finding 9)
        ...protectedGitPaths(ctx.cwd),
        // gate-fixes-1 F1b (the OS fence behind the git deny rules): the HEAD files a branch switch writes
        ...headFence(ctx.cwd, profile.movesBranch === true),
        // gate-fixes-2 S7: packed-refs, remote-tracking refs, tags, replace refs, the runner's refs and the other branches.
        // On Linux the other branches are left to the main-clone shield (one bind for the session): Claude Code builds a
        // new bubblewrap per Bash call from this list, and a branch deleted during the session would be re-created on
        // the host as an empty read-only mount point, which breaks every fetch (GWP-480). macOS Seatbelt makes no mount
        // points, so it keeps the whole fence.
        ...(ctx.gitDirs.length
          ? (ctx.platform ?? process.platform) === 'darwin'
            ? refFence(ctx.cwd)
            : stableRefFence(ctx.cwd)
          : []),
        // gate-fixes-6 R5: every other top-level entry of the shared git dir (Claude Code makes all of it writable)
        ...commonDirFence(ctx.cwd, ctx.gitDirs, !profile.readOnlyWorktree),
        ...ctx.addDirs,
        ...readDirs,
        ...runnerPrivate,
        ...(worktreeLocked ? [ctx.cwd] : []),
      ],
      denyRead,
      // Never a directory that holds a writable path (the agent's own dir holds home, scratch and tmp): bubblewrap
      // re-opens an allowed read as read-only over the writable binds beneath it, and every Bash call then fails
      // on its first write. Home, scratch and tmp are readable anyway; the Claude config dir stays hidden.
      allowRead: [
        ctx.cwd,
        ...ctx.addDirs,
        ...readEntries,
        ...ctx.aomReadPaths,
        ...(ctx.toolchainReadPaths ?? []),
        ...(ctx.nugetFallbackDir ? [ctx.nugetFallbackDir] : []),
        // the session's own env file (the shift variables the subprocess scrub removes); holds no writable path
        ...(ctx.sessionEnvDir ? [ctx.sessionEnvDir] : []),
      ],
    },
    // On Linux the sandbox blocks creating any Unix socket (seccomp cannot filter by path), so the `aom` CLI cannot
    // reach the runner's IPC socket from inside it. Without the credential scrub it runs outside the sandbox through this
    // list; WITH the scrub (the 1.10.0 default) Claude Code 2.1.330 sandboxes every Bash call and ignores the list, and
    // `aom` reaches the loopback endpoint through the sandbox's proxy instead (`ipcDomains` in `network.allowedDomains`).
    // Patterns use Bash(...) rule syntax: a bare word matches only the command with no arguments, so `aom *` is
    // needed for `aom handoff ...`; the shim's absolute path is covered too.
    excludedCommands: aomExcluded(ctx.aomReadPaths),
    network: {
      // Bash only: WebFetch/WebSearch are governed by the permission rules ('web' tool), not by this list.
      allowedDomains:
        shell && !profile.offline
          ? [...REGISTRY_DOMAINS, ...(ctx.extraAllowedDomains ?? []), ...testDomains, ...ipcDomains(ctx)]
          : ipcDomains(ctx),
      strictAllowlist: true,
      allowUnixSockets: ctx.ipcSocket ? [ctx.ipcSocket] : [],
      ...(profile.browser ? { allowAllUnixSockets: true as const } : {}),
      // Linux/WSL2: unchanged (each Bash call has a private network namespace, so the key has no effect there).
      // macOS: only the allow-listed roles (see DARWIN_LOCAL_BINDING_ROLES); Seatbelt opens every localhost port with it.
      allowLocalBinding:
        shell && ((ctx.platform ?? process.platform) !== 'darwin' || profile.darwinLocalBinding === true),
    },
  };
}

/**
 * Everything under `root` that must stay unreadable except the path leading down to `keep`: at every level of the
 * chain the siblings of the next step are listed (the entries of `root` itself, then the other projects' worktree
 * folders, then the other cards' worktrees). The folder `keep` is not masked, nor is anything above it. A sibling
 * created after the shift started is not covered (rare: worktrees are made before their shift begins).
 */
export function denyAround(root: string, keep: string): string[] {
  const parts = relative(root, keep).split(sep).filter(Boolean);
  const out: string[] = [];
  let dir = root;
  try {
    for (const next of parts) {
      for (const e of readdirSync(dir)) if (e !== next) out.push(join(dir, e));
      dir = join(dir, next);
    }
  } catch {
    return [root]; // cannot list it: mask everything (the safe direction)
  }
  return out;
}

/** A role that cannot edit and may not commit: its worktree is read-only. */
export const isReadOnlyWorktreeRole = (p: Pick<AgentPermissions, 'allowedTools' | 'mayCommit'>): boolean =>
  !p.allowedTools.includes('edit') && !p.mayCommit;

/** The line a read-only worktree role's instructions get, so a refused write is not taken for an environment fault. */
export const READ_ONLY_WORKTREE_NOTE =
  'Your working folder is read-only in this role. A "Read-only file system" error from a write there (files, git add, git commit) is by design, not an environment fault: do not ask DevOps to fix it.';

const realOr = (p: string): string => {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
};

/**
 * Read-only folders that hold the shift's working folder or one of its git dirs (the card's own main clone, opened
 * through the organization folder or a reference repository). Claude Code binds every denyWrite after every allowWrite,
 * so such a folder in denyWrite would cover the writable git dir beneath it (GWP-86). It is split off: no --add-dir, no
 * additionalDirectories, no allowRead, no denyWrite, no Edit deny; only its secret-file Read denies stay.
 */
export function splitOwnRepository(
  readDirs: string[],
  cwd: string,
  gitDirs: string[],
): { readDirs: string[]; ownRepoDirs: string[] } {
  const targets = [cwd, ...gitDirs].map(realOr);
  const own = (d: string): boolean => {
    const r = realOr(d);
    return targets.some((t) => inside(t, r));
  };
  return { readDirs: readDirs.filter((d) => !own(d)), ownRepoDirs: readDirs.filter(own) };
}

/**
 * gate-fixes-1 F1b: the HEAD files of a linked worktree that a branch switch writes, for `denyWrite`. `<common>/HEAD` (the
 * main clone's checkout, which a linked worktree never writes) for every role; `<admin>/HEAD` (this card's own checkout)
 * also, unless the role moves its own branch. Commits, amends, stash, fast-forward merges and `reset --soft` still work
 * with both read-only (probe P1): they write the branch ref, never HEAD. Not a linked worktree: nothing.
 */
export function headFence(cwd: string, movesBranch: boolean): string[] {
  const admin = gitAdminDirOf(cwd);
  if (!admin || !/[\\/]worktrees[\\/][^\\/]+$/.test(admin)) return [];
  const common = resolve(admin, '..', '..');
  return [join(common, 'HEAD'), ...(movesBranch ? [] : [join(admin, 'HEAD')])];
}

/**
 * Diagnostic only: `denyWrite` entries that are a strict ancestor of an `allowWrite` entry or of the working folder, or
 * equal to an `allowWrite` entry.
 * Claude Code binds those after the allows, so they hide the writable path (GWP-86). Never used to drop denies.
 */
export function shadowedWrites(fs: { allowWrite: string[]; denyWrite: string[] }, cwd: string): string[] {
  const targets = [...fs.allowWrite, cwd];
  return fs.denyWrite.filter(
    (d) =>
      targets.some((t) => resolve(t) !== resolve(d) && inside(resolve(t), resolve(d))) ||
      // gate-fixes-1 F4: a deny EQUAL to an allow hides it just the same (deny is bound last); the working folder of a
      // read-only role is denied on purpose, so only the allow entries count here
      fs.allowWrite.some((a) => resolve(a) === resolve(d)),
  );
}

/** `aom`, `aom *` and the same for the shim's absolute path in the runner's bin dir. */
/**
 * The runner's own IPC endpoint as a sandbox network entry (`127.0.0.1:<port>`), or nothing. Only an `http://` URL on a
 * loopback literal with an explicit port qualifies, so no other value can ever widen the allowlist. The endpoint takes
 * nothing but a live shift token; it is the same runner the allowed Unix socket leads to.
 */
export function ipcDomains(ctx: Pick<ClaudePolicyContext, 'ipcUrl'>): string[] {
  const m = /^http:\/\/(127\.0\.0\.1|\[::1\]):([1-9][0-9]{0,4})\/?$/.exec(ctx.ipcUrl ?? '');
  if (!m || Number(m[2]) > 65535) return [];
  return [`${m[1]}:${m[2]}`];
}

export function aomExcluded(aomReadPaths: string[]): string[] {
  const out = ['aom', 'aom *'];
  const bin = aomReadPaths[0];
  if (bin) out.push(join(bin, 'aom'), `${join(bin, 'aom')} *`);
  return out;
}

/** Rules every session gets: private runner state, credentials and the session's own settings are off limits. */
function commonDenies(ctx: ClaudePolicyContext, configDir: string): string[] {
  return [
    ...RUNNER_PRIVATE.map((p) => `Read(${ruleAbs(join(ctx.runnerRoot, p))}/**)`),
    ...RUNNER_PRIVATE.map((p) => `Read(${ruleAbs(join(ctx.runnerRoot, p))})`),
    ...homeSecretsOf(ctx.realHome, undefined, ownDirs(ctx)).flatMap((p) => [
      `Read(${ruleAbs(p)}/**)`,
      `Read(${ruleAbs(p)})`,
    ]),
    // a folder made after the session started (a new account folder) is caught by the glob rules
    ...homeSecretGlobs(ctx.realHome).flatMap((g) => g.rules.map((r) => `Read(${ruleAbs(r)})`)),
    ...(ctx.accountDirs ?? []).flatMap((d) => [`Read(${ruleAbs(d)}/**)`, `Read(${ruleAbs(d)})`]),
    `Edit(${ruleAbs(configDir)}/**)`,
    ...ctx.addDirs.map((d) => `Edit(${ruleAbs(d)}/**)`),
    ...readOnlyDenies(ctx),
  ];
}

/** Read-only folders: no Edit or Write there (a deny wins over every allow), and no secret file is readable. */
function readOnlyDenies(
  ctx: Pick<ClaudePolicyContext, 'readDirs' | 'ownRepoDirs' | 'scopedVaults'>,
): string[] {
  const dirs = ctx.readDirs ?? [];
  const scoped = (ctx.scopedVaults ?? []).filter((v) => dirs.some((d) => resolve(d) === resolve(v.dir)));
  return [
    ...dirs.flatMap((d) => [`Edit(${ruleAbs(d)}/**)`, `Edit(${ruleAbs(d)})`]),
    ...secretReadDenies([...dirs, ...(ctx.ownRepoDirs ?? [])]),
    // a scoped vault: the other projects' folders and its git metadata are not readable (Read, Grep and Glob)
    ...scoped
      .flatMap((v) => scopedVaultHidden(v))
      .flatMap((p) => [`Read(${ruleAbs(p)}/**)`, `Read(${ruleAbs(p)})`]),
  ];
}

/**
 * The model's only deploy action is to ASK Guildwise (`aom deploy run <env>`, docs/design/ceo-front-door.md 9.6): a local
 * call that carries no credential and runs no deploy command, so a permission classifier never sees a production write.
 * Allowed by NAME in every profile that may deploy (the CEO's restricted and owner profiles, DevOps), so the narrow rule
 * holds even where a broader one is later tightened. The server, not this rule, decides whether a deploy happens.
 */
export const DEPLOY_ASK_ALLOW: readonly string[] = ['Bash(aom deploy run:*)', 'Bash(aom deploy status:*)'];

/** The built-in tester always runs browsers (agents hired before the flag existed carry none); custom roles opt in. */
export const runsBrowsers = (p: Pick<AgentPermissions, 'browser'>, roleKey?: string): boolean =>
  p.browser === true || roleKey === 'tester';

/**
 * macOS only. Under Seatbelt, `allowLocalBinding` opens BOTH listening on a port and connecting to ANY localhost port
 * (the runner's IPC TCP endpoint, databases, debuggers, the Docker API, ...); the two cannot be split. On Linux/WSL2 the
 * key has no effect (each Bash call has a private network namespace), so it stays as it always was there.
 * On macOS only these roles keep it, each because it runs the project's tests or the app itself:
 */
export const DARWIN_LOCAL_BINDING_ROLES: ReadonlyMap<string, string> = new Map([
  // Many unit test suites start a server on 127.0.0.1 and connect to it (listen(0), supertest, mock servers).
  ['builder', 'runs the unit tests it writes, which start and connect to loopback servers'],
  // macOS has no aom-env forwarder or test-service opening, so a direct loopback connection is its only route.
  ['tester', 'runs suites and browsers against the app under test on localhost'],
]);
// A custom role with `browser: true` (runsBrowsers, an owner-granted permission) keeps it for the tester's reason.
// Not the reviewer: it never builds or runs tests and reads untrusted diffs, so it gets no loopback reach (like pre_reviewer).

/** Whether a shift of this role keeps local binding on macOS. Never a mention: a comment does not run the suite. */
export const keepsLocalBindingOnDarwin = (p: Pick<AgentPermissions, 'browser'>, roleKey?: string): boolean =>
  roleKey !== 'mention' && (runsBrowsers(p, roleKey) || DARWIN_LOCAL_BINDING_ROLES.has(roleKey ?? ''));

/**
 * The workstation's DevOps engineer (`AgentRuntimeSpec.isDevops`, built-in role `devops`) runs OUTSIDE the agent
 * sandbox by design: it deploys to the local Docker stack (docker.sock), reaches remote hosts (ssh, scp, docker
 * contexts), installs tools and uses sudo, none of which bubblewrap allows. It acts with the user's own privileges.
 * What stays denied: the runner's private files, the agent's own Claude config and the user's Claude login. Whether a
 * given action is within its granted access is guidance in its prompt plus `aom devops-approval`, not enforced here.
 * Everything else about the DevOps agent is decided by this one flag, so the other roles' settings do not change.
 */
/** `Read(...)` rules for the places a scan must not see (the Bash guard has the same list for shell commands). */
export function scanSecretReadDenies(home: string): string[] {
  const dirs = ['.ssh', '.aws', '.azure', '.kube', '.gnupg', '.docker', '.config/gcloud', '.config/gh'];
  const files = ['.netrc', '.npmrc', '.pypirc', '.git-credentials', '.pgpass'];
  return [
    ...dirs.flatMap((d) => [`Read(${ruleAbs(join(home, d))}/**)`, `Read(${ruleAbs(join(home, d))})`]),
    ...files.map((f) => `Read(${ruleAbs(join(home, f))})`),
    'Read(**/.env)',
    'Read(**/.env.*)',
    'Read(**/*.pem)',
    'Read(**/id_rsa*)',
    'Read(**/id_ed25519*)',
    'Read(**/secret.env)',
  ];
}

/** Windows user folders mounted into WSL2 (`/mnt/c/Users`): the Windows side's credentials and browsers' stores. */
export function windowsUserDirs(mnt = '/mnt'): string[] {
  try {
    return readdirSync(mnt)
      .map((d) => join(mnt, d, 'Users'))
      .filter((p) => existsSync(p));
  } catch {
    return [];
  }
}

/**
 * A "Scan with DevOps" shift runs inside the OS sandbox (bubblewrap), unlike the rest of the DevOps engineer's work
 * (docs/design/deploy-run-ux-design.md section 14, v2 review). The checkouts of the project are read-only and their settings files
 * (`.env*`, keys) are left out of what the shell can see (`sandboxReadEntries`); the scratch folder is the only place it
 * writes; the credential folders of the real home, the runner's private folders, the Windows user folders and the Docker
 * sockets are masked; and the shell has NO network (the model itself talks to the Anthropic API outside the sandbox). The
 * `aom` command is excluded from the sandbox as in every sandboxed role (it only talks to the runner). The guard hook stays on
 * as a second layer. Never "best effort": the caller refuses the scan when bubblewrap is missing.
 */
export function scanSandboxBlock(
  ctx: ClaudePolicyContext,
  paths: { home: string; scratch: string; tmp: string },
): NonNullable<ClaudeSettings['sandbox']> {
  const base = sandboxBlock(
    new Set(['shell']),
    {
      ...ctx,
      mode: 'required',
      extraAllowedDomains: [],
      // the clones are opened entry by entry (settings files left out), never whole as an `--add-dir` would be
      addDirs: [],
      readDirs: [...new Set([...(ctx.readDirs ?? []), ...ctx.addDirs])],
    },
    paths.home,
    paths.scratch,
    paths.tmp,
    { browser: false, readOnlyWorktree: false },
  ) as NonNullable<ClaudeSettings['sandbox']>;
  base.failIfUnavailable = true;
  base.filesystem.allowWrite = [paths.home, paths.scratch, paths.tmp];
  // An allowlist: the whole real home is unreadable (credentials, `~/.config`, browser profiles, shell history, other
  // projects, the Windows user folders), and only what the scan needs is opened again, read-only: the scratch folder, the
  // runner's `aom` shim, the toolchain, and each clone. A secret file inside a clone is masked by path (bubblewrap
  // binds /dev/null over it), wherever it is, including `build/` and `dist/`.
  const clones = [...new Set([...(ctx.readDirs ?? []), ...ctx.addDirs])].map((d) => resolve(d));
  const masks = clones.map((d) => ({ dir: d, masks: scanMasksFor(d) }));
  // an allowed path beats a mask on the very same path, so a masked top-level entry is not offered
  const masked = new Set(masks.flatMap((m) => [...(m.masks?.files ?? []), ...(m.masks?.dirs ?? [])]));
  base.filesystem.denyRead = [
    ...new Set([
      ctx.realHome,
      ctx.runnerRoot,
      ...(ctx.otherAgentTmps ?? []),
      ...(ctx.accountDirs ?? []),
      ...homeSecretsOf(ctx.realHome, undefined, ownDirs(ctx)),
      '/var/run/docker.sock',
      '/run/docker.sock',
      '/run/containerd',
      '/run/podman',
      '/run/WSL', // WSL2 interop: launches Windows binaries
      ...windowsUserDirs(),
      ...(ctx.uid !== undefined || process.getuid ? [`/run/user/${ctx.uid ?? process.getuid?.()}`] : []),
      ...masks.flatMap((m) => [...(m.masks?.files ?? []), ...(m.masks?.dirs ?? [])]),
    ]),
  ];
  base.filesystem.allowRead = [
    ...new Set([
      paths.scratch,
      ...ctx.aomReadPaths,
      ...(ctx.toolchainReadPaths ?? []),
      ...(ctx.sessionEnvDir ? [ctx.sessionEnvDir] : []),
      // a clone too large to check is not opened at all
      ...masks
        .filter((m) => m.masks !== null)
        .flatMap((m) => scanCloneEntries(m.dir))
        .filter((e) => !masked.has(e)),
    ]),
  ];
  base.network = {
    allowedDomains: ipcDomains(ctx),
    strictAllowlist: true,
    allowUnixSockets: ctx.ipcSocket ? [ctx.ipcSocket] : [],
    allowLocalBinding: false,
  };
  return base;
}

/** T2: every tool rule that keeps an agent out of the local authority's folder. */
export function policyDirDenies(dir: string): string[] {
  const abs = ruleAbs(dir);
  return [
    `Read(${abs})`,
    `Read(${abs}/**)`,
    `Edit(${abs})`,
    `Edit(${abs}/**)`,
    `Write(${abs})`,
    `Write(${abs}/**)`,
  ];
}

function buildDevopsSettings(
  p: AgentPermissions,
  ctx: ClaudePolicyContext,
  paths: { home: string; configDir: string; scratch: string; tmp: string },
): ClaudeSettings {
  const claudeLogin = [
    ...['.claude', '.claude.json'].map((f) => ruleAbs(join(ctx.realHome, f))),
    ...(ctx.accountDirs ?? []).map((d) => ruleAbs(d)),
  ];
  const deny = [
    ...SESSION_TOOLS_DENIED,
    ...UNUSED_TOOLS_DENIED,
    // git push is allowed (owner decision): it keeps the vaults in sync across workstations with the user's git
    // credentials. Creating a new repository still goes through `aom repo create`.
    // With the guard attached, deletes are the guard's to judge (deleteRoots). A `Bash(rm -rf /*)` deny matches every
    // absolute-path `rm -rf` (`*` is a wildcard), /tmp included, and a deny beats the guard's allow.
    ...p.deniedShellPatterns.filter((s) => !(ctx.guardHookCommand && isRmPattern(s))).map(shellDeny),
    ...RUNNER_PRIVATE.flatMap((f) => {
      const abs = ruleAbs(join(ctx.runnerRoot, f));
      return [`Read(${abs}/**)`, `Read(${abs})`, `Edit(${abs}/**)`, `Edit(${abs})`];
    }),
    ...claudeLogin.flatMap((a) => [`Read(${a}/**)`, `Read(${a})`]),
    `Edit(${ruleAbs(paths.configDir)}/**)`,
    ...ctx.addDirs.map((d) => `Edit(${ruleAbs(d)}/**)`),
    // uat-runner-fixes-3 finding 2: the card worktrees are never the DevOps engineer's to edit, whatever it is asked
    `Edit(${ruleAbs(join(ctx.runnerRoot, 'worktrees'))}/**)`,
    // T2: the local approval settings are never the DevOps engineer's to read or change (its shell: the guard's policyFence)
    ...(ctx.policyDir ? policyDirDenies(ctx.policyDir) : []),
  ];
  return {
    permissions: {
      allow: [
        'Bash',
        'Read',
        'Glob',
        'Grep',
        // a scan writes only its proposal, in the scratch folder. Claude Code (2.1.322, dontAsk) does not let a bare
        // `Edit` allow cover the Write tool; path-scoped Edit(...) rules do, so only this bare rule needs the explicit
        // names. The denies below still win over it.
        ...(ctx.readOnlyScan
          ? [`Edit(${ruleAbs(paths.scratch)}/**)`, `Write(${ruleAbs(paths.scratch)}/**)`]
          : ctx.devopsWriteRoots
            ? [paths.scratch, paths.tmp, paths.home, ...ctx.devopsWriteRoots].flatMap((d) => [
                `Edit(${ruleAbs(d)}/**)`,
                `Write(${ruleAbs(d)}/**)`,
                `NotebookEdit(${ruleAbs(d)}/**)`,
              ])
            : ['Edit', 'Write', 'NotebookEdit']),
        // a read-only scan has no web: nothing to send a secret to
        ...(ctx.readOnlyScan ? [] : ['WebFetch', 'WebSearch']),
        ...DEPLOY_ASK_ALLOW,
      ],
      deny: [
        ...new Set([
          ...deny,
          ...(ctx.readOnlyScan
            ? ['NotebookEdit', 'WebFetch', 'WebSearch', ...scanSecretReadDenies(ctx.realHome)]
            : []),
        ]),
      ],
      defaultMode: 'dontAsk',
      additionalDirectories: [paths.scratch],
    },
    ...(ctx.readOnlyScan ? { sandbox: scanSandboxBlock(ctx, paths) } : {}),
    ...(ctx.guardHookCommand
      ? {
          hooks: {
            PreToolUse: [
              {
                matcher: 'Bash',
                hooks: [{ type: 'command' as const, command: ctx.guardHookCommand, timeout: 20 }],
              },
            ],
          },
        }
      : {}),
    includeCoAuthoredBy: false,
    attribution: { commit: '', pr: '' },
  };
}

export function buildShiftSettings(
  p: AgentPermissions,
  ctx: ClaudePolicyContext,
  paths: { home: string; configDir: string; scratch: string; tmp: string },
  roleKey?: string,
  isDevops = false,
  /** Sandbox profile additions the caller decides (a reviewer run: `offline`). Absent: exactly as before. */
  profileExtra: Pick<SandboxProfile, 'offline'> = {},
): ClaudeSettings {
  if (isDevops) return buildDevopsSettings(p, ctx, paths);
  if (roleKey === 'ceo') return buildCeoSettings(ctx, paths);
  const tools = new Set(p.allowedTools);
  const allow: string[] = [];
  // gate-fixes-1 F1b: the inner DevOps box creates the `conflict/*` branch in its scratch clone (its only writable
  // repository; the runner reads it through upload-pack), so it moves branches like the builder
  const movesBranch = roleKey === 'builder' || roleKey === 'devops-box';
  const deny: string[] = [
    ...ALWAYS_DENIED,
    ...(movesBranch ? [] : BRANCH_MOVING_DENIED),
    ...gitDenyForms(movesBranch ? GIT_ALWAYS_VERBS : [...GIT_ALWAYS_VERBS, ...GIT_BRANCH_VERBS]),
    ...p.deniedShellPatterns.map(shellDeny),
  ];
  for (const tool of p.allowedTools) {
    if (tool === 'read') allow.push('Read', 'Glob', 'Grep');
    else if (tool === 'edit') {
      // Edit is limited to the worktree; a role with writable globs gets only those paths inside it.
      if (p.writableGlobs === null) allow.push(editRule(ctx.cwd, '**'));
      else for (const g of p.writableGlobs) allow.push(editRule(ctx.cwd, g));
    } else if (tool === 'shell') allow.push('Bash');
    else if (tool === 'web') allow.push('WebFetch', 'WebSearch');
    else if (tool.startsWith('mcp:')) allow.push(`mcp__${tool.slice(4)}`);
  }
  // Testers write QA steps and test notes in their own scratch folder (qa_steps has no worktree). The worktree
  // stays limited to the e2e globs above, so this widens nothing in the card's code.
  if (roleKey === 'tester') allow.push(`Edit(${ruleAbs(paths.scratch)}/**)`);
  if (!tools.has('edit')) {
    // A bare `Edit`/`Write` deny also beats the scratch allow, so a reviewer, BA or CEO could not even write the file
    // its `aom review approve --risk-file` / `aom outcome steps --note-file` reads. The deny is scoped to the worktree
    // (when the cwd is the agent's own scratch folder there is none), the scratch folder is allowed, and everything else
    // stays denied by `dontAsk` (nothing else is allowed). `Edit(...)` covers Write and NotebookEdit; both are named so
    // the rule reads the same as the tool names in a transcript.
    const scratch = ruleAbs(paths.scratch);
    const cwdAbs = ruleAbs(ctx.cwd);
    if (!inside(ctx.cwd, paths.scratch))
      deny.push(`Edit(${cwdAbs}/**)`, `Write(${cwdAbs}/**)`, `NotebookEdit(${cwdAbs}/**)`);
    for (const r of [`Edit(${scratch}/**)`, `Write(${scratch}/**)`]) if (!allow.includes(r)) allow.push(r);
  }
  if (!tools.has('web')) deny.push('WebFetch', 'WebSearch');
  if (!tools.has('shell')) deny.push('Bash');
  deny.push(
    ...commonDenies(ctx, paths.configDir),
    `Edit(${ruleAbs(join(ctx.cwd, '.git'))}/**)`,
    // the built-in file tools too: the `.git` file itself and the admin entries git reads
    ...protectedGitPaths(ctx.cwd).flatMap((p) => [`Edit(${ruleAbs(p)})`, `Edit(${ruleAbs(p)}/**)`]),
  );
  const out: ClaudeSettings = {
    permissions: {
      allow,
      deny: [...new Set(deny)],
      defaultMode: 'dontAsk',
      blockReadsOutsideWorkingDirectories: true,
      additionalDirectories: [paths.scratch, ...ctx.gitDirs, ...(ctx.readDirs ?? [])],
    },
    includeCoAuthoredBy: false,
    attribution: { commit: '', pr: '' },
  };
  // A second role gate (the supervisor decides first): a mention, CEO, DevOps, chat or scan context never carries a test service.
  const testDomains = TEST_SERVICE_ROLES.has(roleKey ?? '') ? (ctx.testServiceDomains ?? []) : [];
  const sb = sandboxBlock(
    tools,
    ctx,
    paths.home,
    paths.scratch,
    paths.tmp,
    {
      browser: runsBrowsers(p, roleKey),
      readOnlyWorktree: isReadOnlyWorktreeRole(p),
      darwinLocalBinding: keepsLocalBindingOnDarwin(p, roleKey),
      movesBranch,
      ...profileExtra,
    },
    testDomains,
  );
  if (sb) out.sandbox = sb;
  return out;
}

/**
 * quiet-approvals R1 [B2]: the DevOps engineer INSIDE the box. The builder branch of `buildShiftSettings` (never
 * `buildDevopsSettings`) with fixed tools `read`, `edit`, `shell` and no `web`, whatever the role grants: Edit and Write in
 * the request folder (cwd) and scratch only; Read blocked outside the working dirs plus `commonDenies` and the T2
 * policy-dir deny; the project's clones read-only (`readDirs`); WebFetch and WebSearch denied; builder network plus the
 * IPC port; the container sockets masked. The OS sandbox is `required` (fail closed): the adapter refuses to start when
 * it is not enforced.
 */
export function buildDevopsBoxSettings(
  p: AgentPermissions,
  ctx: ClaudePolicyContext,
  paths: { home: string; configDir: string; scratch: string; tmp: string },
): ClaudeSettings {
  const fixed: AgentPermissions = {
    ...p,
    allowedTools: ['read', 'edit', 'shell'],
    writableGlobs: null,
    browser: false,
    readOrgRepos: false,
  };
  const s = buildShiftSettings(
    fixed,
    { ...ctx, mode: 'required', testServiceDomains: [] },
    paths,
    'devops-box',
  );
  s.permissions.deny = [
    ...new Set([
      ...s.permissions.deny,
      'WebFetch',
      'WebSearch',
      'NotebookEdit',
      'mcp__*',
      ...SESSION_TOOLS_DENIED,
      ...UNUSED_TOOLS_DENIED,
      ...(ctx.policyDir ? policyDirDenies(ctx.policyDir) : []),
      // the user's own Claude login and accounts: never readable from the box
      ...['.claude', '.claude.json'].flatMap((f) => {
        const a = ruleAbs(join(ctx.realHome, f));
        return [`Read(${a}/**)`, `Read(${a})`];
      }),
    ]),
  ];
  // devops-box-access: the toolchain folders its own sandbox lets it read (`allowRead`) are readable by Claude's checked shell
  // commands and file tools too (a bare `Read` allow does not count for a path outside the working directories). Never an
  // added directory here: Claude Code opens an added directory whole to its own sandbox.
  s.permissions.allow = [
    ...new Set([
      ...s.permissions.allow,
      ...(ctx.toolchainReadPaths ?? []).flatMap((t) => [`Read(${ruleAbs(t)})`, `Read(${ruleAbs(t)}/**)`]),
    ]),
  ];
  if (s.sandbox) {
    s.sandbox.failIfUnavailable = true;
    s.sandbox.allowUnsandboxedCommands = false;
    s.sandbox.filesystem.denyRead = [
      ...new Set([
        ...s.sandbox.filesystem.denyRead,
        ...containerRuntimeMasks(),
        ...(ctx.uid !== undefined || process.getuid ? [`/run/user/${ctx.uid ?? process.getuid?.()}`] : []),
      ]),
    ];
  }
  return s;
}

/** The host-only settings a runner-built box passes with `--settings` at launch (never in the config dir's settings.json). */
export interface LaunchSettings {
  permissions: { blockFileToolReadsOutsideWorkingDirectories: true };
}

/**
 * gate-fixes-1 F1: the settings of a session in a box the runner builds (inner or outer). Claude Code's own sandbox is off
 * (the box is the boundary, never nested). Inner: `blockReadsOutsideWorkingDirectories` also binds shell commands in
 * Claude Code 2.1.332 and turns every compound `cd <dir> && git ...` into an ask, which `dontAsk` denies; the box already
 * fences the shell, so only the file tools are fenced, with `blockFileToolReadsOutsideWorkingDirectories`. That key is
 * read only from `--settings` at launch, so it is returned apart (`launch`). Pure: returns new objects.
 */
export function forRunnerBox(
  s: ClaudeSettings,
  level: 'inner' | 'outer',
): { settings: ClaudeSettings; launch?: LaunchSettings } {
  const { sandbox: _sandbox, ...rest } = s;
  if (level === 'outer') return { settings: { ...rest } };
  const { blockReadsOutsideWorkingDirectories: _block, ...permissions } = s.permissions;
  return {
    settings: { ...rest, permissions },
    launch: { permissions: { blockFileToolReadsOutsideWorkingDirectories: true } },
  };
}

/**
 * The permissions of a Claude Code session in the runner's agent box, where Claude Code's own sandbox is off. As for an inner
 * runner box (`forRunnerBox`): `blockReadsOutsideWorkingDirectories` would also bind the shell there and turn a compound
 * `cd <dir> && git ...` into an ask, which `dontAsk` denies; the box fences the shell, so only the file tools are fenced. The
 * settings of such a session are passed with `--settings`, where that key is read. Pure: returns a new object.
 */
export function agentBoxPermissions(p: ClaudeSettings['permissions']): ClaudeSettings['permissions'] {
  const { blockReadsOutsideWorkingDirectories: _block, ...rest } = p;
  return { ...rest, blockFileToolReadsOutsideWorkingDirectories: true };
}

/**
 * devops-box-access (blocker 4): a session in a box the runner builds (inner or outer level) gets the folders its box shows as
 * Claude Code working directories (`boxWorkDirs` in box/launch.ts), so a checked shell command that reads one is not turned into
 * a denial by `dontAsk`. The box stays the boundary: it shows these folders to every process already. The allows are untouched
 * (a working directory auto-allows reads only); the read-only folders get `Edit` denies, and the git credentials the outer box
 * binds for git itself are refused to Claude's own tools. Pure: returns a new settings object.
 */
export function withBoxWorkDirs(
  s: ClaudeSettings,
  w: { dirs: string[]; readOnly: string[]; credentials: string[] },
): ClaudeSettings {
  return {
    ...s,
    permissions: {
      ...s.permissions,
      additionalDirectories: [...w.dirs],
      deny: [
        ...new Set([
          ...s.permissions.deny,
          ...w.readOnly.flatMap((p) => [`Edit(${ruleAbs(p)})`, `Edit(${ruleAbs(p)}/**)`]),
          ...w.credentials.flatMap((c) => [`Read(${ruleAbs(c)})`, `Read(${ruleAbs(c)}/**)`]),
        ]),
      ],
    },
  };
}

/**
 * G-Q1: the DevOps agent's chat runs exactly like its shifts: unsandboxed, as the user, with the same tool
 * permissions, so commands, docker builds and deploys work from the conversation. Other agents' chats stay sandboxed.
 */
export function buildDevopsChatSettings(
  p: AgentPermissions,
  ctx: ClaudePolicyContext,
  paths: { home: string; configDir: string; scratch: string; tmp: string },
): ClaudeSettings {
  return buildDevopsSettings(p, ctx, paths);
}

/**
 * The CEO agent (docs/design/ceo-agent-v2.md section 5.3), in a wake shift and in the owner's chat: it reads (its scratch
 * directory and the organization knowledge vault, read-only), writes only in its scratch directory and runs one shell
 * command, `aom`. No web, no MCP server, no network, no repository. The chat profile already is this; the denies make
 * the absence of the web and of MCP explicit so a change to the role's tools cannot widen it.
 */
export function buildCeoSettings(
  ctx: ClaudePolicyContext,
  paths: { home: string; configDir: string; scratch: string; tmp: string },
): ClaudeSettings {
  const s = buildChatSettings(false, [], { ...ctx, extraAllowedDomains: [] }, paths);
  s.permissions.deny = [
    ...new Set([...s.permissions.deny, 'WebFetch', 'WebSearch', 'mcp__*', 'NotebookEdit']),
  ];
  // The one deploy action the CEO has: ask Guildwise (named, so the narrow rule stands on its own).
  s.permissions.allow = [...s.permissions.allow, ...DEPLOY_ASK_ALLOW];
  return s;
}

/** GWP-600: the read-only shell verbs a woken CEO may run in its read box (the box is the boundary; these keep it from asking). */
export const CEO_READ_BOX_SHELL_ALLOW = [
  'Bash(git log:*)',
  'Bash(git show:*)',
  'Bash(git diff:*)',
  'Bash(git grep:*)',
  'Bash(git blame:*)',
  'Bash(git branch:*)',
  'Bash(git status:*)',
  'Bash(ls:*)',
  'Bash(cat:*)',
  'Bash(head:*)',
  'Bash(tail:*)',
  'Bash(wc:*)',
  'Bash(rg:*)',
  'Bash(grep:*)',
  'Bash(find:*)',
  'Bash(jq:*)',
] as const;

/**
 * GWP-600: a woken CEO shift in the runner's read box. It reads (its scratch, the vaults, the batch's project clones),
 * writes only its scratch, runs `aom` and the read-only shell verbs above; never a git write verb, never the web, never an
 * MCP server, never a secret file of a clone (`secretReadDenies`). Claude Code's own sandbox is off: the box is the boundary
 * (read-only binds, secret masks, the model route as the only way out).
 */
export function buildCeoReadBoxSettings(
  ctx: ClaudePolicyContext,
  paths: { home: string; configDir: string; scratch: string; tmp: string },
  readDirs: readonly string[],
): ClaudeSettings {
  const s = buildCeoSettings({ ...ctx, readDirs: [...readDirs] }, paths);
  const { sandbox: _sandbox, ...rest } = s;
  return {
    ...rest,
    permissions: {
      ...s.permissions,
      allow: [...new Set([...s.permissions.allow, ...CEO_READ_BOX_SHELL_ALLOW])],
      deny: [
        ...new Set([
          ...s.permissions.deny,
          ...gitDenyForms([...GIT_ALWAYS_VERBS, ...GIT_BRANCH_VERBS]),
          'WebFetch',
          'WebSearch',
          'mcp__*',
          'NotebookEdit',
          ...secretReadDenies([...readDirs]),
        ]),
      ],
      defaultMode: 'dontAsk',
      blockReadsOutsideWorkingDirectories: true,
    },
  };
}

/**
 * An @mention that may work: the shift policy of the agent's (already clamped) permissions in the card's working folder, with
 * branch moving denied whatever the role is (a comment never switches the card's branch). No web, no MCP, no browser: the server
 * did not grant them and the permissions here say so.
 */
export function buildMentionWorkSettings(
  p: AgentPermissions,
  ctx: ClaudePolicyContext,
  paths: { home: string; configDir: string; scratch: string; tmp: string },
  extraAllow: string[] = [],
): ClaudeSettings {
  const s = buildShiftSettings(p, ctx, paths, 'mention');
  s.permissions.allow = [...new Set([...s.permissions.allow, ...extraAllow])];
  s.permissions.deny = [...new Set([...s.permissions.deny, 'WebFetch', 'WebSearch', 'mcp__*'])];
  return s;
}

/**
 * A consult shift: the read-only chat policy, never the role's shift tools. Read, Glob and Grep, `aom` only, Edit only in
 * the scratch folder, git verbs denied and the checkout not editable, so a consultation cannot change a file or a branch.
 */
export function consultShiftSettings(
  ctx: ClaudePolicyContext,
  paths: { home: string; configDir: string; scratch: string; tmp: string },
): ClaudeSettings {
  return buildChatSettings(true, [], ctx, paths);
}

/** Chat sessions read and talk; the only shell command they may run is `aom` (comment, ledger search). */
export function buildChatSettings(
  readOnly: boolean,
  extraAllow: string[],
  ctx: ClaudePolicyContext,
  paths: { home: string; configDir: string; scratch: string; tmp: string },
): ClaudeSettings {
  const deny = [
    ...ALWAYS_DENIED,
    ...BRANCH_MOVING_DENIED,
    ...gitDenyForms([...GIT_ALWAYS_VERBS, ...GIT_BRANCH_VERBS]),
    'WebSearch',
    // A card's worktree is read-only; a bare `Edit` deny would also beat the scratch allow, so it is path-scoped. When the
    // working folder is the agent's own scratch folder (a session turn) there is nothing to deny: it writes the files that
    // `aom session draft --content-file` / `aom board minutes --content-file` read there (the same guard as buildShiftSettings).
    ...(readOnly && !inside(ctx.cwd, paths.scratch) ? [`Edit(${ruleAbs(ctx.cwd)}/**)`] : []),
    ...commonDenies(ctx, paths.configDir),
  ];
  const out: ClaudeSettings = {
    permissions: {
      // Edit (which covers Write and NotebookEdit) only in the agent's own scratch dir; the denies below still win.
      allow: ['Read', 'Glob', 'Grep', 'Bash(aom:*)', `Edit(${ruleAbs(paths.scratch)}/**)`, ...extraAllow],
      deny: [...new Set(deny)],
      defaultMode: 'dontAsk',
      blockReadsOutsideWorkingDirectories: true,
      additionalDirectories: [paths.scratch, ...(ctx.readDirs ?? [])],
    },
    includeCoAuthoredBy: false,
    attribution: { commit: '', pr: '' },
  };
  // The chat may only run `aom`: no registries needed, only the IPC socket.
  const sb = sandboxBlock(
    new Set(['shell']),
    { ...ctx, extraAllowedDomains: [] },
    paths.home,
    paths.scratch,
    paths.tmp,
  );
  if (sb) {
    sb.network.allowedDomains = ipcDomains(ctx);
    out.sandbox = sb;
  }
  return out;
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

/** The main repository's `.git` directory of a linked worktree (its `.git` file says `gitdir: <repo>/.git/worktrees/x`). */
export function gitDirsOf(cwd: string): string[] {
  const dotGit = join(cwd, '.git');
  if (!existsSync(dotGit)) return [];
  try {
    const text = readFileSync(dotGit, 'utf8');
    const m = /^gitdir:\s*(.+)$/m.exec(text);
    if (!m?.[1]) return [];
    const admin = resolve(cwd, m[1].trim());
    const common = join(admin, '..', '..'); // <repo>/.git/worktrees/<name> -> <repo>/.git
    return /[\\/]worktrees[\\/][^\\/]+$/.test(admin) ? [resolve(common)] : [admin];
  } catch {
    return []; // `.git` is a directory (a plain clone): the cwd itself is writable
  }
}

// ---------------------------------------------------------------------------------------------- environment

/** Variables an agent process may inherit from the runner; everything else (GH_TOKEN, SSH_AUTH_SOCK, cloud keys, ...) is dropped. */
const INHERITED_ENV = [
  'PATH',
  'LANG',
  'LANGUAGE',
  'LC_ALL',
  'LC_CTYPE',
  'TERM',
  'TZ',
  'COLORTERM',
  'SRT_DEBUG', // sandbox diagnostics, opt-in
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  // Windows needs these to start any process
  'SYSTEMROOT',
  'SystemRoot',
  'COMSPEC',
  'ComSpec',
  'PATHEXT',
  'WINDIR',
];

/**
 * The environment of an agent process: the allow-listed inherited variables, then what the runner sets for this
 * session (private HOME and CLAUDE_CONFIG_DIR, the IPC variables) and only the provider credential this runtime
 * needs. Nothing else of the runner's environment reaches an agent.
 */
/** Extra variables the DevOps engineer inherits so docker, ssh and kubectl work as they do for the user. */
export const DEVOPS_INHERITED_ENV = [
  'SSH_AUTH_SOCK',
  'DOCKER_HOST',
  'DOCKER_CONTEXT',
  'DOCKER_CONFIG',
  'KUBECONFIG',
  'XDG_RUNTIME_DIR',
];

export function agentEnv(
  sessionEnv: Record<string, string>,
  provider: Record<string, string>,
  parent: NodeJS.ProcessEnv = process.env,
  extra: Record<string, string> = {},
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of INHERITED_ENV) {
    const v = parent[k];
    if (v !== undefined) out[k] = v;
  }
  return { ...out, ...sessionEnv, ...provider, ...extra };
}

// ------------------------------------------------------------------------------------------- availability

/** Is `name` an executable on PATH? */
export function onPath(name: string, pathVar: string = process.env.PATH ?? ''): boolean {
  return pathVar.split(delimiter).some((d) => d && existsSync(join(d, name)));
}

/** What the OS-level sandbox needs on this platform (bubblewrap + socat on Linux/WSL2; built in on macOS). */
export function sandboxMissing(
  platform: NodeJS.Platform = process.platform,
  pathVar?: string,
): string | null {
  if (platform === 'darwin') return null;
  if (platform === 'linux') {
    const missing = ['bwrap', 'socat'].filter((b) => !onPath(b, pathVar));
    return missing.length ? `${missing.join(' and ')} not installed` : null;
  }
  return 'the Claude Code sandbox is not available on this platform (use WSL2)';
}

/** What the runner reports per runtime: is an OS boundary around the agent's shell in force, and why not. */
export type SandboxStateName = 'enforced' | 'unsandboxed' | 'unavailable';
export interface SandboxState {
  state: SandboxStateName;
  reason: string;
}

/** A user-facing reason for a platform that cannot run the sandbox (what to do about it included). */
function missingAdvice(platform: NodeJS.Platform, missing: string): string {
  if (platform === 'win32')
    return 'Native Windows: install the Guildwise app in WSL2 (docs/RUNNER.md, section `Windows: run the runner inside WSL2`)';
  if (platform === 'linux') return `${missing}: install them (apt install bubblewrap socat)`;
  return `${missing}: run the Guildwise app in WSL2 or on macOS/Linux`;
}

/**
 * The effective sandbox state of the claude-code runtime.
 * - `required` (default): `enforced`, or `unavailable` when the platform cannot sandbox.
 * - `best_effort`: `enforced` when it can; otherwise `unsandboxed` only with the explicit `allowUnsandboxed`
 *   acknowledgement, else `unavailable` (no agent is scheduled).
 * - `off`: `unsandboxed` (an explicit opt-in in itself).
 * `platform` and `pathVar` are injectable for tests.
 */
export function sandboxState(
  cfg: { sandbox: SandboxMode; allowUnsandboxed?: boolean },
  platform: NodeJS.Platform = process.platform,
  pathVar?: string,
): SandboxState {
  if (cfg.sandbox === 'off')
    return {
      state: 'unsandboxed',
      reason: '`sandbox` is set to "off" in the settings of the Guildwise app (config.json)',
    };
  const missing = sandboxMissing(platform, pathVar);
  if (!missing)
    return { state: 'enforced', reason: platform === 'darwin' ? 'macOS Seatbelt' : 'bubblewrap + socat' };
  const advice = missingAdvice(platform, missing);
  if (cfg.sandbox === 'best_effort' && cfg.allowUnsandboxed)
    return {
      state: 'unsandboxed',
      reason: `${advice}; running outside the private space because allowUnsandboxed is set`,
    };
  return {
    state: 'unavailable',
    reason:
      cfg.sandbox === 'best_effort'
        ? `${advice}. Or set runtimes["claude-code"].allowUnsandboxed to true to run without the private space (not recommended)`
        : advice,
  };
}

/** The `sandbox` lines of `aom-runner doctor`; on native Windows the exact WSL2 steps. Exported for tests. */
export function sandboxDoctorLines(
  sb: SandboxState,
  os: NodeJS.Platform,
  testServices?: Record<string, TestServicesSeen>,
  /** The live view for the handoff check lines (GWP-248): `answering` of the decisions is a fresh probe. */
  handoff?: { socat: boolean },
): Array<{ ok: boolean | 'warn'; name: string; detail: string }> {
  const out: Array<{ ok: boolean | 'warn'; name: string; detail: string }> = [
    {
      ok: sb.state === 'enforced' ? true : sb.state === 'unsandboxed' ? 'warn' : false,
      name: 'sandbox',
      detail: `${sb.state} (${sb.reason})`,
    },
  ];
  if (os === 'win32' && sb.state !== 'enforced')
    for (const [i, step] of [
      'Recommended: run the Guildwise app inside WSL2, where the Claude Code sandbox works.',
      'In an admin PowerShell: wsl --install -d Ubuntu   (then reboot and create the Linux user)',
      'In Ubuntu: sudo apt update && sudo apt install -y git gh bubblewrap socat curl',
      'Install Node 22 (nvm install 22) and Claude Code (npm i -g @anthropic-ai/claude-code), then clone repos under ~/ (not /mnt/c)',
      `Install and pair the Guildwise app inside Ubuntu (${cliHint('pair')} ...), then run it as a systemd user service`,
      'Full steps: docs/RUNNER.md, section `Windows: run the runner inside WSL2`',
      'Opt-in without the private space (not recommended): `runtimes["claude-code"] { "sandbox": "best_effort", "allowUnsandboxed": true }` in config.json',
    ].entries())
      out.push({ ok: 'warn', name: i === 0 ? 'windows' : '       ', detail: step });
  // Only when the runner reported its services (an old or stopped runner reports none): the lines above stay as they were.
  if (testServices !== undefined) out.push(...testServiceDoctorLines(testServices));
  if (testServices !== undefined && handoff)
    out.push(...handoffCheckDoctorLines(testServices, os, handoff.socat));
  return out;
}

/**
 * The `handoff checks` lines of the doctor (GWP-248): per declared loopback test service, whether a builder's handoff unit
 * runs can reach it (bridged into the check's network namespace) and whether it answers now. `answering` is the doctor's
 * own live probe. Nothing declared: no lines.
 */
export function handoffCheckDoctorLines(
  seen: Record<string, TestServicesSeen>,
  os: NodeJS.Platform,
  socat: boolean,
): Array<{ ok: boolean | 'warn'; name: string; detail: string }> {
  const out: Array<{ ok: boolean | 'warn'; name: string; detail: string }> = [];
  const name = 'handoff checks';
  const probed = (d: TestServiceDecision): boolean | undefined => (d as { answering?: boolean }).answering;
  for (const [project, { decisions }] of Object.entries(seen).sort(([a], [b]) => a.localeCompare(b)))
    for (const d of decisions) {
      if (!(TEST_SERVICE_HOSTS as readonly string[]).includes(d.host)) continue;
      const where = `${project} ${d.name} ${testServiceDomain(d)}`;
      if (os !== 'linux')
        out.push({
          ok: 'warn',
          name,
          detail: `${where} not bridged: no network namespace for checks on this platform`,
        });
      else if (d.state === 'refused' && /runner|sandbox proxy|not valid/.test(d.reason))
        out.push({ ok: 'warn', name, detail: `${where} not bridged: ${d.reason}` });
      else if (probed(d) === false)
        out.push({
          ok: 'warn',
          name,
          detail: `${where} not answering now: handoff unit runs that need it will report an environment problem`,
        });
      else if (probed(d) === true)
        out.push({ ok: true, name, detail: `${where} reachable now (bridged into builder unit test runs)` });
      else
        out.push({
          ok: 'warn',
          name,
          detail: `${where} not checked now (bridged into builder unit test runs when declared and answering)`,
        });
    }
  if (out.length && os === 'linux' && !socat)
    out.push({
      ok: 'warn',
      name,
      detail: 'socat not installed: handoff unit runs cannot reach the test services',
    });
  return out;
}

/**
 * The local test services the runner has allowed (or refused) per project, from `status.json`: one line per service, so an
 * operator sees the opening. Nothing recorded: one line saying so.
 */
export function testServiceDoctorLines(
  seen: Record<string, TestServicesSeen> | undefined,
): Array<{ ok: boolean | 'warn'; name: string; detail: string }> {
  const out: Array<{ ok: boolean | 'warn'; name: string; detail: string }> = [];
  for (const [project, { at, decisions }] of Object.entries(seen ?? {}).sort(([a], [b]) =>
    a.localeCompare(b),
  ))
    for (const d of decisions)
      out.push(
        d.state === 'allowed'
          ? d.answering === false
            ? {
                ok: 'warn',
                name: 'test service',
                detail: `${project} ${d.name} ${testServiceDomain(d)} opened but not answering on this computer (as of ${at})`,
              }
            : {
                ok: true,
                name: 'test service',
                detail: `${project} ${d.name} ${testServiceDomain(d)} (build, review and test shifts; as of ${at})`,
              }
          : {
              ok: 'warn',
              name: 'test service',
              detail: `${project} ${d.name} ${testServiceDomain(d)} not opened: ${d.reason} (change it in ${TEST_SERVICES_SETTING})`,
            },
      );
  if (out.length === 0)
    out.push({
      ok: true,
      name: 'test services',
      detail: 'none declared by the projects this Guildwise app has worked on',
    });
  return out;
}

// ------------------------------------------------------------------------------------------- toolchains

export const inside = (child: string, parent: string): boolean => {
  const r = relative(parent, child);
  return r === '' || (!r.startsWith('..') && !r.startsWith(sep) && r !== '..');
};

/**
 * Directories sandboxed shell commands may read although the read block hides /home: the Node install the runner
 * runs on (so `node`, `npm` and the `aom` shim work) plus the configured toolchain paths. `~` expands to the real
 * home. The home directory itself, anything containing it, and any credential store are refused.
 */
export function toolchainReadPaths(
  configured: string[],
  execPath: string = process.execPath,
  realHome: string = homedir(),
): string[] {
  const out = new Set<string>();
  let node = execPath;
  try {
    node = realpathSync(execPath);
  } catch {
    /* keep the path as given */
  }
  // <prefix>/bin/node -> <prefix>
  out.add(dirname(dirname(node)));
  for (const raw of configured) {
    const p = resolve(raw.startsWith('~') ? join(realHome, raw.slice(1)) : raw);
    out.add(p);
  }
  const secrets = homeSecretsOf(realHome);
  return [...out].filter(
    (p) =>
      p !== '/' &&
      !inside(realHome, p) && // never the home dir itself or a parent of it
      !secrets.some((s) => inside(p, s) || inside(s, p)),
  );
}
