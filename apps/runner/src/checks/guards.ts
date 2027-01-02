import { existsSync, readFileSync } from 'node:fs';
import { basename, join, posix } from 'node:path';
import {
  FILES_TOKEN,
  guardTestPath,
  HANDOFF_GUARDS,
  type HandoffGuard,
  type IntegrationSuite,
  isSafeRelativeDir,
  type ShiftBrief,
} from '@aom/shared';
import picomatch from 'picomatch';
import { withFiles } from './units.ts';

/**
 * Guard tests at handoff (the table is `HANDOFF_GUARDS` in `@aom/shared`): which guards a repository has, which ones a
 * card diff triggers, and the command each runs (the workspace's confirmed unit command with the guard file). Guards are
 * never narrowed and never filtered by "still exists at head": a deleted file or either side of a rename can break them.
 */

export interface GuardPlan {
  guard: HandoffGuard;
  /** The unit suite it runs in (when it runs). */
  suite?: IntegrationSuite;
  argv?: string[];
  /** The changed paths that triggered it (when it matched). */
  matched?: string[];
  /**
   * Why it does not run: nothing changed in its paths, no unit suite covers its workspace, or its unit suite has neither a
   * `{files}` handoff command nor a command that can run one test file (a vitest or jest run, directly or as a script).
   */
  skipped?: 'no_match' | 'no_suite' | 'no_command';
}

const norm = (p: string): string => posix.normalize(p.replace(/\\/g, '/')).replace(/^\.\/|\/+$/g, '');

/** The guards this repository has (all their test files exist); a repository without them gets none. */
export function presentGuards(
  worktree: string,
  table: readonly HandoffGuard[] = HANDOFF_GUARDS,
): HandoffGuard[] {
  return table.filter(
    (g) => g.tests.length > 0 && g.tests.every((t) => existsSync(join(worktree, guardTestPath(g, t)))),
  );
}

/** The changed paths that trigger a guard (added, modified, deleted, either side of a rename). */
export function guardMatches(guard: HandoffGuard, changed: readonly string[]): string[] {
  const isMatch = picomatch([...guard.triggers], { dot: true });
  return changed.map(norm).filter((p) => p && !p.startsWith('..') && isMatch(p));
}

/** The guards whose triggers match a changed path, in table order. */
export function matchingGuards(changed: readonly string[], guards: readonly HandoffGuard[]): HandoffGuard[] {
  return guards.filter((g) => guardMatches(g, changed).length > 0);
}

/** Whether a handoff command holds `{files}` as a whole argument (and nowhere inside another). */
function filesHandoff(u: IntegrationSuite): boolean {
  const h = u.handoffCmd;
  return !!h?.includes(FILES_TOKEN) && !h.some((a) => a !== FILES_TOKEN && a.includes(FILES_TOKEN));
}

const TEST_RUNNER = /^(?:vitest|jest)(?:\.[cm]?js)?$/;
const RUNS_TESTS = /(?:^|[\s/;&|(])(?:vitest|jest)(?=$|[\s;&|)])/;

/** The package script a package-manager command runs (`pnpm test`, `npm run x`, `yarn x`, `bun run x`), if any. */
function scriptOf(cmd: readonly string[]): string | undefined {
  const [pm, a, b] = cmd;
  if (!pm || !a || a.startsWith('-')) return undefined;
  const tool = basename(pm);
  if (tool === 'npm' || tool === 'pnpm' || tool === 'yarn' || tool === 'bun') {
    if (a === 'run' || a === 'run-script') return b && !b.startsWith('-') ? b : undefined;
    if (a === 'test' || a === 't') return tool === 'bun' ? undefined : 'test';
    if (tool === 'pnpm' || tool === 'yarn') return a;
  }
  return undefined;
}

/**
 * The argv that runs only the given test files in a unit suite: its handoff command with `{files}`, else its full command
 * when that is a vitest or jest run (directly, or a package script that runs one; npm gets `--` before the files), with the
 * files appended. Undefined when neither applies (a command that cannot be narrowed to one file is never run whole).
 */
