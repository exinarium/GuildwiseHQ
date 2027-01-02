import {
  appendFileSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import {
  type DevOpsAccess,
  type EnvEnsurePayload,
  type EnvironmentReport,
  normalizeProjectPath,
  type ToolReport,
} from '@aom/shared';
import { canonicalJson, sha256Hex } from '../policy/deploy-pin.ts';
import { actionHash, type HeldAction } from '../policy/held.ts';
import { allowScriptsHint, planInstall } from '../policy/installs.ts';
import { redact } from '../secrets/redact.ts';
import type { EnsureCtx, ToolManager } from '../toolbox/manager.ts';
import { detectStacks, viewOf } from './detect.ts';
import {
  type DotnetSelection,
  dotnetGaps,
  dotnetProcessEnv,
  inspectDotnetRoot,
  shortPath,
} from './dotnet.ts';
import type { Executor } from './exec.ts';
import {
  GRADLE_WRAPPER_TOOL_ID,
  gradleWrapperUserInstall,
  mergeWrapperList,
  probeWrappers,
  type WrapperHome,
} from './gradle-wrapper.ts';
import { type DetectedManager, detectManagers, noManagerAdvice } from './managers.ts';
import {
  chromiumBuildFor,
  chromiumPackages,
  chromiumRequestFor,
  completeChromiumMarkers,
  missingChromiumLibraries,
  PLAYWRIGHT_TOOL_ID,
  playwrightBrowsersPath,
  playwrightVersionFor,
} from './playwright.ts';
import { dotnetUserInstall, rustEnv } from './sources.ts';
import { DOCKER_BY_INSTALLER, ownNode, pinParams, pkg, STACKS, TOOLS } from './stacks.ts';
import type { Check, DepStep, Detection, Params, Platform, Step, ToolSpec } from './types.ts';
import {
  createUserInstaller,
  toolchainsRoot,
  type UserInstaller,
  type UserInstallPlan,
  type UserInstallResolver,
} from './user-install.ts';
import { versionAtLeast } from './version.ts';

export { versionAtLeast };

/** What a tool that only a system package provides says (1.10.0: Guildwise never runs a package manager). */
export const SYSTEM_DEPENDENCY = 'system dependency: Guildwise does not install system packages';

/** The most a project's dependency install step (`pnpm install` and its kin) may run before the check stops it. */
export const DEPENDENCY_INSTALL_TIMEOUT_MS = 20 * 60_000;

const NO_DNS_FIX =
  'Name resolution does not work on this computer: make /etc/resolv.conf point at an existing file (is systemd-resolved running?), then check again.';
const isNoDns = (text: string): boolean => text.startsWith('no DNS inside the tool box');

const lastLine = (text: string): string => {
  const l = text
    .split('\n')
    .map((x) => x.trim())
    .filter(Boolean)
    .pop();
  return l ? l.slice(0, 200) : '';
};

const duration = (ms: number): string => {
  const m = ms / 60_000;
  return m >= 1
    ? `${Math.round(m)} minute${Math.round(m) === 1 ? '' : 's'}`
    : `${Math.max(1, Math.round(ms / 1000))} second${Math.round(ms / 1000) <= 1 ? '' : 's'}`;
};

export interface EnsureDeps {
  /** Test hook: the dependency install timeout (default `DEPENDENCY_INSTALL_TIMEOUT_MS`). */
  dependencyTimeoutMs?: number;
  /** Runs every check and install step, as the runner user (never with root). */
  exec: Executor;
  platform: Platform;
  /**
   * The user-space installs into `<passwd home>/.local/share/guildwise/toolchains` (default: the real downloader).
   * Tests inject a stub.
   */
  userInstaller?: UserInstaller;
  /** The toolchains root (default: from the password database). */
  toolchainsRoot?: string;
  /** Local clone of a repository by normalized remote URL. */
  findRepo(normalized: string): Promise<{ localPath: string } | undefined>;
  /** Full install log (appended, redacted). */
  logFile?: string;
  /** Test hook: stack/tool tables (default: the real ones). */
  tables?: { stacks: typeof STACKS; tools: Record<string, ToolSpec> };
  /** D6: run the project's dependency installs once the tools are ready (default true). */
  installDependencies?: boolean;
  /**
   * The .NET installs of this workstation (`selectDotnet`). When present the SDK check reads the chosen root's directories
   * (global.json, target frameworks) instead of asking `dotnet --version`, `dotnet` runs with that root, and a missing SDK
   * is installed into it.
   */
  dotnet?: () => DotnetSelection;
  /**
   * The agents' Gradle cache and the runner-owned record of the wrapper distributions set up there (`gradle-wrapper.ts`).
   * Absent: a wrapper's distribution is reported as not set up and is not fetched.
   */
  gradleWrapper?: WrapperHome;
  /**
   * R18-S: the repository may run its install scripts (policy.json `installScripts`, by normalized remote URL). Absent or
   * false: only the script-free install modes run (`policy/installs.ts`); every other install is refused.
   */
  installScriptsAllowed?: (remoteUrlNormalized: string) => boolean;
  /**
   * uat-runner-fixes-3 finding 5: whether the clone can hold card work (`repoStartState`): empty (no commit anywhere) or
   * its working branch missing. Absent: not checked (tests of the toolchain alone).
   */
  repoState?: (
    localPath: string,
    workingBranch: string | undefined,
  ) => Promise<{ empty: boolean; branch: string; branchMissing: boolean }>;
  /**
   * quiet-approvals [D3] `toolsOnly`: only checksum-verified user-space downloads run (the resolver path). A tool without
   * one, and every dependency step, is not run and is listed in `deferred` (it waits for one local yes).
   */
  toolsOnly?: boolean;
  /**
   * A12.4: in a `toolsOnly` run, the repositories whose dependency steps may still run (Standard plus the
   * per-repository allowance in policy.json). Absent: none, every dependency step is deferred. In a run with
   * `approvedActions`, these repositories' dependency steps run without being in the approved set.
   */
  depsAllowed?: (remoteUrlNormalized: string) => boolean;
  /** quiet-approvals [B1]: only these tool ids (`aom toolchain ensure <tool>` in the box). */
  onlyTools?: readonly string[];
  /**
   * gate-fixes-3 (S2): tool ids needed although no repository uses them (`aom toolchain ensure <tool>` of a catalogued tool
   * whose version is fixed in code). Still filtered by `onlyTools`.
   */
  extraTools?: readonly string[];
  /** The version each extra tool must have (a starter's pins, tool id -> version); see `pinParams`. */
  extraToolVersions?: Readonly<Record<string, string>>;
  /**
   * tool-pin-lib (B1): the executor of the project's own dependency steps (the deps box: every tool folder read-only, the
   * clone writable, a home of that repository's own). Default: `exec`.
   */
  depsExec?: (remoteUrlNormalized: string, localPath: string) => Executor;
  /**
   * tool-pin-lib (B1): false when the Guildwise tool folder did not verify at the start of the run: no check, recipe or
   * user install runs, and each tool says so. Default true.
   */
  allowInstalls?: boolean;
  /**
   * The tool manager and what it needs to decide (the organization's policy and the project). Absent (an older server
   * sent no policy, or no manager): a tool is installed exactly as before.
   */
  toolManager?: { manager: ToolManager; ctx: EnsureCtx };
  /** tool-pin-lib S6: why a user-space install (unboxed) may not run now (an approved outside run is active), or null. */
  userInstallBlocked?: () => string | null;
  /**
   * card 21: the Docker daemon check, done by the runner itself over the policy's daemon socket (`pingDockerDaemon`): no
   * `docker` CLI and no box. Absent: the table's `docker info` check runs through `exec`.
   */
  dockerDaemon?: () => Promise<DockerDaemonResult>;
  /** The text of `/etc/os-release` (names the distribution for the owner's library command). Default: the file. */
  osRelease?: () => string | null;
  /**
   * Grouped approvals: the hashes of the actions a local yes approved (`HeldAction.hash`). When set, a tool install or a
   * dependency step runs only when its exact action (version, url, checksum, command, lockfile) is in the set; anything
   * else is not run and says `CHANGED_SINCE_APPROVAL`. Absent: no such check (a run nothing had to approve).
   */
  approvedActions?: ReadonlySet<string>;
  /**
   * With `approvedActions`: the checksum-verified tool downloads the trust profile (or the download tick) allows run without
   * being in the set. Dependency steps never do.
   */
  toolDownloadsOk?: boolean;
}

/** What a tool or step says when it is not exactly what the owner approved. */
export const CHANGED_SINCE_APPROVAL =
  'changed since it was approved (another version, repository or lockfile): it waits for a new yes';

/** The lockfiles a dependency step's action names by hash (the first ones present in the project folder). */
const LOCKFILES = [
  'pnpm-lock.yaml',
  'package-lock.json',
  'npm-shrinkwrap.json',
  'yarn.lock',
  'bun.lock',
  'bun.lockb',
  'packages.lock.json',
  'poetry.lock',
  'uv.lock',
  'Pipfile.lock',
  'requirements.txt',
  'Cargo.lock',
  'go.sum',
  'Gemfile.lock',
  'composer.lock',
];
const LOCKFILE_MAX = 32 * 1024 * 1024;

/** The lockfiles in `dir` with their sha256, `none` when there is none (read without following links). */
export function lockfileHashes(dir: string): string {
  const out: string[] = [];
  for (const f of LOCKFILES) {
    const r = readPlainSmallFile(join(dir, f), LOCKFILE_MAX);
    if (r === 'absent') continue;
    out.push(r === 'refused' ? `${f} not a plain file` : `${f} sha256:${sha256Hex(r)}`);
  }
  return out.length ? out.join(' ') : 'none';
}

const cmdLine = (s: { cmd: string; args: string[] }): string => [s.cmd, ...s.args].join(' ');

/** The exact `tool.install` action of a checksum-verified download (the resolved plan). */
export function toolAction(spec: Pick<ToolSpec, 'id' | 'name'>, plan: UserInstallPlan): HeldAction {
  const version = [...new Set(plan.archives.map((a) => a.version))].join(' ');
  const fields: Record<string, string> = {
    tool: spec.id,
    name: spec.name,
    version,
    url: plan.archives.map((a) => a.url).join(' '),
    checksum: plan.archives.map((a) => `${a.checksum.algo}:${a.checksum.hex}`).join(' '),
    steps: (plan.steps ?? []).map(cmdLine).join(' && '),
  };
  return {
    kind: 'tool.install',
    label: `install ${spec.name}${version ? ` ${version}` : ''} (checksum-verified download)`.slice(0, 300),
    fields: clip(fields),
    hash: actionHash('tool.install', clip(fields)),
  };
}

/** The exact `tool.install` action of a tool installed by recipe steps (no checksum). */
export function recipeToolAction(
  spec: Pick<ToolSpec, 'id' | 'name'>,
  params: Params,
  steps: Step[],
): HeldAction {
  const commands = steps.map(cmdLine).join(' && ');
  const fields = clip({
    tool: spec.id,
    name: spec.name,
    version: canonicalJson(params),
    commands,
  });
  return {
    kind: 'tool.install',
    label: `install ${spec.name} with: ${commands} (no checksum)`.slice(0, 300),
    fields,
    hash: actionHash('tool.install', fields),
  };
}

/** The exact `deps.install` action of one dependency step of one repository. */
export function depsAction(
  run: Pick<Run, 'name' | 'remote' | 'projectPath' | 'localPath'>,
  step: DepStep,
  args: string[],
  scriptFree: boolean,
): HeldAction {
  const command = [step.cmd, ...args].join(' ');
  const fields = clip({
    repo: run.remote,
    dir: run.projectPath,
    command,
    lockfile: lockfileHashes(run.localPath),
    scripts: scriptFree ? 'script-free' : 'allowed',
  });
  return {
    kind: 'deps.install',
    label: `install dependencies of ${run.name} (${command})`.slice(0, 300),
    fields,
    hash: actionHash('deps.install', fields),
  };
}

const clip = (f: Record<string, string>): Record<string, string> =>
  Object.fromEntries(Object.entries(f).map(([k, v]) => [k, v.slice(0, 2000)]));

/** What a planning pass found: the exact actions a yes would approve, and what needs none or cannot be approved. */
export interface EnvPlan {
  actions: HeldAction[];
  /** Already in place (clones, ready tools). */
  ranWithout: string[];
  /** Not something a yes can fix (missing clones, system packages, refused installs). */
  problems: string[];
  repoNames: string[];
}

/**
 * Grouped approvals: what `ensureEnvironment` would install or run for this payload, without installing anything (checks,
 * release metadata and checksum files only). Each action carries its exact details and hash, so a yes covers exactly
 * these and a run with `approvedActions` refuses anything else.
 */
export async function planEnvironment(p: EnvEnsurePayload, deps: EnsureDeps): Promise<EnvPlan> {
  const tables = deps.tables ?? { stacks: STACKS, tools: TOOLS };
  const { log } = makeLog(deps);
  const det = await detectRuns(p, deps, tables, log);
  const actions: HeldAction[] = [];
  const problems = det.reports
    .filter((r) => r.status === 'failed')
    .map((r) => `${r.tool}: ${r.detail ?? 'failed'}`);
  const ranWithout = det.runs.map(
    (r) => `${r.name} cloned at ${shortPath(r.projectPath === '.' ? r.localPath : dirname(r.localPath))}`,
  );
  const manager = await detectManagers(deps.exec, deps.platform);
  const installer = deps.userInstaller ?? createUserInstaller();
  for (const t of det.need.values()) {
    const { spec, params } = t;
    const undetermined = spec.undetermined?.(params);
    if (undetermined) {
      if (undetermined.status === 'failed') problems.push(`${spec.name}: ${undetermined.detail}`);
      continue;
    }
    if (deps.allowInstalls === false) {
      problems.push(`${spec.name}: ${TOOL_FOLDER_CHANGED}`);
      continue;
    }
    if (spec.id === PLAYWRIGHT_TOOL_ID) {
      const r = chromiumRequestFor(params, deps.platform, process.arch);
      if (r.kind === 'skip') continue;
      if (r.kind === 'fail') {
        problems.push(`${spec.name}: ${r.message}`);
        continue;
      }
    }
    const before = await probe(spec, params, deps);
    if (before.ok) {
      ranWithout.push(`${spec.name}${before.version ? ` ${before.version}` : ''}: ready`);
      continue;
    }
    if (spec.id === 'docker-daemon') {
      problems.push(`${spec.name}: ${before.output}`);
      continue;
    }
    const recipes = spec.recipes(params, deps.platform);
    const picked = pickResolver(spec, params, deps, before.output, recipes, manager, {
      stack: t.stack,
      tool: spec.name,
    });
    if ('report' in picked) {
      problems.push(`${spec.name}: ${picked.report.detail ?? 'failed'}`);
      continue;
    }
    let resolved: UserInstallPlan | null = null;
    if (picked.resolver && installer.resolve)
      try {
        resolved = await installer.resolve(picked.resolver, params);
      } catch (err) {
        problems.push(
          `${spec.name}: the download could not be planned (${err instanceof Error ? err.message : String(err)})`.slice(
            0,
            300,
          ),
        );
        continue;
      }
    if (resolved) actions.push(toolAction(spec, resolved));
    else if (recipes.any?.length) actions.push(recipeToolAction(spec, params, recipes.any));
    else problems.push(`${spec.name}: ${SYSTEM_DEPENDENCY}`);
  }
  if (deps.installDependencies !== false && !deps.onlyTools && p.access.allowInstall)
    for (const run of det.runs)
      for (const d of run.detections) {
        const stack = tables.stacks.find((x) => x.id === d.id);
        for (const step of stack?.deps?.(d, deps.platform) ?? []) {
          const plan = planInstall(
            step,
            run.localPath,
            run.remote,
            deps.installScriptsAllowed?.(run.remote) ?? false,
          );
          if (!plan.ok) {
            problems.push(`${run.name}: ${plan.reason}`.slice(0, 300));
            break;
          }
          actions.push(depsAction(run, step, plan.args, plan.scriptFree));
        }
      }
  return { actions, ranWithout, problems, repoNames: p.repos.map((r) => r.name) };
}

/** What the runner's own Docker daemon check found: the daemon's version and socket, or the cause of the failure. */
export type DockerDaemonResult = { ok: true; version: string; socket: string } | { ok: false; cause: string };

/** What each tool says when the Guildwise tool folder did not verify (tool-pin-lib B1). */
export const TOOL_FOLDER_CHANGED =
  "the Guildwise tool folder changed outside Guildwise's own installs: see the Desk (nothing was installed)";

/** The report of `ensureEnvironment`, plus what a `toolsOnly` run left for a local yes. */
export type EnsureReport = EnvironmentReport & {
  deferred?: string[];
  /** A12.4: deferred dependency items of repositories NOT accepted at setup -> the repository name (only alongside `deferred`). */
  deferredDeps?: Record<string, string>;
  /** A12.4: deferred dependency items of accepted repositories, held only by a deferred tool -> those tools. */
  waitingOnTools?: Record<string, string[]>;
};

/** [D3] What a tools-only run says for a tool or step it may not run by itself. */
export const TOOLS_ONLY_DEFERRED =
  'not a checksum-verified download: it waits for a local yes on this computer (Approvals on this computer)';

/**
 * Env for a command: `dotnet` and its installers run with the chosen root first on PATH and as DOTNET_ROOT; the rustup
 * proxies installed under the toolchains root need its RUSTUP_HOME. (`<root>/bin` is first on every command's PATH,
 * `userBinDirs`.)
 */
function dotnetRunEnv(
  cmd: string,
  deps: EnsureDeps,
): { env: Record<string, string> } | Record<string, never> {
  const chosen = cmd === 'dotnet' ? deps.dotnet?.().chosen : undefined;
  const env: Record<string, string> = chosen ? dotnetProcessEnv(chosen, process.env.PATH) : {};
  if (cmd === 'cargo' || cmd === 'rustc' || cmd === 'rustup') {
    const rustup = rustEnv(rootOf(deps)).RUSTUP_HOME as string;
    if (!process.env.RUSTUP_HOME && existsSync(rustup)) env.RUSTUP_HOME = rustup;
  }
  return Object.keys(env).length ? { env } : {};
}

const rootOf = (deps: EnsureDeps): string => deps.toolchainsRoot ?? toolchainsRoot();

/** What the project asks of the SDK and what the chosen root lacks; used by the check and the installer. */
function dotnetNeeds(params: Params) {
  return {
    ...(params.globalVersion ? { globalVersion: params.globalVersion } : {}),
    ...(params.rollForward ? { rollForward: params.rollForward } : {}),
    tfmMajors: (params.tfmMajors ?? '').split(',').filter(Boolean).map(Number),
  };
}

const underDir = (p: string, dir: string): boolean => {
  const rel = relative(resolve(dir), resolve(p));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
};

function dotnetPlan(params: Params, deps: EnsureDeps) {
  const sel = (deps.dotnet as () => DotnetSelection)();
  const gap = dotnetGaps(sel.chosen, dotnetNeeds(params));
  if (!sel.chosen) gap.problems.unshift('no .NET SDK found');
  return { sel, gap };
}

function isDirectory(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

const tail = (s: string, n = 3): string =>
  s.trim().split('\n').filter(Boolean).slice(-n).join(' | ').slice(0, 400);

/**
 * `env.ensure`: for each repository of the project find the stacks, verify each tool, install what is missing (only
 * what the manager allowed) and say whether the workstation is ready to build. Plain code driven by the tables in
 * `stacks.ts`; every command goes through `deps.exec` or the user-space installer, as the runner user, and is logged. Nothing runs
 * as root and no package manager runs: a system package is reported with the owner's command.
 */
export async function ensureEnvironment(p: EnvEnsurePayload, deps: EnsureDeps): Promise<EnsureReport> {
  const tables = deps.tables ?? { stacks: STACKS, tools: TOOLS };
  const { log, logTail } = makeLog(deps);
  const { reports, stackList, need, runs, emptyRepos, advisoryTools } = await detectRuns(
    p,
    deps,
    tables,
    log,
  );
  const advisory = new Set<ToolReport>();

  // 2. Verify, then install what is missing.
  // package managers are only probed to name the owner's command for a system package
  const manager = await detectManagers(deps.exec, deps.platform);
  const done = new Map<string, ToolReport>();
  for (const [toolId, t] of need) {
    const report = await ensureTool(toolId, t, p.access, manager, deps, log, done);
    done.set(toolId, report);
    reports.push(report);
    if (advisoryTools.has(toolId) || (toolId === PLAYWRIGHT_TOOL_ID && report.status === 'skipped'))
      advisory.add(report);
    // Chromium's system libraries come from the OS: one report for the owner, never a failed shift
    if (toolId === PLAYWRIGHT_TOOL_ID && (report.status === 'ok' || report.status === 'installed')) {
      const libs = await chromiumLibraryReport(t.params, manager, deps, log);
      if (libs) {
        reports.push(libs);
        advisory.add(libs);
      }
    }
  }
  return finishReport(p, deps, tables, {
    reports,
    stackList,
    runs,
    emptyRepos,
    advisory,
    done,
    log,
    logTail,
  });
}

function makeLog(deps: EnsureDeps): { log: (line: string) => void; logTail: string[] } {
  const logTail: string[] = [];
  const log = (line: string) => {
    const clean = redact(line);
    logTail.push(clean.slice(0, 500));
    if (logTail.length > 80) logTail.shift();
    if (deps.logFile) {
      try {
        mkdirSync(dirname(deps.logFile), { recursive: true });
        appendFileSync(deps.logFile, `${new Date().toISOString()} ${clean}\n`);
      } catch {
        // the log is advisory
      }
    }
  };
  return { log, logTail };
}

type Run = { name: string; localPath: string; detections: Detection[]; remote: string; projectPath: string };
type Tables = { stacks: typeof STACKS; tools: Record<string, ToolSpec> };

/**
 * The tools the detected stacks need (tool id -> spec, merged params, first stack). Two detections asking for different
 * versions of one tool: the higher one wins. Adds to `into` when given.
 */
function toolNeeds(
  detections: Detection[],
  tables: Tables,
  platform: Platform,
  onlyTools?: readonly string[],
  into: Map<string, { spec: ToolSpec; params: Params; stack: string }> = new Map(),
) {
  for (const d of detections) {
    const stack = tables.stacks.find((s) => s.id === d.id);
    for (const toolId of stack?.tools(d, platform) ?? []) {
      const spec = tables.tools[toolId];
      if (!spec) continue;
      if (onlyTools && !onlyTools.includes(toolId)) continue;
      const seen = into.get(toolId);
      if (!seen) into.set(toolId, { spec, params: { ...d.params }, stack: d.id });
      else seen.params = mergeParams(seen.params, d.params);
    }
  }
  return into;
}

/** One tool of a read-only check: on this computer (`present`) or not (`missing`, with the plain reason). */
export interface CheckedTool {
  id: string;
  name: string;
  stack: string;
  state: 'present' | 'missing';
  version?: string;
  note?: string;
}

/**
 * Which tools the detected stacks need and whether each is on this computer (in the same tool box the agents use).
 * Read-only: it runs only the tools' own checks and never the installer, a resolver or a dependency step.
 */
export async function checkTools(detections: Detection[], deps: EnsureDeps): Promise<CheckedTool[]> {
  const tables = deps.tables ?? { stacks: STACKS, tools: TOOLS };
  const out: CheckedTool[] = [];
  for (const [id, t] of toolNeeds(detections, tables, deps.platform)) {
    const { spec, params } = t;
    const undetermined = spec.undetermined?.(params);
    if (undetermined) {
      if (undetermined.status === 'failed')
        out.push({
          id,
          name: spec.name,
          stack: t.stack,
          state: 'missing',
          note: undetermined.detail.slice(0, 300),
        });
      continue;
    }
    if (spec.id === PLAYWRIGHT_TOOL_ID) {
      const r = chromiumRequestFor(params, deps.platform, process.arch);
      if (r.kind === 'skip') continue;
      if (r.kind === 'fail') {
        out.push({ id, name: spec.name, stack: t.stack, state: 'missing', note: r.message.slice(0, 300) });
        continue;
      }
    }
    const r = await probe(spec, params, deps);
    out.push({
      id,
      name: spec.name,
      stack: t.stack,
      state: r.ok ? 'present' : 'missing',
      ...(r.version ? { version: r.version.slice(0, 60) } : {}),
      ...(r.ok ? {} : { note: (r.detail ?? r.output).trim().slice(0, 300) || 'not found' }),
    });
  }
  return out;
}

/** Step 1 of `ensureEnvironment` (read-only): what the repositories use, shared with `planEnvironment`. */
async function detectRuns(p: EnvEnsurePayload, deps: EnsureDeps, tables: Tables, log: (l: string) => void) {
  const reports: ToolReport[] = [];
  const stackList: EnvironmentReport['stacks'] = [];
  const need = new Map<string, { spec: ToolSpec; params: Params; stack: string }>();
  const runs: Run[] = [];
  const emptyRepos: NonNullable<EnvironmentReport['emptyRepos']> = [];

  // 1. What the repositories use.
  for (const r of p.repos) {
    const repo = await deps.findRepo(r.remoteUrlNormalized);
    if (!repo) {
      reports.push({
        stack: 'repository',
        tool: r.name,
        status: 'failed',
        detail: `no local clone of ${r.name} on this computer`,
        fix: 'Clone the repository (Project settings, Repositories) and check again.',
      });
      continue;
    }
    // An empty repository (no commit in the clone or on origin) has no branch to start a card from: say so plainly, once.
    const start = deps.repoState
      ? await deps.repoState(repo.localPath, r.workingBranch).catch(() => null)
      : null;
    if (start?.empty) {
      emptyRepos.push({ repoId: r.repoId, name: r.name, branch: start.branch });
      reports.push({
        stack: 'repository',
        tool: r.name,
        status: 'failed',
        detail: 'the repository is empty: it has no commits yet',
        fix: `Create the first commit on ${start.branch} (one click on the desk), or push one yourself, then check again.`,
      });
      log(`${r.name}: empty repository (no commits); the first commit would go on ${start.branch}`);
      continue;
    }
    if (start?.branchMissing)
      log(
        `${r.name}: working branch ${start.branch} does not exist yet; the first card creates it from the default branch`,
      );
    // The project may live in a sub directory of the repository: detect and install from there.
    let projectDir = repo.localPath;
    try {
      const sub = normalizeProjectPath(r.projectPath);
      if (sub) projectDir = join(repo.localPath, sub);
    } catch {
      reports.push({
        stack: 'repository',
        tool: r.name,
        status: 'failed',
        detail: `the project path "${r.projectPath}" is not a relative sub directory`,
        fix: 'Change the project path in Project settings, Repositories (a folder inside the repository, no "..").',
      });
      continue;
    }
    if (projectDir !== repo.localPath && !isDirectory(projectDir)) {
      reports.push({
        stack: 'repository',
        tool: r.name,
        status: 'failed',
        detail: `the project path "${r.projectPath}" does not exist in the clone of ${r.name}`,
        fix: 'Correct the project path in Project settings, Repositories (or pull the branch that has it) and check again.',
      });
      continue;
    }
    const view = viewOf(projectDir, deps.platform);
    const detections: Detection[] = detectStacks(view).filter((d) =>
      tables.stacks.some((s) => s.id === d.id),
    );
    log(
      `${r.name}${projectDir !== repo.localPath ? ` (${r.projectPath})` : ''}: ${detections.map((d) => d.name).join(', ') || 'no known stack'}`,
    );
    runs.push({
      name: r.name,
      localPath: projectDir,
      detections,
      remote: r.remoteUrlNormalized,
      projectPath: projectDir === repo.localPath ? '.' : relative(repo.localPath, projectDir),
    });
    for (const d of detections) stackList.push({ id: d.id, name: d.name, repo: r.name });
    toolNeeds(detections, tables, deps.platform, deps.onlyTools, need);
  }

  for (const toolId of deps.extraTools ?? []) {
    const spec = tables.tools[toolId];
    if (!spec || need.has(toolId) || (deps.onlyTools && !deps.onlyTools.includes(toolId))) continue;
    need.set(toolId, { spec, params: pinParams(toolId, deps.extraToolVersions?.[toolId]), stack: 'extra' });
  }
  // A tester role without an E2E suite in these repositories: the browser is wanted, but it never decides Ready (the
  // repository has no Playwright to launch it, and agents are organisation-wide).
  const advisoryTools = new Set<string>();
  const pw = tables.tools[PLAYWRIGHT_TOOL_ID];
  if (
    p.testerRole &&
    pw &&
    !need.has(PLAYWRIGHT_TOOL_ID) &&
    (!deps.onlyTools || deps.onlyTools.includes(PLAYWRIGHT_TOOL_ID))
  ) {
    need.set(PLAYWRIGHT_TOOL_ID, { spec: pw, params: {}, stack: 'tester' });
    advisoryTools.add(PLAYWRIGHT_TOOL_ID);
  }
  return { reports, stackList, need, runs, emptyRepos, advisoryTools };
}

/** Steps 3 and 4 of `ensureEnvironment`: the dependency installs and the verdict. */
async function finishReport(
  p: EnvEnsurePayload,
  deps: EnsureDeps,
  tables: Tables,
  s: {
    reports: ToolReport[];
    stackList: EnvironmentReport['stacks'];
    runs: Run[];
    emptyRepos: NonNullable<EnvironmentReport['emptyRepos']>;
    advisory: Set<ToolReport>;
    done: Map<string, ToolReport>;
    log: (l: string) => void;
    logTail: string[];
  },
): Promise<EnsureReport> {
  const { reports, stackList, runs, emptyRepos, advisory, done, log, logTail } = s;
  // 3. D6: the project's own dependencies (pnpm/pip/dotnet restore ...), once its tools are in place.
  // quiet-approvals [D3]: a tools-only run never runs one; each is listed for the local yes instead
  const deferred: string[] = reports
    .filter((r) => r.status === 'needs_access' && r.detail === TOOLS_ONLY_DEFERRED)
    .map((r) => r.tool);
  const deferredTools = [...deferred]; // only tools so far: no dependency item is pushed yet
  const deferredDeps: Record<string, string> = {};
  const waitingOnTools: Record<string, string[]> = {};
  if (deps.toolsOnly) {
    if (deps.installDependencies !== false && !deps.onlyTools) {
      // A12.4: the repositories accepted at setup install here, but only when every tool is in place (a deferred tool
      // holds the command anyway, and the replay after the yes runs everything)
      const allowed = deferred.length === 0 ? runs.filter((r) => deps.depsAllowed?.(r.remote) === true) : [];
      if (allowed.length)
        reports.push(...(await installDependencies(allowed, tables, p.access, done, deps, log)));
      for (const run of runs) {
        if (allowed.includes(run)) continue;
        const accepted = deps.depsAllowed?.(run.remote) === true; // held only because a tool is deferred
        for (const d of run.detections) {
          const stack = tables.stacks.find((x) => x.id === d.id);
          for (const step of stack?.deps?.(d, deps.platform) ?? []) {
            const item = runs.length > 1 ? `${step.name} (${run.name})` : step.name;
            deferred.push(item);
            if (accepted && deferredTools.length) waitingOnTools[item] = deferredTools;
            else deferredDeps[item] = run.name;
          }
        }
      }
    }
  } else if (deps.installDependencies !== false)
    reports.push(...(await installDependencies(runs, tables, p.access, done, deps, log)));

  // The .NET SDKs agents will see: one line in the report (Workstations / Development environment).
  const dn = deps.dotnet?.();
  if (dn?.chosen && stackList.some((s) => s.id.startsWith('dotnet')))
    reports.unshift({
      stack: 'dotnet',
      tool: '.NET SDKs',
      status: 'ok',
      version: dn.chosen.sdks.join(', '),
      detail: `(${shortPath(dn.chosen.root)})`,
    });

  // 4. The verdict.
  const deciding = reports.filter((r) => !advisory.has(r));
  const state: EnvironmentReport['state'] = deciding.some((r) => r.status === 'needs_access')
    ? 'needs_access'
    : deciding.some((r) => r.status === 'failed' || r.status === 'missing')
      ? 'failed'
      : 'ready';
  const problems = deciding.filter(
    (r) => r.status === 'needs_access' || r.status === 'failed' || r.status === 'missing',
  );
  // advisory items never change the verdict, but the owner is told
  const ownerNotes = [...advisory]
    .filter((r) => r.status === 'needs_access' || r.status === 'failed')
    .map((r) => `${r.tool}${r.detail ? ` (${r.detail})` : ''}`);
  const summary =
    state === 'ready'
      ? (stackList.length
          ? `Ready: ${[...new Set(stackList.map((s) => s.name))].join(', ')} (${reports.map((r) => `${r.tool}${r.version ? ` ${r.version}` : ''}`).join(', ')})`
          : 'Ready: no toolchain to prepare (no known stack found in the repositories)') +
        (ownerNotes.length ? `; needs the owner: ${ownerNotes.join('; ')}`.slice(0, 600) : '')
      : `${state === 'needs_access' ? 'Needs access' : 'Not ready'}: ${problems
          .map((r) => `${r.tool}${r.detail ? ` (${r.detail})` : ''}`)
          .join('; ')}`.slice(0, 1900);
  return {
    state,
    stacks: stackList,
    tools: reports,
    summary,
    logTail,
    ...(emptyRepos.length ? { emptyRepos } : {}),
    ...(deps.toolsOnly && deferred.length ? { deferred } : {}),
    ...(deps.toolsOnly && deferred.length && Object.keys(deferredDeps).length ? { deferredDeps } : {}),
    ...(deps.toolsOnly && deferred.length && Object.keys(waitingOnTools).length ? { waitingOnTools } : {}),
  };
}

/** The program a dependency step runs: a repository script (`./mvnw`, a Windows `.cmd` path) resolved in `dir`, else the command. */
export function depCommand(step: DepStep, dir: string): string {
  const cmd = step.cmd.startsWith('./') || step.cmd.includes('\\') ? join(dir, step.cmd) : step.cmd;
  return isAbsolute(cmd) ? cmd : step.cmd;
}

/**
 * D6: runs each detected stack's dependency steps in the repository folder (`pnpm install`, `dotnet restore`, pip into
 * `.venv`, `go mod download`, `cargo fetch`, ...). A step waits for its tools; nothing runs unless the manager allowed
 * installing. A failing install makes the environment "failed" with the log tail, like a failing tool install.
 */
async function installDependencies(
  runs: Run[],
  tables: { stacks: typeof STACKS; tools: Record<string, ToolSpec> },
  access: DevOpsAccess,
  done: Map<string, ToolReport>,
  deps: EnsureDeps,
  log: (l: string) => void,
): Promise<ToolReport[]> {
  const out: ToolReport[] = [];
  for (const run of runs) {
    for (const d of run.detections) {
      const stack = tables.stacks.find((s) => s.id === d.id);
      for (const step of stack?.deps?.(d, deps.platform) ?? []) {
        const tool = runs.length > 1 ? `${step.name} (${run.name})` : step.name;
        const base = { stack: d.id, tool };
        const blocker = (step.after ?? [])
          .map((a) => done.get(a))
          .find((r) => r && r.status !== 'ok' && r.status !== 'installed');
        // A tool that is not fine already says so in the report; its dependency steps just do not run.
        if (blocker) break;
        if (!access.allowInstall) {
          out.push({
            ...base,
            status: 'skipped',
            detail: 'dependencies are installed only when "Install packages and tools" is allowed',
          });
          break;
        }
        // R18-S: only installs proven to run no repository code run by themselves
        const plan = planInstall(
          step,
          run.localPath,
          run.remote,
          deps.installScriptsAllowed?.(run.remote) ?? false,
        );
        if (!plan.ok) {
          log(`  refused: ${plan.reason}`);
          out.push({
            ...base,
            status: 'failed',
            detail: plan.reason.slice(0, 500),
            fix: allowScriptsHint(run.remote),
          });
          break;
        }
        // grouped approvals: a dependency step runs only as exactly approved (repo, folder, command, lockfile), unless the
        // repository's installs were accepted at setup (A12.4 `depsAllowed`, Standard only)
        if (deps.approvedActions && deps.depsAllowed?.(run.remote) !== true) {
          const action = depsAction(run, step, plan.args, plan.scriptFree);
          if (!deps.approvedActions.has(action.hash)) {
            log(`  not run, ${CHANGED_SINCE_APPROVAL}: ${action.label}`);
            out.push({ ...base, status: 'needs_access', detail: CHANGED_SINCE_APPROVAL });
            break;
          }
          log(`  running the approved ${action.label} [${action.hash.slice(0, 12)}]`);
        }
        // tool-pin-lib S8/S4: the toolchain a rust-toolchain file names is installed in the recipe box first (the deps box
        // has every tool folder read-only, so the rustup proxy could not install it there)
        if (step.cmd === 'cargo') {
          const rust = await ensureRustToolchain(run.localPath, deps, log);
          if (rust) {
            out.push({ ...base, ...rust });
            break;
          }
        }
        log(`$ (${run.name}) ${step.cmd} ${plan.args.join(' ')}`);
        const dotnetEnv = dotnetRunEnv(step.cmd, deps);
        const depsExec = deps.depsExec ? deps.depsExec(run.remote, run.localPath) : deps.exec;
        const timeoutMs = deps.dependencyTimeoutMs ?? DEPENDENCY_INSTALL_TIMEOUT_MS;
        const r = await depsExec.run(depCommand(step, run.localPath), plan.args, {
          cwd: run.localPath,
          timeoutMs,
          needsDns: true,
          ...dotnetEnv,
          ...(Object.keys(plan.env).length
            ? { env: { ...('env' in dotnetEnv ? dotnetEnv.env : {}), ...plan.env } }
            : {}),
        });
        for (const line of `${r.stdout}\n${r.stderr}`.split('\n').slice(-8))
          if (line.trim()) log(`  ${line.trim()}`);
        if (r.exitCode === 0) {
          out.push({ ...base, status: 'installed', detail: `ran in ${run.name}` });
          continue;
        }
        if (r.timedOut) {
          const last = lastLine(r.stderr) || lastLine(r.stdout) || 'no output';
          const msg = `dependency install for ${run.name} stopped after ${duration(timeoutMs)}: ${last}`;
          log(`  ${msg}`);
          out.push({
            ...base,
            status: 'failed',
            detail: msg.slice(0, 500),
            fix: `Run "${step.cmd} ${step.args.join(' ')}" in ${run.localPath} to see why it is slow, then check again.`,
          });
          break;
        }
        log(`  exit ${r.exitCode}`);
        out.push({
          ...base,
          status: 'failed',
          detail: tail(r.stderr || r.stdout) || `exit code ${r.exitCode}`,
          fix: isNoDns(r.stderr)
            ? NO_DNS_FIX
            : `Run "${step.cmd} ${step.args.join(' ')}" in ${run.localPath}, then check again.`,
        });
        break; // later steps of this stack depend on this one
      }
    }
  }
  return out;
}

const RUST_CHANNEL = /^(stable|beta|nightly(-\d{4}-\d{2}-\d{2})?|\d+\.\d+(\.\d+)?)$/;
const RUST_COMPONENT = /^[a-z0-9_-]+$/;
const RUST_TARGET = /^[a-z0-9_]+(-[a-z0-9_.]+){1,4}$/;

export type RustToolchainRequest =
  | { channel: string; components: string[]; targets: string[] }
  | { refused: string }
  | null;

/**
 * tool-pin-lib S8/S4: what `rust-toolchain.toml` (or the legacy `rust-toolchain` file) asks for, validated: the channel,
 * its components and targets. null: no file. Anything else it says (a path toolchain, a bad name) is refused.
 */
export function rustToolchainRequest(dir: string): RustToolchainRequest {
  let text: string | null = null;
  let legacy = false;
  for (const [f, isLegacy] of [
    ['rust-toolchain.toml', false],
    ['rust-toolchain', true],
  ] as const) {
    const r = readPlainSmallFile(join(dir, f), RUST_FILE_MAX);
    if (r === 'absent') continue;
    // review B1: a link, FIFO, device or large file is refused without reading it (a repository could point it at a
    // secret, or block the runner)
    if (r === 'refused') return { refused: `${f} is not a plain file of at most 64 KB` };
    text = r;
    legacy = isLegacy;
    break;
  }
  if (text === null) return null;
  const trimmed = text.trim();
  // the legacy file may hold a bare channel. Review B1: no text of the file goes into a message
  if (legacy && !trimmed.includes('=') && !trimmed.includes('['))
    return RUST_CHANNEL.test(trimmed)
      ? { channel: trimmed, components: [], targets: [] }
      : { refused: 'rust-toolchain names something that is not a release channel' };
  if (/^\s*path\s*=/m.test(text)) return { refused: 'the rust toolchain file names a local toolchain path' };
  const channel = /^\s*channel\s*=\s*"([^"]*)"/m.exec(text)?.[1];
  if (!channel || !RUST_CHANNEL.test(channel))
    return { refused: 'the rust toolchain file names a channel that is not a release channel' };
  const list = (key: string): string[] => {
    const m = new RegExp(`^\\s*${key}\\s*=\\s*\\[([^\\]]*)\\]`, 'm').exec(text as string);
    return m ? [...(m[1] ?? '').matchAll(/"([^"]*)"/g)].map((x) => x[1] ?? '') : [];
  };
  const components = list('components');
  const targets = list('targets');
  if (components.some((c) => !RUST_COMPONENT.test(c)) || targets.some((t) => !RUST_TARGET.test(t)))
    return { refused: 'the rust toolchain file names a component or target that is not valid' };
  return { channel, components, targets };
}

