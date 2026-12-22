import { createHash } from 'node:crypto';
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { join, posix } from 'node:path';
import { normalizeProjectPath } from '@aom/shared';
import { git } from '../git/git.ts';
import { builderE2eMatcher } from '../shifts/guard.ts';
import { detectStacks, viewOf } from './detect.ts';
import {
  BUILD_BUDGET_MS,
  changedPaths,
  defaultBuildSteps,
  MANIFESTS,
  type PrepareWorktreeInput,
  type PrepResult,
  type PrepStep,
  prepareWorktree,
} from './prepare-worktree.ts';
import type { DepStep, Platform } from './types.ts';

/**
 * What a worktree's built outputs (`dist/` folders) were made from. Kept by the runner in its own folder, outside the
 * worktree and the git tree, so no agent can write or forge it (the folder is in `RUNNER_PRIVATE`).
 */
export interface BuildStamp {
  v: 1;
  /** Hash of the worktree's real path. */
  worktree: string;
  commit: string;
  /** Hash of every tracked and changed file outside the E2E globs and docs/. */
  key: string;
  /** The same, only for the dependency manifests and lock files. */
  depsKey: string;
  command: string;
  builtAt: string;
}

export interface BuildInputs {
  commit: string;
  key: string;
  depsKey: string;
}

const sha = (text: string): string => createHash('sha256').update(text).digest('hex');

const worktreeId = (worktree: string): string => {
  let real = worktree;
  try {
    real = realpathSync(worktree);
  } catch {
    // not there: the path as given
  }
  return sha(real);
};

/** `<dir>/<hash of the worktree's real path>.json`. */
export function stampPath(dir: string, worktree: string): string {
  return join(dir, `${worktreeId(worktree).slice(0, 24)}.json`);
}

/** The stamp, or null when it is missing, unreadable, of another version or of another worktree. */
export function readStamp(path: string, worktree?: string): BuildStamp | null {
  try {
    const s = JSON.parse(readFileSync(path, 'utf8')) as Partial<BuildStamp>;
    if (
      s.v !== 1 ||
      typeof s.commit !== 'string' ||
      typeof s.key !== 'string' ||
      typeof s.depsKey !== 'string' ||
      typeof s.worktree !== 'string'
    )
      return null;
    if (worktree !== undefined && s.worktree !== worktreeId(worktree)) return null;
    return s as BuildStamp;
  } catch {
    return null;
  }
}

/** Written whole (temp file, rename), mode 0600 in a 0700 folder. */
export function writeStamp(path: string, s: BuildStamp): void {
  mkdirSync(join(path, '..'), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(s)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
}

/** The paths the build never reads from: E2E test content and docs. */
export const excludedFromBuild = (e2eGlobs: readonly string[]): ((path: string) => boolean) => {
  const isE2e = builderE2eMatcher(e2eGlobs.length ? e2eGlobs : ['e2e/**']);
  return (p) => isE2e(p) || p.startsWith('docs/');
};

const DEP_FILES = new Set([
  ...MANIFESTS,
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'package-lock.json',
  'npm-shrinkwrap.json',
  'yarn.lock',
  'bun.lock',
  'bun.lockb',
  '.yarnrc.yml',
  'go.sum',
  'Cargo.lock',
  'poetry.lock',
  'uv.lock',
  'Pipfile.lock',
  'Gemfile.lock',
  'packages.lock.json',
]);

interface DirtyEntry {
  path: string;
  kind: 'file' | 'link' | 'missing';
}

/**
 * Files under a changed path (a new folder is listed as one entry by `git status`). Excluded paths are never touched,
 * links are not followed (their target text counts) and anything that is not a regular file or folder (FIFO, socket,
 * device) is skipped, so a tester-written entry under e2e/ cannot block or exhaust the runner.
 */
function filesUnder(root: string, rel: string, excluded: (path: string) => boolean, out: DirtyEntry[]): void {
  const clean = rel.replace(/\/+$/, '');
  if (excluded(clean) || excluded(`${clean}/_`)) return;
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(join(root, clean));
  } catch {
    out.push({ path: clean, kind: 'missing' });
    return;
  }
  if (st.isSymbolicLink()) {
    out.push({ path: clean, kind: 'link' });
    return;
  }
  if (st.isFile()) {
    out.push({ path: clean, kind: 'file' });
    return;
  }
  if (!st.isDirectory()) return;
  let names: string[] = [];
  try {
    names = readdirSync(join(root, clean));
  } catch {
    return;
  }
  for (const n of names) if (n !== '.git') filesUnder(root, `${clean}/${n}`, excluded, out);
}