export function guardArgv(
  suite: IntegrationSuite,
  files: readonly string[],
  worktree?: string,
): string[] | undefined {
  if (filesHandoff(suite)) return withFiles(suite.handoffCmd as string[], files);
  const cmd = suite.cmd ?? [];
  if (!cmd.length || cmd.some((a) => a.includes(FILES_TOKEN))) return undefined;
  const safe = files.map((f) => (f.startsWith('-') ? `./${f}` : f));
  if (cmd.some((a) => TEST_RUNNER.test(basename(a)))) {
    if (cmd.includes('related') || cmd.includes('--watch')) return undefined;
    return [...cmd, ...safe];
  }
  const script = scriptOf(cmd);
  if (!script || !worktree || !isSafeRelativeDir(suite.cwd || '.')) return undefined;
  let text: unknown;
  try {
    const pkg = JSON.parse(readFileSync(join(worktree, suite.cwd || '.', 'package.json'), 'utf8')) as {
      scripts?: Record<string, unknown>;
    };
    text = pkg.scripts?.[script];
  } catch {
    return undefined;
  }
  if (
    typeof text !== 'string' ||
    !RUNS_TESTS.test(text) ||
    /(?:^|\s)(?:related|--watch|-w)(?=$|\s)/.test(text)
  )
    return undefined;
  return basename(cmd[0] as string) === 'npm' ? [...cmd, '--', ...safe] : [...cmd, ...safe];
}

/**
 * The confirmed unit suites whose folder holds a guard's workspace, deepest first (the workspace's own suite first). A
 * guard runs in the first of them that can run its file ({@link guardArgv}).
 */
export function guardSuites(guard: HandoffGuard, units: readonly IntegrationSuite[]): IntegrationSuite[] {
  const ws = norm(guard.workspace) === '.' ? '' : norm(guard.workspace);
  const dirOf = (u: IntegrationSuite) => {
    const d = norm(u.cwd || '.');
    return d === '.' ? '' : d;
  };
  return units
    .filter((u) => {
      if (u.kind !== 'unit') return false;
      const d = dirOf(u);
      return d === '' || ws === d || ws.startsWith(`${d}/`);
    })
    .map((u, ix) => ({ u, ix }))
    .sort((a, b) => dirOf(b.u).length - dirOf(a.u).length || a.ix - b.ix)
    .map(({ u }) => u);
}

/** The unit suite a guard runs in and its argv (see {@link guardSuites}), or undefined. */
export function guardSuite(
  guard: HandoffGuard,
  units: readonly IntegrationSuite[],
  worktree?: string,
): { suite: IntegrationSuite; argv: string[] } | undefined {
  for (const suite of guardSuites(guard, units)) {
    const argv = guardArgv(suite, guardFiles(guard, suite), worktree);
    if (argv) return { suite, argv };
  }
  return undefined;
}

/** The guard's test files relative to the suite's folder (the suite may sit in a parent folder). */
function guardFiles(guard: HandoffGuard, suite: IntegrationSuite): string[] {
  const d0 = norm(suite.cwd || '.');
  const ws = norm(guard.workspace);
  return guard.tests.map((t) =>
    d0 === '.' || d0 === '' ? guardTestPath(guard, t) : posix.relative(d0, posix.join(ws, t)),
  );
}

/** One plan per guard present in the worktree, in table order: matched ones get their suite and command. */
export function planGuards(i: {
  worktree: string;
  changed: readonly string[];
  units: readonly IntegrationSuite[];
  table?: readonly HandoffGuard[];
}): GuardPlan[] {
  return presentGuards(i.worktree, i.table ?? HANDOFF_GUARDS).map((guard): GuardPlan => {
    const matched = guardMatches(guard, i.changed);
    if (!matched.length) return { guard, skipped: 'no_match' };
    if (!guardSuites(guard, i.units).length) return { guard, matched, skipped: 'no_suite' };
    const run = guardSuite(guard, i.units, i.worktree);
    if (!run) return { guard, matched, skipped: 'no_command' };
    return { guard, matched, suite: run.suite, argv: run.argv };
  });
}

/**
 * The brief with `checks.guards` set to the guards present in the worktree, for a builder or tester shift whose brief has
 * handoff checks (the shift prompt lists them); any other brief unchanged.
 */
export function withGuardNames(
  brief: ShiftBrief,
  worktree: string | undefined,
  table: readonly HandoffGuard[] = HANDOFF_GUARDS,
): ShiftBrief {
  const role = brief.role?.key;
  if (!worktree || !brief.checks || (role !== 'builder' && role !== 'tester')) return brief;
  const names = presentGuards(worktree, table).map((g) => g.name.slice(0, 50));
  if (!names.length) return brief;
  return { ...brief, checks: { ...brief.checks, guards: names.slice(0, 10) } };
}