const RUST_FILE_MAX = 64 * 1024;

/**
 * Review B1: a repository file read without following links: `absent`, `refused` (a link, FIFO, device or anything but a
 * regular file, or larger than `max`), or its text. Opened with O_NOFOLLOW and O_NONBLOCK and fstat'ed again, so a
 * file swapped for a FIFO between the checks cannot block the runner; at most `max` bytes are read.
 */
export function readPlainSmallFile(p: string, max: number): string | 'absent' | 'refused' {
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(p);
  } catch {
    return 'absent';
  }
  if (!st.isFile() || st.size > max) return 'refused';
  let fd: number;
  try {
    fd = openSync(p, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return 'refused';
  }
  try {
    const f = fstatSync(fd);
    if (!f.isFile() || f.size > max) return 'refused';
    const buf = Buffer.alloc(max + 1);
    let off = 0;
    for (;;) {
      const n = readSync(fd, buf, off, buf.length - off, off);
      if (n === 0) break;
      off += n;
      if (off > max) return 'refused';
    }
    return buf.subarray(0, off).toString('utf8');
  } catch {
    return 'refused';
  } finally {
    closeSync(fd);
  }
}

/** Installs the toolchain the project's rust-toolchain file names (recipe box); a report when it cannot, else null. */
async function ensureRustToolchain(
  dir: string,
  deps: EnsureDeps,
  log: (l: string) => void,
): Promise<Pick<ToolReport, 'status' | 'detail' | 'fix'> | null> {
  const req = rustToolchainRequest(dir);
  if (!req) return null;
  if ('refused' in req)
    return {
      status: 'failed',
      detail: req.refused,
      fix: 'Name a release channel (stable, beta, nightly[-YYYY-MM-DD] or a version) in rust-toolchain.toml, or install the toolchain yourself, then check again.',
    };
  const args = [
    'toolchain',
    'install',
    req.channel,
    '--profile',
    'minimal',
    ...req.components.flatMap((c) => ['-c', c]),
    ...req.targets.flatMap((t) => ['-t', t]),
  ];
  log(`$ rustup ${args.join(' ')}`);
  const r = await deps.exec.run('rustup', args, {
    timeoutMs: 30 * 60_000,
    needsDns: true,
    ...dotnetRunEnv('rustup', deps),
  });
  for (const line of `${r.stdout}\n${r.stderr}`.split('\n').slice(-6))
    if (line.trim()) log(`  ${line.trim()}`);
  if (r.exitCode === 0) return null;
  return {
    status: 'failed',
    detail: tail(r.stderr || r.stdout) || `exit code ${r.exitCode}`,
    fix: isNoDns(r.stderr) ? NO_DNS_FIX : `Run "rustup ${args.join(' ')}" yourself, then check again.`,
  };
}