/**
 * The inputs of a build, read from the host with read-only git: the HEAD commit, and a key over the tracked files (their
 * blob ids at HEAD) and the uncommitted changes (their content), without the paths `excluded` names. Ignored files
 * (`node_modules`, `dist`) never count.
 */
export async function buildInputs(
  worktree: string,
  excluded: (path: string) => boolean,
): Promise<BuildInputs> {
  const head = await git(worktree, ['rev-parse', '--verify', 'HEAD']);
  const commit = head.exitCode === 0 ? head.stdout.trim() : '';
  const lines: string[] = [];
  const tree = await git(worktree, ['ls-tree', '-r', '-z', '--full-tree', 'HEAD']);
  if (tree.exitCode === 0)
    for (const e of tree.stdout.split('\0')) {
      const tab = e.indexOf('\t');
      if (tab < 0) continue;
      const path = e.slice(tab + 1);
      if (!excluded(path)) lines.push(`T ${e.slice(0, tab)} ${path}`);
    }
  const dirty: DirtyEntry[] = [];
  for (const c of await changedPaths(worktree)) filesUnder(worktree, c.path, excluded, dirty);
  const seen = new Set<string>();
  for (const { path, kind } of dirty) {
    if (seen.has(path) || excluded(path)) continue;
    seen.add(path);
    let h = 'deleted';
    try {
      if (kind === 'link') h = `link:${sha(readlinkSync(join(worktree, path)))}`;
      else if (kind === 'file') h = sha(readFileSync(join(worktree, path)).toString('latin1'));
    } catch {
      // deleted or unreadable
    }
    lines.push(`D ${h} ${path}`);
  }
  lines.sort();
  const deps = lines.filter((l) => DEP_FILES.has(posix.basename(l.slice(l.lastIndexOf(' ') + 1))));
  return { commit, key: sha(lines.join('\n')), depsKey: sha(deps.join('\n')) };
}

export type BuildDecision =
  | { kind: 'up_to_date'; commit: string }
  | { kind: 'build'; install: boolean; reason: string };

/**
 * `fresh` (the worktree was added by this shift) ignores any stamp: a worktree re-created at the same path holds no
 * outputs. The dependencies are installed again only when they changed (or when nothing is known).
 */
export function decideBuild(o: {
  stamp: BuildStamp | null;
  inputs: BuildInputs;
  fresh: boolean;
}): BuildDecision {
  const { stamp, inputs, fresh } = o;
  if (fresh) return { kind: 'build', install: true, reason: 'a new worktree' };
  if (!stamp) return { kind: 'build', install: true, reason: 'no earlier build' };
  if (stamp.key !== inputs.key)
    return { kind: 'build', install: stamp.depsKey !== inputs.depsKey, reason: 'the sources changed' };
  return { kind: 'up_to_date', commit: inputs.commit };
}

export type BuildOutcome =
  | { state: 'no_build' }
  | { state: 'up_to_date'; commit: string }
  | { state: 'built'; commit: string; ms: number; command: string; install: boolean; prep: PrepResult }
  | { state: 'failed'; step: string; detail: string; command: string; prep: PrepResult }
  | { state: 'not_run'; detail: string; command: string; prep: PrepResult };

export interface EnsureBuildInput {
  worktree: string;
  projectPath?: string;
  /** The project's E2E globs (`brief.project.e2eGlobs`). */
  e2eGlobs: readonly string[];
  /** The folder of the stamps (`RunnerPaths.worktreeBuilds`). */
  stampDir: string;
  /** The worktree was added by this shift. */
  fresh: boolean;
  /** This shift's preparation already installed the dependencies. */
  installed?: boolean;
  launch?: PrepareWorktreeInput['launch'];
  platform: Platform;
  budgetMs?: number;
  signal?: AbortSignal;
  trustLockfile?: boolean;
  /** Called before the build starts, with its command line and whether the dependencies are installed first. */
  onStart?: (command: string, install: boolean) => void;
  /** Test hooks. */
  prepare?: (i: PrepareWorktreeInput) => Promise<PrepResult>;
  buildSteps?: (dir: string) => DepStep[];
  hasE2eSuite?: (worktree: string) => boolean;
  now?: () => number;
}

