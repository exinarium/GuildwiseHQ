import { spawn as nodeSpawn } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { isSafeRelativeDir, normalizeProjectPath } from '@aom/shared';
import { TRUST_LOCKFILE_ENV } from '../checks/offline-env.ts';
import { type CheckLaunch, capture, withExtraEnv } from '../checks/run.ts';
import { git } from '../git/git.ts';
import { detectStacks, viewOf } from './detect.ts';
import { depCommand } from './ensure.ts';
import { STACKS } from './stacks.ts';
import type { DepStep, Platform } from './types.ts';

/**
 * The one sentence a repository with submodules gets when no submodule fill ran before the preparation (the caller passed
 * no `submodules` step). The preparation itself never runs `git submodule`, `fetch` or `clone`; card worktrees are
 * filled before it by `git/submodule-fill.ts` under the conditions in docs/RUNNER.md (only into a submodule repository
 * created in that call, through the hardened git, file protocol only for a registered local clone, the submodule host's
 * own credentials, before the agent session starts). Fixed text: nothing of the worktree's `.gitmodules` is read into it.
 */
export const SUBMODULES_NOT_PREPARED =
  'the runner does not fill submodules when it prepares a worktree; ask DevOps if you need them';

/** The whole preparation of one new worktree may take this long; what is left over is reported as not prepared. */
export const PREPARE_BUDGET_MS = 5 * 60_000;
/** The build of a worktree for E2E may take this long (its own limit, apart from the install budget). */
export const BUILD_BUDGET_MS = 15 * 60_000;
const BUILD_TAIL = 1500;
const MAX_STEPS = 20;

export interface PrepStep {
  name: string;
  status: 'done' | 'failed' | 'skipped';
  detail?: string;
  ms: number;
}

export interface PrepResult {
  /** False when a step failed (what failed is in its `detail`). */
  ok: boolean;
  steps: PrepStep[];
}

export interface PrepareWorktreeInput {
  /** The card worktree that was just added. */
  worktree: string;
  /** The project's sub directory in the repository (absent: the root): dependencies are installed there. */
  projectPath?: string;
  /** The run-step sandbox command line (`RunsManager.checkLaunch`, a minimal host env; extra variables go in with `withExtraEnv`); may throw. Absent: dependencies are skipped. */
  launch?: (argv: string[], key: string) => Promise<CheckLaunch>;
  platform: Platform;
  budgetMs?: number;
  signal?: AbortSignal;
  /**
   * What the submodule fill that ran before the preparation did (`initWorktreeSubmodules`, as one step). Absent: no fill
   * ran, and a repository with submodules gets the fixed `SUBMODULES_NOT_PREPARED` step.
   */
  submodules?: PrepStep;
  /** Test hook: the dependency steps of the project folder (default: the toolchain table's `detectStacks` + `deps`). */
  stacks?: (dir: string) => Array<{ id: string; steps: DepStep[] }>;
  spawnImpl?: typeof nodeSpawn;
  now?: () => number;
  /**
   * Trust the committed lockfile in the offline install (`pnpm_config_trust_lockfile`): pnpm cannot re-verify it against
   * its supply-chain policies without the registry. Runner config `prepTrustLockfile` (default true). False: a pnpm
   * install without the verified metadata in the store fails fast, with a plain reason.
   */
  trustLockfile?: boolean;
  /**
   * Worktree-relative folders (filled submodules not covered by the root's workspace, see `submoduleInstallDirs`) whose
   * dependencies are installed after the project folder's, the same way. Each step's name gets the folder as a prefix.
   */
  extraDirs?: string[];
  /** Run the project's dependency installs (default true). False: only the build (the dependencies are current). */
  installs?: boolean;
  /** Build after the installs, in the project folder, same launcher, its own time limit (`steps`: test hook). */
  build?: { budgetMs: number; steps?: (dir: string) => DepStep[] };
}

/**
 * Why an offline install failed, in one plain sentence, when the cause is a package missing from the shared store (the
 * install runs with no network; see `checks/offline-env.ts`). Null: another failure (the caller shows the output's tail).
 */