function mergeParams(a: Params, b: Params): Params {
  const out: Params = { ...a };
  for (const [k, v] of Object.entries(b)) {
    if (v === undefined) continue;
    const cur = out[k];
    if (k === 'tfmMajors' && cur !== undefined)
      out[k] = [...new Set(`${cur},${v}`.split(','))].sort((a, b) => Number(a) - Number(b)).join(',');
    // every wrapper of every repository is set up (or its refusal shown), never only one of them
    else if ((k === 'gradleWrappers' || k === 'gradleWrapperRefused') && cur !== undefined)
      out[k] = mergeWrapperList(cur, v);
    else if (cur === undefined) out[k] = v;
    else if (/^\d+(\.\d+)*$/.test(cur) && /^\d+(\.\d+)*$/.test(v) && !versionAtLeast(cur, v)) out[k] = v;
  }
  return out;
}

/** Runs the tool's checks: the first that works says the version. */
async function probe(
  spec: ToolSpec,
  params: Params,
  deps: EnsureDeps,
): Promise<{ ok: boolean; version?: string; output: string; detail?: string }> {
  // card 21: the runner asks the daemon itself (see `pingDockerDaemon`); a failure carries the real cause
  if (spec.id === 'docker-daemon' && deps.dockerDaemon) {
    const d = await deps.dockerDaemon().catch(
      (e: unknown): DockerDaemonResult => ({
        ok: false,
        cause: e instanceof Error ? e.message : String(e),
      }),
    );
    return d.ok
      ? { ok: true, version: d.version, output: '', detail: `via ${d.socket}` }
      : { ok: false, output: d.cause };
  }
  // the runner's own copy, verified against its record (no network, nothing of the repository run)
  if (spec.id === GRADLE_WRAPPER_TOOL_ID) return probeWrappers(params, deps.gradleWrapper);
  if (spec.id === 'dotnet-sdk' && deps.dotnet) {
    const { sel, gap } = dotnetPlan(params, deps);
    const top = sel.chosen?.sdks.at(-1);
    const where = sel.chosen ? ` in ${shortPath(sel.chosen.root)} (has ${sel.chosen.sdks.join(', ')})` : '';
    return gap.problems.length
      ? { ok: false, ...(top ? { version: top } : {}), output: `${gap.problems.join('; ')}${where}` }
      : { ok: true, ...(top ? { version: top } : {}), output: '' };
  }
  let output = '';
  for (const c of spec.checks(params, deps.platform, rootOf(deps))) {
    const r = await deps.exec.run(c.cmd, c.args, { timeoutMs: 60_000, ...dotnetRunEnv(c.cmd, deps) });
    output = `${r.stdout}\n${r.stderr}`;
    if (r.exitCode !== 0) continue;
    if (c.contains && !containsToken(output, c.contains)) continue;
    const version = c.version ? (c.version.exec(output)?.[1] ?? undefined) : undefined;
    // a known-vulnerable version names its reason (and the fixed release) before the plain minimum
    const refused = version ? spec.refuseVersion?.(version) : null;
    if (refused) return { ok: false, version, output: `found ${version}: ${refused}` };
    const want = spec.minVersion?.(params);
    if (want && version && !versionAtLeast(version, want))
      return { ok: false, version, output: `found ${version}, need ${want} or newer` };
    // card 21: a tool that needs a companion (npm beside Node.js) counts only with it
    for (const q of spec.requires?.(params, deps.platform) ?? []) {
      const rq = await deps.exec.run(q.cmd, q.args, { timeoutMs: 60_000, ...dotnetRunEnv(q.cmd, deps) });
      if (rq.exitCode !== 0)
        return {
          ok: false,
          ...(version ? { version } : {}),
          output: `${basename(q.cmd)} is missing beside ${spec.name}${version ? ` ${version}` : ''}`,
        };
    }
    return { ok: true, ...(version ? { version } : {}), output };
  }
  return { ok: false, output: tail(output) || 'not found' };
}