const commandOf = (steps: DepStep[]): string => steps.map((s) => `${s.cmd} ${s.args.join(' ')}`).join(' && ');

/**
 * Makes sure the worktree's built outputs match its current inputs before a Test shift: no build step or no E2E suite is
 * `no_build`; a stamp that matches is `up_to_date`; otherwise the installs (when the dependency files changed) and the
 * build run through `prepareWorktree` (the run-step sandbox, as the runner user) and the stamp is written, only after
 * success. Never throws.
 */
export async function ensureWorktreeBuild(i: EnsureBuildInput): Promise<BuildOutcome> {
  const now = i.now ?? Date.now;
  let dir = i.worktree;
  try {
    const sub = i.projectPath ? normalizeProjectPath(i.projectPath) : '';
    if (sub) dir = join(i.worktree, sub);
  } catch {
    return { state: 'no_build' };
  }
  let steps: DepStep[];
  try {
    steps = (i.buildSteps ?? ((d: string) => defaultBuildSteps(d, i.platform)))(dir);
    const hasSuite =
      i.hasE2eSuite ??
      ((w: string) => detectStacks(viewOf(w, i.platform)).some((d) => d.id === 'playwright'));
    if (steps.length === 0 || !hasSuite(i.worktree)) return { state: 'no_build' };
  } catch {
    return { state: 'no_build' };
  }
  const command = commandOf(steps);
  const path = stampPath(i.stampDir, i.worktree);
  const inputs = await buildInputs(i.worktree, excludedFromBuild(i.e2eGlobs));
  if (!inputs.commit) return { state: 'no_build' };
  const decision = decideBuild({ stamp: readStamp(path, i.worktree), inputs, fresh: i.fresh });
  if (decision.kind === 'up_to_date') return { state: 'up_to_date', commit: decision.commit };
  const install = decision.install && !(i.fresh && i.installed);
  i.onStart?.(command, install);
  const started = now();
  let prep: PrepResult;
  try {
    prep = await (i.prepare ?? prepareWorktree)({
      worktree: i.worktree,
      ...(i.projectPath ? { projectPath: i.projectPath } : {}),
      ...(i.launch ? { launch: i.launch } : {}),
      platform: i.platform,
      ...(i.signal ? { signal: i.signal } : {}),
      ...(i.trustLockfile !== undefined ? { trustLockfile: i.trustLockfile } : {}),
      installs: install,
      build: { budgetMs: i.budgetMs ?? BUILD_BUDGET_MS, ...(i.buildSteps ? { steps: i.buildSteps } : {}) },
      submodules: { name: 'submodules', status: 'done', ms: 0 },
    });
  } catch (err) {
    const detail = (err instanceof Error ? err.message : String(err)).slice(0, 400);
    return { state: 'failed', step: 'build', detail, command, prep: { ok: false, steps: [] } };
  }
  const own: PrepStep[] = prep.steps.filter((s) => s.name !== 'submodules');
  const result: PrepResult = { ok: !own.some((s) => s.status === 'failed'), steps: own };
  const failed = own.find((s) => s.status === 'failed');
  if (failed)
    return { state: 'failed', step: failed.name, detail: failed.detail ?? 'failed', command, prep: result };
  const names = new Set(steps.map((s) => s.name));
  const buildStep = own.find((s) => names.has(s.name));
  if (buildStep?.status !== 'done')
    return { state: 'not_run', detail: buildStep?.detail ?? 'the build did not run', command, prep: result };
  try {
    writeStamp(path, {
      v: 1,
      worktree: worktreeId(i.worktree),
      commit: inputs.commit,
      key: inputs.key,
      depsKey: inputs.depsKey,
      command,
      builtAt: new Date(now()).toISOString(),
    });
  } catch (err) {
    const detail = `the build stamp could not be written: ${(err instanceof Error ? err.message : String(err)).slice(0, 300)}`;
    return { state: 'failed', step: 'build stamp', detail, command, prep: result };
  }
  return { state: 'built', commit: inputs.commit, ms: now() - started, command, install, prep: result };
}