export function offlineInstallProblem(output: string): string | null {
  if (!/ERR_PNPM_NO_OFFLINE|ENOTCACHED|offline mode|YN0080|--offline/i.test(output)) return null;
  const pick =
    /missing package may be downloaded from \S*\/((?:@[^/\s]+\/)?[^/\s]+)\/-\//i.exec(output)?.[1] ??
    /Failed to resolve (\S+)/i.exec(output)?.[1] ??
    /request to \S*\/((?:@[^/\s]+%2f)?[^/\s]+) failed/i.exec(output)?.[1]?.replace(/%2f/i, '/') ??
    /No matching version found for (\S+)/i.exec(output)?.[1] ??
    null;
  return `not in the shared package store${pick ? `: ${pick}` : ''}; the preparation installs offline only. Run the install in your shell (it fills the store), then hand off again`;
}

/** The project's dependency installs, from the same table the toolchain step uses (D6), in its order. */
function defaultStacks(dir: string, platform: Platform): Array<{ id: string; steps: DepStep[] }> {
  return detectStacks(viewOf(dir, platform)).map((d) => ({
    id: d.id,
    steps: STACKS.find((s) => s.id === d.id)?.deps?.(d, platform) ?? [],
  }));
}

/** The project's build steps (the root build script of the detected stacks), in the stack table's order. */
export function defaultBuildSteps(dir: string, platform: Platform): DepStep[] {
  return detectStacks(viewOf(dir, platform)).flatMap(
    (d) => STACKS.find((s) => s.id === d.id)?.build?.(d, platform) ?? [],
  );
}

/**
 * Dependency steps whose output does not land in the worktree or a shared cache: inside the run-step sandbox they write to
 * its private home, which is removed after the step (bundler's user gem dir, cargo's unshared `CARGO_HOME`). They are
 * reported as not run instead of "done".
 */
const OUTPUT_OUTSIDE_WORKTREE = new Set(['bundle', 'cargo']);

/** Keeps the virtualenvs of poetry and pipenv in the project (`.venv`) instead of the sandbox's private home. */
const IN_PROJECT_ENV = { CI: 'true', POETRY_VIRTUALENVS_IN_PROJECT: 'true', PIPENV_VENV_IN_PROJECT: '1' };

const tail = (text: string, n = 400): string => {
  const t = text.trim();
  return t.length <= n ? t : `...${t.slice(-n)}`;
};

/** Changed and new paths in the worktree (`git status`), submodule contents left out. */
export async function changedPaths(dir: string): Promise<Array<{ path: string; untracked: boolean }>> {
  const r = await git(dir, ['status', '--porcelain=v1', '-z', '--ignore-submodules=dirty']);
  if (r.exitCode !== 0) return [];
  const out: Array<{ path: string; untracked: boolean }> = [];
  const parts = r.stdout.split('\0');
  for (let i = 0; i < parts.length; i++) {
    const e = parts[i] as string;
    if (e.length < 4) continue;
    const code = e.slice(0, 2);
    out.push({ path: e.slice(3), untracked: code === '??' });
    if (code[0] === 'R' || code[0] === 'C') i++; // the rename's source path follows
  }
  return out;
}

/**
 * Prepares a card worktree the runner just added, so the agent can build and test without asking DevOps: the project's
 * dependency installs (`pnpm install`, `dotnet restore`, ...) in the run-step sandbox with `CI=true` (the worktree may hold
 * agent-written scripts, so nothing it holds runs unsandboxed). Submodules are not filled here: no host-side
 * `git submodule`, `fetch` or `clone` runs in the preparation. The supervisor fills a card worktree's submodules just
 * before it (`initWorktreeSubmodules`, under the trust conditions of `git/submodule-fill.ts` and docs/RUNNER.md) and passes
 * the outcome as `submodules`; without it a repository with submodules gets `SUBMODULES_NOT_PREPARED`.
 * On the host only read-only git queries, the restore below and stack detection run. Never throws: a failure is a step
 * with its detail. The whole run has one budget and stops on `signal`. Afterwards no tracked file is left changed and no
 * new unignored file is left behind (a rewritten lockfile is restored, and said so), so the guard and the autocommit see
 * nothing.
 *
 * It does not depend on the workstation's "Install packages and tools" DevOps setting: that setting governs installing
 * tools on the workstation itself (the toolchain step, unsandboxed). This only fills the project's own dependencies,
 * inside the sandbox, in the card's worktree and the shared package caches; its own switch is `prepareWorktrees`.
 */