/** A workload id as a whole word on a line (`maui` must not match `maui-android`). */
function containsToken(output: string, token: string): boolean {
  return output.split('\n').some((l) => l.trim().split(/\s+/)[0] === token);
}

async function ensureTool(
  _toolId: string,
  t: { spec: ToolSpec; params: Params; stack: string },
  access: DevOpsAccess,
  detected: DetectedManager[],
  deps: EnsureDeps,
  log: (l: string) => void,
  done: Map<string, ToolReport>,
): Promise<ToolReport> {
  const { spec, params, stack } = t;
  const base = { stack, tool: spec.name };
  // The repository's requirement could not be read (or the build supplies it): say so before anything else, so an
  // unknown requirement is reported even while a prerequisite is still missing.
  const undetermined = spec.undetermined?.(params);
  if (undetermined) {
    log(`${spec.name}: ${undetermined.detail}`);
    return { ...base, ...undetermined };
  }
  const blocker = (spec.after ?? [])
    .map((a) => done.get(a))
    .find((r) => r && r.status !== 'ok' && r.status !== 'installed');
  if (blocker) return { ...base, status: 'skipped', detail: `waiting for ${blocker.tool}` };
  // tool-pin-lib B1: nothing runs from (or into) a tool folder that changed outside Guildwise's own installs
  if (deps.allowInstalls === false)
    return {
      ...base,
      status: 'failed',
      detail: TOOL_FOLDER_CHANGED,
      fix: 'Run the command shown on the Desk on this computer to see what changed, then check again.',
    };

  // Playwright's Chromium on a platform with no pinned download: nothing to check or install (never a failure)
  let chromiumRevision: string | undefined;
  if (spec.id === PLAYWRIGHT_TOOL_ID) {
    const r = chromiumRequestFor(params, deps.platform, process.arch);
    if (r.kind === 'skip') return { ...base, status: 'skipped', detail: r.message };
    if (r.kind === 'fail') return { ...base, status: 'failed', detail: r.message };
    chromiumRevision = r.build.revision;
  }
  const before = await probe(spec, params, deps);
  if (before.ok && chromiumRevision) {
    // An install made before DEPENDENCIES_VALIDATED was an install marker: fill it in here, under the ensure lock,
    // so the tool folder pin taken when this run ends holds it before any Playwright launch can create it.
    try {
      const wrote = completeChromiumMarkers(playwrightBrowsersPath(rootOf(deps)), chromiumRevision);
      if (wrote.length) log(`${spec.name}: completed the browser folder (${wrote.join(', ')})`);
    } catch (err) {
      log(`${spec.name}: could not complete the browser folder: ${(err as Error).message}`);
    }
  }
  if (before.ok) {
    log(
      `${spec.name}: ok${before.version ? ` ${before.version}` : ''}${before.detail ? ` ${before.detail}` : ''}`,
    );
    // Another project using a tool the manager installed: Settings > Tools lists every project that uses it.
    if (deps.toolManager) {
      try {
        deps.toolManager.manager.noteUsed(spec.id, before.version, deps.toolManager.ctx.projectId);
      } catch (err) {
        log(`${spec.name}: could not record the project: ${(err as Error).message}`);
      }
    }
    return {
      ...base,
      status: 'ok',
      ...(before.version ? { version: before.version } : {}),
      ...(before.detail ? { detail: before.detail } : {}),
    };
  }
  // card 21 (strict): Guildwise's own Node.js is not there yet; say which system Node.js is passed over, if any
  const strictNode = spec.id === 'node' && ownNode(params, deps.platform);
  if (strictNode && !before.version) {
    const sys = await deps.exec.run('node', ['--version'], { timeoutMs: 60_000 });
    const v = sys.exitCode === 0 ? /(\d+(?:\.\d+){0,3})/.exec(sys.stdout)?.[1] : undefined;
    before.output = `Node.js ${params.nodeVersion} is pinned: Guildwise's own Node.js is not installed yet (${v ? `the system Node.js ${v} is not used` : 'a system Node.js is not used'})`;
  }
  log(`${spec.name}: missing (${before.output})`);
  const manualBase = spec.manual?.(params, deps.platform);
  // Whatever DevOps installs for the agents has to be registered, or the sandbox cannot see it. Not Guildwise's own Node.js
  // (card 21): nobody installs that by hand.
  const manual =
    manualBase &&
    !spec.docker &&
    !strictNode &&
    spec.id !== PLAYWRIGHT_TOOL_ID &&
    spec.id !== GRADLE_WRAPPER_TOOL_ID
      ? `${manualBase}. Then register it for the agents: aom toolchain add <name> --bin <its bin folder> (a user-space install is best; .NET under ~/.dotnet is found automatically).`.slice(
          0,
          900,
        )
      : manualBase;
  const needsAccess = (why: string, fix: string): ToolReport => ({
    ...base,
    status: 'needs_access',
    detail: why,
    fix: manual && !strictNode && !fix.includes(manual) ? `${fix} Or do it yourself: ${manual}` : fix,
  });

  // Docker's daemon refusing the runner user is the installer's business, not something DevOps installs.
  if (spec.id === 'docker-daemon' && /permission denied/i.test(before.output))
    return {
      ...base,
      status: 'failed',
      detail: "the Guildwise app's user may not use Docker (permission denied)",
      fix: DOCKER_BY_INSTALLER,
    };
  // card 21: the runner's own daemon check failed: say why (no socket, not running, ...), not "system dependency"
  if (spec.id === 'docker-daemon' && deps.dockerDaemon)
    return { ...base, status: 'failed', detail: before.output, ...(manual ? { fix: manual } : {}) };

  // What may run: the user-space install (checksum verified) and steps the runner user runs itself.
  const recipes = spec.recipes(params, deps.platform);
  const picked = pickResolver(spec, params, deps, before.output, recipes, detected, base);
  if ('report' in picked) return picked.report;
  let resolver = picked.resolver;
  const steps = recipes.any;
  if (!resolver && !steps?.length) return systemDependency(base, recipes, detected, deps.platform, manual);
  // quiet-approvals [D3]: a tools-only run downloads only through a checksum-verified resolver
  if (deps.toolsOnly && !resolver) return { ...base, status: 'needs_access', detail: TOOLS_ONLY_DEFERRED };

  // The tool manager decides who may install this tool (organization policy, capped by this computer's own level).
  // The version the project needs decides whether the trusted entry serves it (id and version, never the id alone); the
  // probe above failed, so a stored record of the tool is not taken as proof that it is there.
  let approvedOffList = false;
  let approvedRequestId: string | undefined;
  const wanted = spec.minVersion?.(params);
  if (deps.toolManager && resolver) {
    const tm = deps.toolManager;
    const need = { id: spec.id, label: spec.name, missing: true, ...(wanted ? { version: wanted } : {}) };
    const out = (await tm.manager.ensure([need], tm.ctx))[0];
    if (out?.status === 'held')
      return {
        ...base,
        status: 'needs_access',
        detail: `Waiting for your answer on the Desk: install ${spec.name}`,
      };
    if (out?.status === 'declined')
      return {
        ...base,
        status: 'needs_access',
        detail: `You said no to installing ${spec.name} on the Desk.`,
      };
    if (out?.status === 'refused')
      return {
        ...base,
        status: 'failed',
        detail:
          "Not installed: your organization's tool policy is Never install. Agents work with what is there.",
      };
    if (out?.status === 'failed') return { ...base, status: 'failed', detail: out.detail };
    if (out?.status === 'installed' || out?.status === 'reused') {
      const done = await probe(spec, params, deps);
      return done.ok
        ? {
            ...base,
            status: out.status === 'installed' ? 'installed' : 'ok',
            ...(done.version ? { version: done.version } : {}),
          }
        : { ...base, status: 'failed', detail: done.output || 'still not found after installing' };
    }
    approvedOffList = out?.status === 'approved';
    if (out?.status === 'approved' && out.requestId) approvedRequestId = out.requestId;
  }

  if (!access.allowInstall && !approvedOffList)
    return needsAccess(
      before.output,
      `Turn on "Install packages and tools" for this computer's DevOps engineer (website, Computers page), then check again.`,
    );
  if (spec.docker && !access.allowDocker)
    return needsAccess(
      before.output,
      'Allow "Docker" for this workstation\'s DevOps engineer, then check again.',
    );

  let how = 'its official installer';
  let lastErr = '';
  const installer = deps.userInstaller ?? createUserInstaller();
  const blocked = resolver ? (deps.userInstallBlocked?.() ?? null) : null;
  if (blocked) return { ...base, status: 'failed', detail: blocked };
  // grouped approvals: only the exact download the owner approved runs (resolved once, installed from that plan)
  const changed: ToolReport = { ...base, status: 'needs_access', detail: CHANGED_SINCE_APPROVAL };
  if (deps.approvedActions && resolver && !deps.toolDownloadsOk) {
    let resolved: UserInstallPlan | null;
    try {
      if (!installer.resolve) return changed;
      resolved = await installer.resolve(resolver, params);
    } catch (err) {
      return {
        ...base,
        status: 'failed',
        detail: (err instanceof Error ? err.message : String(err)).slice(0, 600),
      };
    }
    if (resolved) {
      const action = toolAction(spec, resolved);
      if (!deps.approvedActions.has(action.hash)) {
        log(`${spec.name}: not installed, ${CHANGED_SINCE_APPROVAL}: ${action.label}`);
        return changed;
      }
      const plan = resolved;
      resolver = async () => plan;
      log(`${spec.name}: installing the approved ${action.label} [${action.hash.slice(0, 12)}]`);
    } else resolver = undefined;
  }
  if (deps.approvedActions && !resolver && steps?.length && !deps.toolsOnly) {
    const action = recipeToolAction(spec, params, steps);
    if (!deps.approvedActions.has(action.hash)) {
      log(`${spec.name}: not installed, ${CHANGED_SINCE_APPROVAL}: ${action.label}`);
      return changed;
    }
  }
  // An install the manager let through that fails is recorded, so Settings > Tools shows its failed state.
  const noteFailed = (detail: string) => {
    if (!approvedOffList || !deps.toolManager) return;
    try {
      deps.toolManager.manager.noteFailed(spec.id, detail, deps.toolManager.ctx, wanted);
    } catch (err) {
      log(`${spec.name}: could not record the failure: ${(err as Error).message}`);
    }
  };
  const result = resolver ? await installer.install(spec.id, resolver, params, log) : null;
  if (result) {
    if (!result.ok) {
      noteFailed(result.detail);
      return { ...base, status: 'failed', detail: result.detail, ...(manual ? { fix: manual } : {}) };
    }
    how = "a checksum-verified download into the runner's toolchains folder";
  } else if (steps?.length && !deps.toolsOnly) {
    if (deps.approvedActions && !deps.approvedActions.has(recipeToolAction(spec, params, steps).hash))
      return changed;
    for (const step of steps) {
      log(`$ ${step.cmd} ${step.args.join(' ')}`);
      const r = await deps.exec.run(step.cmd, step.args, {
        timeoutMs: 30 * 60_000,
        needsDns: true,
        ...dotnetRunEnv(step.cmd, deps),
      });
      for (const line of `${r.stdout}\n${r.stderr}`.split('\n').slice(-12))
        if (line.trim()) log(`  ${line.trim()}`);
      if (r.exitCode !== 0) {
        lastErr = tail(r.stderr || r.stdout) || `exit code ${r.exitCode}`;
        log(`  exit ${r.exitCode}`);
        break;
      }
    }
  } else return systemDependency(base, recipes, detected, deps.platform, manual);
  const after = await probe(spec, params, deps);
  if (after.ok) {
    log(`${spec.name}: installed${after.version ? ` ${after.version}` : ''}`);
    if (approvedOffList && deps.toolManager)
      deps.toolManager.manager.noteInstalled(
        spec.id,
        spec.name,
        after.version ?? '',
        rootOf(deps),
        deps.toolManager.ctx.projectId,
        approvedRequestId,
      );
    return {
      ...base,
      status: 'installed',
      ...(after.version ? { version: after.version } : {}),
      detail: `installed with ${how}`,
    };
  }
  const failed = lastErr || after.output || 'still not found after installing';
  noteFailed(failed);
  return {
    ...base,
    status: 'failed',
    detail: failed,
    ...(isNoDns(lastErr) ? { fix: NO_DNS_FIX } : manual ? { fix: manual } : {}),
  };
}

