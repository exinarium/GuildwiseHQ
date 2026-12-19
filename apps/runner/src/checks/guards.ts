import { existsSync } from 'node:fs';
import { join, posix } from 'node:path';
import {
  FILES_TOKEN,
  guardTestPath,
  HANDOFF_GUARDS,
  type HandoffGuard,
  type IntegrationSuite,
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
  /** Why it does not run: nothing changed in its paths, or no unit suite with a handoff command covers its workspace. */
  skipped?: 'no_match' | 'no_suite';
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

/**
 * The confirmed unit suite a guard runs in: a unit suite with a handoff command that holds `{files}` as a whole argument,
 * whose folder equals the guard's workspace, else the deepest one whose folder contains it.
 */
export function guardSuite(
  guard: HandoffGuard,
  units: readonly IntegrationSuite[],
): IntegrationSuite | undefined {
  const ws = norm(guard.workspace) === '.' ? '' : norm(guard.workspace);
  let best: IntegrationSuite | undefined;
  let bestLen = -1;
  for (const u of units) {
    if (u.kind !== 'unit' || !u.handoffCmd?.includes(FILES_TOKEN)) continue;
    if (u.handoffCmd.some((a) => a !== FILES_TOKEN && a.includes(FILES_TOKEN))) continue;
    const d0 = norm(u.cwd || '.');
    const d = d0 === '.' ? '' : d0;
    const inside = d === '' || ws === d || ws.startsWith(`${d}/`);
    if (inside && d.length > bestLen) {
      best = u;
      bestLen = d.length;
    }
  }
  return best;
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
    const suite = guardSuite(guard, i.units);
    if (!suite) return { guard, matched, skipped: 'no_suite' };
    // the tests are relative to the workspace; the suite may sit in a parent folder
    const d0 = norm(suite.cwd || '.');
    const ws = norm(guard.workspace);
    const rel = (t: string) =>
      d0 === '.' || d0 === '' ? guardTestPath(guard, t) : posix.relative(d0, posix.join(ws, t));
    return {
      guard,
      matched,
      suite,
      argv: withFiles(suite.handoffCmd as string[], guard.tests.map(rel)),
    };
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