export async function prepareWorktree(i: PrepareWorktreeInput): Promise<PrepResult> {
  const now = i.now ?? Date.now;
  const started = now();
  const budget = i.budgetMs ?? PREPARE_BUDGET_MS;
  const left = () => budget - (now() - started);
  const steps: PrepStep[] = [];
  const add = (s: PrepStep) => {
    if (steps.length < MAX_STEPS) steps.push(s);
  };
  try {
    const before = new Set((await changedPaths(i.worktree)).map((c) => c.path));

    // 1. Submodules are never filled here (see above): the fill that ran before is reported, else one fixed sentence.
    if (i.submodules) add(i.submodules);
    else if (await hasGitmodules(i.worktree))
      add({ name: 'submodules', status: 'skipped', detail: SUBMODULES_NOT_PREPARED, ms: 0 });

    // 2. The project's dependencies, in its folder, sandboxed.
    let dir = i.worktree;
    try {
      const sub = i.projectPath ? normalizeProjectPath(i.projectPath) : '';
      if (sub) dir = join(i.worktree, sub);
    } catch {
      add({
        name: 'dependencies',
        status: 'failed',
        detail: `the project path "${i.projectPath}" is not valid`,
        ms: 0,
      });
      return finish();
    }
    if (i.installs !== false) await installIn(dir, '');
    for (const extra of i.installs === false ? [] : (i.extraDirs ?? [])) {
      let rel = '';
      try {
        rel = normalizeProjectPath(extra) ?? '';
      } catch {
        rel = '';
      }
      if (!rel || !isSafeRelativeDir(rel)) {
        add({ name: 'dependencies', status: 'failed', detail: `the folder "${extra}" is not valid`, ms: 0 });
        continue;
      }
      await installIn(join(i.worktree, rel), `${rel}: `);
    }

    // 3. The build, after the installs (not after a failed one), with its own time limit.
    if (i.build && !steps.some((x) => x.status === 'failed')) {
      let built: DepStep[] = [];
      try {
        built = (i.build.steps ?? ((d: string) => defaultBuildSteps(d, i.platform)))(dir);
      } catch (err) {
        add({
          name: 'build',
          status: 'failed',
          detail: `detecting the build failed: ${errText(err)}`,
          ms: 0,
        });
      }
      for (const step of built)
        if (!(await runStep(step, dir, i.build.budgetMs, i.build.budgetMs, true))) break;
    }

    // 4. Leave the tree as git had it: restore what an install changed, remove what it added outside .gitignore.
    const changed = (await changedPaths(i.worktree)).filter((c) => !before.has(c.path));
    if (changed.length) {
      const t = now();
      const tracked = changed.filter((c) => !c.untracked).map((c) => c.path);
      if (tracked.length) await git(i.worktree, ['checkout', 'HEAD', '--', ...tracked]);
      for (const c of changed.filter((x) => x.untracked))
        rmSync(join(i.worktree, c.path), { recursive: true, force: true });
      const still = (await changedPaths(i.worktree)).filter((c) => !before.has(c.path));
      const names = changed.map((c) => c.path);
      const list = `${names.slice(0, 5).join(', ')}${names.length > 5 ? ` and ${names.length - 5} more` : ''}`;
      add({
        name: 'restore changed files',
        status: still.length ? 'failed' : 'done',
        detail: still.length
          ? `the preparation changed files that could not be restored: ${still.map((c) => c.path).join(', ')}`
          : `the preparation changed files in the repository; they were restored: ${list}`,
        ms: now() - t,
      });
    }
  } catch (err) {
    add({ name: 'prepare', status: 'failed', detail: errText(err), ms: now() - started });
  }
  return finish();

  function finish(): PrepResult {
    return { ok: !steps.some((s) => s.status === 'failed'), steps };
  }

  /** The dependency steps of one folder, in the run-step sandbox; `prefix` names the folder in each step. */
  async function installIn(dir: string, prefix: string): Promise<void> {
    let stacks: Array<{ id: string; steps: DepStep[] }> = [];
    try {
      stacks = (i.stacks ?? ((d: string) => defaultStacks(d, i.platform)))(dir);
    } catch (err) {
      add({
        name: `${prefix}dependencies`,
        status: 'failed',
        detail: `detecting the stacks failed: ${errText(err)}`,
        ms: 0,
      });
    }
    for (const stack of stacks) {
      for (const step0 of stack.steps) {
        const step = prefix ? { ...step0, name: `${prefix}${step0.name}` } : step0;
        if (!(await runStep(step, dir, left(), budget, false))) break; // later steps of this stack depend on this one
      }
    }
  }

  /**
   * One step (an install or the build) in the run-step sandbox: the launcher, capture, abort, the temp folder's removal and
   * the failure detail are the same for both. `remaining` is the time this step may take, `limit` the limit it names.
   * Returns true when the step is done (the next one may run).
   */
  async function runStep(
    step: DepStep,
    dir: string,
    remaining: number,
    limit: number,
    isBuild: boolean,
  ): Promise<boolean> {
    const t = now();
    const argv = [depCommand(step, dir), ...step.args];
    const skip = (detail: string, ms = 0): false => {
      add({ name: step.name, status: 'skipped', detail, ms });
      return false;
    };
    if (i.signal?.aborted) return skip('the shift was stopped');
    if (!i.launch) return skip('no sandboxed launcher on this runner');
    if (OUTPUT_OUTSIDE_WORKTREE.has(step.cmd))
      return skip('not run: its output would not be kept in the worktree');
    if (remaining <= 0) {
      add({ name: step.name, status: 'failed', detail: `not run: over the ${minutes(limit)} budget`, ms: 0 });
      return false;
    }
    let l: CheckLaunch;
    try {
      l = await i.launch(argv, `prep-${step.name}`);
    } catch {
      // No run-step sandbox here (no bubblewrap, macOS, Windows): like no launcher, not a failure of the card.
      return skip('no run-step sandbox on this workstation, so it was not run', now() - t);
    }
    try {
      const c = await capture(
        withExtraEnv(l, {
          ...IN_PROJECT_ENV,
          ...(i.trustLockfile === false ? {} : TRUST_LOCKFILE_ENV),
        }),
        dir,
        remaining,
        i.signal,
        i.spawnImpl ?? nodeSpawn,
      );
      const fail = (detail: string) => add({ name: step.name, status: 'failed', detail, ms: now() - t });
      if (c.aborted) fail('stopped: the shift ended');
      else if (c.spawnError !== undefined) fail(`could not start: ${c.spawnError}`);
      else if (c.timedOut)
        fail(
          isBuild
            ? `timed out: over the ${minutes(limit)} limit`
            : `timed out: over the ${minutes(limit)} budget`,
        );
      else if (c.exitCode !== 0)
        fail(
          isBuild
            ? `\`${step.cmd} ${step.args.join(' ')}\` exit ${c.exitCode ?? '?'}: ${tail(c.output, BUILD_TAIL) || 'no output'}`
            : (offlineInstallProblem(c.output) ??
                `exit ${c.exitCode ?? '?'}: ${tail(c.output) || 'no output'}`),
        );
      else add({ name: step.name, status: 'done', ms: now() - t });
      return c.exitCode === 0 && !c.aborted && c.spawnError === undefined && !c.timedOut;
    } finally {
      if (l.tmp) rmSync(l.tmp, { recursive: true, force: true });
    }
  }
}