/**
 * The checksum-verified resolver of a tool (the .NET roots decide where an SDK or workload goes), or the report when
 * the tool cannot be installed by Guildwise at all. Shared by the run and the planning pass, so both resolve alike.
 */
function pickResolver(
  spec: ToolSpec,
  params: Params,
  deps: EnsureDeps,
  beforeOutput: string,
  recipes: Partial<Record<string, Step[]>>,
  detected: DetectedManager[],
  base: { stack: string; tool: string },
): { resolver: UserInstallResolver | undefined } | { report: ToolReport } {
  const manualBase = spec.manual?.(params, deps.platform);
  const before = { output: beforeOutput };
  let resolver: UserInstallResolver | undefined = spec.userInstall;
  if (spec.id === GRADLE_WRAPPER_TOOL_ID) {
    if (!deps.gradleWrapper)
      return {
        report: { ...base, status: 'failed', detail: 'not set up: this check has no runner Gradle cache' },
      };
    resolver = gradleWrapperUserInstall(deps.gradleWrapper);
  }
  if (spec.id === 'dotnet-sdk' && deps.dotnet && deps.platform !== 'win32') {
    // tool-pin-lib Decision 3: into the root the agents use when it is the Guildwise tool folder's own; any other root
    // (`~/.dotnet`, a system root) is read-only to Guildwise, so the SDKs the project needs go into `<root>/dotnet`, which
    // the agents then prefer. A configured root outside it is the owner's to fill.
    const { sel, gap } = dotnetPlan(params, deps);
    const own = join(rootOf(deps), 'dotnet');
    const chosenRoot = sel.chosen?.root;
    const ownChosen = !!chosenRoot && underDir(chosenRoot, rootOf(deps));
    if (chosenRoot && !ownChosen && sel.reason === 'config')
      return {
        report: {
          ...base,
          status: 'failed',
          detail: `the configured .NET root ${shortPath(chosenRoot)} is not Guildwise's own (${before.output})`,
          fix: `Install the SDK into ${chosenRoot} yourself${ownerCommand(recipes, detected) ? ` (${ownerCommand(recipes, detected)})` : ''}, or set dotnetRoot in the runner's config.json to ${own} so DevOps installs it there, then check again.`,
        },
      };
    const target = ownChosen ? gap : dotnetGaps(inspectDotnetRoot(own) ?? undefined, dotnetNeeds(params));
    const sdk = target.channels.length
      ? target.channels
      : target.runtimeChannels.length
        ? []
        : [`${params.sdkMajor ?? '8'}.0`];
    resolver = dotnetUserInstall(ownChosen ? chosenRoot : undefined, sdk, target.runtimeChannels);
  }
  // tool-pin-lib Decision 3: a workload goes into the chosen root, which must be Guildwise's own (the others are read-only)
  if (spec.id.startsWith('dotnet-workload-') && deps.dotnet && deps.platform !== 'win32') {
    const chosenRoot = deps.dotnet().chosen?.root;
    if (chosenRoot && !underDir(chosenRoot, rootOf(deps)))
      return {
        report: {
          ...base,
          status: 'failed',
          detail: `the .NET root ${shortPath(chosenRoot)} is the computer's own, which Guildwise does not change (${before.output})`,
          fix: `Run "${manualBase ?? spec.name}" yourself, or set dotnetRoot in the runner's config.json to ${join(rootOf(deps), 'dotnet')} so DevOps installs .NET and its workloads there, then check again.`,
        },
      };
  }
  return { resolver };
}

