import { spawn as nodeSpawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { isAbsolute, join, normalize, relative, sep } from 'node:path';
import type { IntegrationSuite } from '@aom/shared';
import { readJson, scriptOf } from '../checks/detect.ts';
import { type CheckLaunch, capture, MISSING_TOOL } from '../checks/run.ts';
import { git } from '../git/git.ts';
import { SAFE_GIT_ARGS, SAFE_GIT_ENV } from '../git/scratch-clone.ts';
import { addSignOff } from '../git/sign-off.ts';

/**
 * The safe lint and format fixes on a conflict resolution, before its format and lint checks run: Biome's own safe fixes
 * (`biome check --write`, never `--unsafe`), only on the files the merge produced, committed as a separate commit on top
 * of the resolution in the runner's check worktree.
 */

/** The fix step may take this long (a timeout is a failed fix step: the resolution does not land). */
export const CONFLICT_AUTOFIX_TIMEOUT_MS = 2 * 60_000;
export const AUTOFIX_COMMIT_MESSAGE = 'Apply safe lint and format fixes to the conflict resolution';

/** One Biome run: in `cwd` (absolute), on `files` (relative to `cwd`). */
export interface FixPlan {
  cwd: string;
  argv: string[];
  files: string[];
}

export type AutoFixResult =
  /** Nothing to fix with, or nothing to fix. */
  | { kind: 'skipped'; why: string }
  | { kind: 'unchanged' }
  | { kind: 'fixed'; sha: string; files: string[]; fixes: number; outsideRestored: string[] }
  /** The fix step itself failed (missing linter, crash, timeout): the resolution does not land. */
  | { kind: 'failed'; reason: string };

const BIOME_ARG = /(^|[/\\])biome(\.\w+)?$/;

/**
 * Whether the suite runs Biome: directly (`biome check .`, `pnpm exec biome …`, `npx biome …`) or through a package
 * script (`pnpm lint`, `npm run lint`, `yarn lint`) whose body in the package.json at the suite folder (or the
 * repository root) runs Biome. The script itself is never run: only Biome, with its own safe-fix flags.
 */
function usesBiome(s: Pick<IntegrationSuite, 'cmd'>, worktree: string, cwd: string): boolean {
  if (s.cmd.some((a) => BIOME_ARG.test(a))) return true;
  const script = scriptOf(s.cmd);
  if (!script) return false;
  const pkg = readJson(join(cwd, 'package.json')) ?? readJson(join(worktree, 'package.json'));
  const body = pkg?.scripts[script];
  return typeof body === 'string' && /(^|[\s/\\])biome(\.\w+)?(\s|$)/.test(body);
}

/**
 * The Biome runs for the scope: one per distinct folder of a confirmed check suite that runs Biome and has a
 * `biome.json(c)`, on the scope files under that folder. Never `--unsafe` or a configuration override.
 */
export function biomeFixPlans(
  worktree: string,
  suites: readonly Pick<IntegrationSuite, 'cmd' | 'cwd'>[],
  scope: readonly string[],
): FixPlan[] {
  const plans: FixPlan[] = [];
  const seen = new Set<string>();
  for (const s of suites) {
    const rel = normalize(s.cwd || '.');
    if (isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`)) continue;
    const cwd = join(worktree, rel);
    if (seen.has(cwd) || !usesBiome(s, worktree, cwd)) continue;
    seen.add(cwd);
    if (!existsSync(join(cwd, 'biome.json')) && !existsSync(join(cwd, 'biome.jsonc'))) continue;
    const files = scope
      .map((p) => relative(cwd, join(worktree, p)))
      .filter((p) => p && !isAbsolute(p) && p !== '..' && !p.startsWith(`..${sep}`));
    if (files.length === 0) continue;
    const local = join(cwd, 'node_modules', '.bin', 'biome');
    const root = join(worktree, 'node_modules', '.bin', 'biome');
    const bin = existsSync(local) ? local : existsSync(root) ? root : 'biome';
    plans.push({
      cwd,
      argv: [
        bin,
        'check',
        '--write',
        '--no-errors-on-unmatched',
        '--files-ignore-unknown=true',
        '--colors=off',
        ...files,
      ],
      files,
    });
  }
  return plans;
}

const tail = (out: string) =>
  out
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter((l) => l.trim())
    .slice(-8)
    .join(' | ')
    .slice(0, 600);

export interface ApplySafeFixesInput {
  worktree: string;
  candidate: string;
  scope: readonly string[];
  plans: readonly FixPlan[];
  /** Builds the sandboxed command (the check sandbox, no network). */
  launch: (argv: string[], key: string) => Promise<CheckLaunch>;
  /** The commit identity (author and committer). */
  identity: { name: string; email: string };
  signOff: boolean;
  signal?: AbortSignal;
  spawnImpl?: typeof nodeSpawn;
  timeoutMs?: number;
}

/** Runs the plans, then commits what changed in the scope (and restores what changed outside it). */
export async function applySafeFixes(i: ApplySafeFixesInput): Promise<AutoFixResult> {
  if (i.plans.length === 0) return { kind: 'skipped', why: 'no Biome check covers the changed files' };
  const spawnImpl = i.spawnImpl ?? nodeSpawn;
  for (const [n, p] of i.plans.entries()) {
    let l: CheckLaunch;
    try {
      l = await i.launch(p.argv, `autofix-${n}`);
    } catch (err) {
      return { kind: 'failed', reason: `the linter could not be started: ${String(err)}`.slice(0, 600) };
    }
    const c = await capture(l, p.cwd, i.timeoutMs ?? CONFLICT_AUTOFIX_TIMEOUT_MS, i.signal, spawnImpl);
    if (c.aborted) return { kind: 'failed', reason: 'stopped: the shift ended during the fix step' };
    if (c.spawnError !== undefined)
      return { kind: 'failed', reason: `the linter is missing: ${c.spawnError}`.slice(0, 600) };
    if (c.timedOut)
      return {
        kind: 'failed',
        reason: `the fix step timed out after ${Math.round((i.timeoutMs ?? CONFLICT_AUTOFIX_TIMEOUT_MS) / 1000)} s`,
      };
    if (c.exitCode === 126 || c.exitCode === 127 || (c.exitCode !== 0 && MISSING_TOOL.test(c.output)))
      return { kind: 'failed', reason: `the linter is missing: ${tail(c.output)}`.slice(0, 600) };
    // 0: clean after the fixes; 1: findings remain (the format and lint checks report them)
    if (c.exitCode !== 0 && c.exitCode !== 1)
      return {
        kind: 'failed',
        reason: `the linter exited with ${c.exitCode ?? 'no code'}: ${tail(c.output)}`.slice(0, 600),
      };
  }
  const run = (args: string[], env: Record<string, string> = {}) =>
    git(i.worktree, [...SAFE_GIT_ARGS, ...args], { env: { ...SAFE_GIT_ENV, ...env } });
  const st = await run(['status', '--porcelain=v1', '-z', '--untracked-files=no', '--ignore-submodules=all']);
  if (st.exitCode !== 0)
    return { kind: 'failed', reason: `git status failed: ${st.stderr.trim().slice(0, 300)}` };
  const changed = st.stdout
    .split('\0')
    .filter(Boolean)
    .map((e) => e.slice(3));
  const inScope = new Set(i.scope);
  const outside = changed.filter((p) => !inScope.has(p));
  const own = changed.filter((p) => inScope.has(p));
  if (outside.length) {
    const r = await run(['restore', '--source=HEAD', '--worktree', '--staged', '--', ...outside]);
    if (r.exitCode !== 0)
      return {
        kind: 'failed',
        reason: `files outside the resolution could not be restored: ${r.stderr.trim().slice(0, 300)}`,
      };
  }
  if (own.length === 0) return { kind: 'unchanged' };
  const add = await run(['add', '--', ...own]);
  if (add.exitCode !== 0)
    return { kind: 'failed', reason: `git add failed: ${add.stderr.trim().slice(0, 300)}` };
  let message = `${AUTOFIX_COMMIT_MESSAGE}\n\n${own.map((p) => `- ${p}`).join('\n')}\n`;
  if (i.signOff) message = addSignOff(message, i.identity);
  const env = {
    GIT_AUTHOR_NAME: i.identity.name,
    GIT_AUTHOR_EMAIL: i.identity.email,
    GIT_COMMITTER_NAME: i.identity.name,
    GIT_COMMITTER_EMAIL: i.identity.email,
  };
  const cm = await git(i.worktree, [...SAFE_GIT_ARGS, 'commit', '--no-verify', '-q', '-F', '-'], {
    env: { ...SAFE_GIT_ENV, ...env },
    input: message,
  });
  if (cm.exitCode !== 0)
    return { kind: 'failed', reason: `the fix commit failed: ${cm.stderr.trim().slice(0, 300)}` };
  const sha = (await run(['rev-parse', 'HEAD'])).stdout.trim();
  const diff = await run(['diff', '-U0', '--no-color', i.candidate, sha]);
  const fixes = diff.stdout.split('\n').filter((l) => l.startsWith('@@')).length;
  return { kind: 'fixed', sha, files: own, fixes, outsideRestored: outside };
}