/** The patterns of a root `pnpm-workspace.yaml` `packages:` list (a small line reader, no YAML dependency). */
function pnpmWorkspacePatterns(text: string): string[] {
  const out: string[] = [];
  let inPackages = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/\s+#.*$/, '');
    if (!line.trim()) continue;
    if (/^\S/.test(line)) {
      inPackages = /^packages\s*:/.test(line);
      const inline = /^packages\s*:\s*\[(.*)\]\s*$/.exec(line);
      if (inline?.[1]) out.push(...inline[1].split(','));
      continue;
    }
    const item = inPackages ? /^\s+-\s*(.+)$/.exec(line) : null;
    if (item?.[1]) out.push(item[1]);
  }
  return out.map((p) => p.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean);
}

/** The root's workspace patterns: pnpm-workspace.yaml `packages`, else package.json `workspaces` (array or `{ packages }`). */
function workspacePatterns(worktree: string): string[] {
  const out: string[] = [];
  try {
    const ws = join(worktree, 'pnpm-workspace.yaml');
    if (existsSync(ws)) out.push(...pnpmWorkspacePatterns(readFileSync(ws, 'utf8')));
  } catch {
    // unreadable: nothing covered
  }
  try {
    const pj = join(worktree, 'package.json');
    if (existsSync(pj)) {
      const w = (JSON.parse(readFileSync(pj, 'utf8')) as { workspaces?: unknown }).workspaces;
      const list = Array.isArray(w)
        ? w
        : w && typeof w === 'object' && Array.isArray((w as { packages?: unknown }).packages)
          ? ((w as { packages: unknown[] }).packages as unknown[])
          : [];
      for (const p of list) if (typeof p === 'string') out.push(p);
    }
  } catch {
    // not JSON: nothing covered
  }
  return out.map((p) => p.replace(/^\.\//, '').replace(/\/+$/, '')).filter((p) => !p.startsWith('!'));
}

/** A manifest of a stack whose install belongs in the folder itself. */
export const MANIFESTS = [
  'package.json',
  'pyproject.toml',
  'requirements.txt',
  'go.mod',
  'Gemfile',
  'Cargo.toml',
];

/**
 * The filled submodule folders that need their own dependency install: those holding a manifest of their own that the
 * root's workspace does not already cover. A covered submodule (Guildwise-Cloud's `core/`, listed as `core/apps/*` in the
 * root `pnpm-workspace.yaml`) is installed by the root install; installing inside it would relink the root's workspace.
 */
export function submoduleInstallDirs(worktree: string, filled: string[]): string[] {
  const patterns = workspacePatterns(worktree);
  return filled.filter((path) => {
    const p = path.replace(/\/+$/, '');
    if (!p || !isSafeRelativeDir(p)) return false;
    if (patterns.some((pat) => pat === p || pat.startsWith(`${p}/`))) return false;
    return MANIFESTS.some((m) => existsSync(join(worktree, p, m)));
  });
}

async function hasGitmodules(dir: string): Promise<boolean> {
  return (await git(dir, ['ls-files', '--', '.gitmodules'])).stdout.trim() !== '';
}

const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err)).slice(0, 400);
const minutes = (ms: number): string =>
  ms >= 60_000 ? `${Math.round(ms / 60_000)}-minute` : `${Math.max(1, Math.round(ms / 1000))}-second`;

/** The paragraph for the agent's instructions; empty when there was nothing to prepare. */
export function prepNote(prep: PrepResult | undefined): string {
  if (!prep || prep.steps.length === 0) return '';
  const done = prep.steps
    .filter((s) => s.status === 'done' && s.name !== 'restore changed files')
    .map((s) => s.name);
  const restored = prep.steps.find((s) => s.name === 'restore changed files' && s.status === 'done');
  const notDone = prep.steps.filter((s) => s.status !== 'done');
  const lines = [
    '## Your worktree was prepared',
    `The runner prepared this card worktree when it created it${done.length ? `: ${done.join(', ')} done` : ''}.`,
  ];
  if (restored?.detail) lines.push(`Note: ${restored.detail}.`);
  if (notDone.length) {
    lines.push('Not prepared:');
    for (const s of notDone) lines.push(`- ${s.name}: ${s.detail ?? s.status}`);
    lines.push('Ask DevOps only for what is listed as not prepared, and only if you need it.');
    if (done.length) lines.push(`${done.join(', ')}: done, do not ask DevOps for it.`);
  } else {
    lines.push('Do not ask DevOps to install the dependencies.');
  }
  return lines.join('\n');
}