/**
 * One report for Chromium's missing system libraries (`ldd` of the installed executable, Linux only), with the exact
 * command for this machine. null: none missing, or it could not be checked. Guildwise installs no system package.
 */
async function chromiumLibraryReport(
  params: Params,
  detected: DetectedManager[],
  deps: EnsureDeps,
  log: (l: string) => void,
): Promise<ToolReport | null> {
  const version = playwrightVersionFor(params);
  if (!version) return null;
  return chromiumLibraryCheck({
    version,
    exec: deps.exec,
    platform: deps.platform,
    root: rootOf(deps),
    detected,
    ...(deps.osRelease ? { osRelease: deps.osRelease } : {}),
    log,
  });
}

/**
 * The missing-libraries check for an installed Playwright Chromium of `version` (shared by the environment check and
 * setup, so both show the same text). Linux only. null: not Linux, no pinned build, none missing, or no `ldd`.
 * `detected` absent: the package managers are probed (only to name the owner's command; nothing is installed).
 */
export async function chromiumLibraryCheck(o: {
  version: string;
  exec: Executor;
  platform: Platform;
  root?: string;
  arch?: string;
  detected?: DetectedManager[];
  osRelease?: () => string | null;
  log: (l: string) => void;
}): Promise<ToolReport | null> {
  if (o.platform !== 'linux') return null;
  const b = chromiumBuildFor(o.version, o.platform, o.arch ?? process.arch);
  if (!b.ok) return null;
  const exe = join(playwrightBrowsersPath(o.root), b.folder, b.exe);
  const missing = await missingChromiumLibraries(o.exec, exe).catch(() => null);
  if (missing === null) {
    o.log('Chromium system libraries: not checked (no ldd here)');
    return null;
  }
  if (!missing.length) return null;
  o.log(`Chromium system libraries missing: ${missing.join(', ')}`);
  const detected = o.detected ?? (await detectManagers(o.exec, o.platform));
  return chromiumLibrariesReport(missing, detected, o.osRelease ? o.osRelease() : readOsRelease());
}

function readOsRelease(): string | null {
  try {
    return readFileSync('/etc/os-release', 'utf8');
  } catch {
    return null;
  }
}

/** The single advisory item for missing Chromium libraries: what is missing and the owner's command for this machine. */
export function chromiumLibrariesReport(
  missing: string[],
  detected: DetectedManager[],
  osRelease: string | null,
): ToolReport {
  const shown =
    missing.slice(0, 12).join(', ') + (missing.length > 12 ? ` and ${missing.length - 12} more` : '');
  const manager = detected.find((m) => ['apt', 'dnf', 'yum', 'pacman', 'zypper', 'apk'].includes(m.id));
  const { packages } = manager ? chromiumPackages(missing, manager.id, osRelease) : { packages: [] };
  const cmd = packages.length
    ? ownerCommand(pkg(manager?.id === 'yum' ? 'dnf' : (manager?.id ?? 'apt'), ...packages), detected)
    : undefined;
  return {
    stack: 'playwright',
    tool: 'Chromium system libraries',
    status: 'needs_access',
    detail: `system libraries missing for Chromium: ${shown}`,
    fix: cmd
      ? `Ask the machine owner to run: ${cmd} (Guildwise does not install system packages), then check again.`
      : `Ask the machine owner to install the missing libraries with the package manager of this machine (Guildwise does not install system packages), then check again.`,
  };
}

/**
 * The owner's command for the system packages of a tool, for the first package manager found here (`sudo` where that
 * manager needs root). Shown only; never run.
 */
export function ownerCommand(
  recipes: Partial<Record<string, Step[]>>,
  detected: DetectedManager[],
): string | undefined {
  for (const m of detected) {
    const steps = recipes[m.id];
    if (!steps?.length) continue;
    return steps
      .map((s) => `${m.needsRoot ? 'sudo ' : ''}${s.cmd === m.cmd ? m.path : s.cmd} ${s.args.join(' ')}`)
      .join(' && ');
  }
  return undefined;
}

/** A tool only a system package provides: `failed`, with the command the machine owner can run. */
function systemDependency(
  base: { stack: string; tool: string },
  recipes: Partial<Record<string, Step[]>>,
  detected: DetectedManager[],
  platform: Platform,
  manual: string | undefined,
): ToolReport {
  const cmd = ownerCommand(recipes, detected);
  const hasPackages = Object.keys(recipes).some((k) => k !== 'any');
  const fix = cmd
    ? `Ask the machine owner to run: ${cmd}${manual ? ` (or: ${manual})` : ''}`
    : manual
      ? detected.length || !hasPackages
        ? manual
        : [manual, noManagerAdvice(platform)].join(' Or: ')
      : noManagerAdvice(platform);
  return { ...base, status: 'failed', detail: SYSTEM_DEPENDENCY, fix: fix.slice(0, 1200) };
}

export type { Check };
