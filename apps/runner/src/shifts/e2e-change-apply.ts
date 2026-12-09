import {
  type E2eChangeClaim,
  type E2eChangeEntry,
  type E2eChangeResult,
  type GuardViolation,
  openE2eChanges,
  type RoutedE2eChange,
  type ShiftBrief,
} from '@aom/shared';
import { git } from '../git/git.ts';
import { decideE2eRoute, routedEntriesProblem, routedNote } from './e2e-change-route.ts';
import { builderE2eMatcher, existedAtStart, type GuardInput, restoreOwnPaths, runGuard } from './guard.ts';

export interface E2eRouteInput {
  guard: GuardInput;
  brief: ShiftBrief;
  violations: readonly GuardViolation[];
  /** The environment the shift commits with (author and committer identity). */
  env?: Record<string, string>;
  /** Sends the runner-composed thread comment that records the entries (shift.report envelope `e2eChanges`). */
  sendComment: (note: string, entries: RoutedE2eChange[]) => void;
}

export type E2eRouteResult =
  /** Not routed: the original refusal stands. */
  | { routed: false; reason: string }
  /** Routed: the edits are out of the branch and the entries are recorded; `violations` is what a second guard found. */
  | { routed: true; note: string; restoreCommit?: string; violations: GuardViolation[] };

const isString = (v: unknown): v is string => typeof v === 'string';

/** basename -> count of tracked files that are E2E test content. */
async function e2eBasenames(worktree: string, globs: readonly string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const ls = await git(worktree, ['ls-files', '-z']);
  if (ls.exitCode !== 0) return out;
  const isE2e = builderE2eMatcher(globs);
  for (const p of ls.stdout.split('\0')) {
    if (!p || !isE2e(p)) continue;
    const b = p.slice(p.lastIndexOf('/') + 1);
    out.set(b, (out.get(b) ?? 0) + 1);
  }
  return out;
}

/**
 * A builder's success handoff refused ONLY by builder_edited_e2e, for existing specs the card asks to change: records an
 * "E2E change required" entry for the tester, restores the refused paths to their content at the shift start (never the
 * merge-base: an earlier tester edit stays), commits that restore alone and runs the guard again. Anything else (another
 * violation, a new spec, a path the card does not name, HEAD left the shift's history, a path the restore kept) is not
 * routed and the original refusal stands; so is an entry the server would refuse (its schema or the card's cap), checked
 * before anything is restored. Fail closed: the caller refuses when `violations` is not empty.
 */
export async function routeRefusedE2eEdit(input: E2eRouteInput): Promise<E2eRouteResult> {
  const { guard, brief, violations } = input;
  if (guard.roleKey !== 'builder') return { routed: false, reason: 'not a builder' };
  const only = violations.length === 1 ? violations[0] : undefined;
  if (!only || only.rule !== 'builder_edited_e2e') return { routed: false, reason: 'not the only violation' };
  const refused = only.paths ?? [];
  if (refused.length === 0) return { routed: false, reason: 'no refused paths reported' };
  for (const p of refused)
    if (!(await existedAtStart(guard, p))) return { routed: false, reason: `${p} is a new spec` };
  const fields = brief.card.fields ?? {};
  const decision = decideE2eRoute(refused, {
    requirements: isString(fields.requirements) ? fields.requirements : undefined,
    acceptanceCriteria: isString(fields.acceptanceCriteria) ? fields.acceptanceCriteria : undefined,
    reviewComments: brief.reviewComments ?? [],
    entries: (brief.e2eChanges ?? []) as E2eChangeEntry[],
    e2eBasenames: await e2eBasenames(guard.worktree, guard.e2eGlobs),
  });
  if (!decision.route) return { routed: false, reason: `not asked for: ${decision.unmatched.join(', ')}` };
  // Before any restore: an entry the server would refuse must leave the builder's working tree untouched.
  const problem = routedEntriesProblem(decision.newEntries, (brief.e2eChanges ?? []).length);
  if (problem) return { routed: false, reason: `cannot record the entry: ${problem}` };

  const restored = await restoreOwnPaths(guard, refused);
  if (!restored) return { routed: false, reason: 'HEAD left the shift history, or it could not be read' };
  if (restored.kept.length > 0)
    return { routed: false, reason: `not the shift's own change: ${restored.kept.join(', ')}` };

  // Recorded once the restore is sure: the server deduplicates, so a later refusal of the same handoff is harmless.
  const note = routedNote(refused, decision);
  input.sendComment(note, decision.newEntries);

  let restoreCommit: string | undefined;
  const staged = await git(guard.worktree, ['diff', '--cached', '--quiet', 'HEAD', '--', ...refused]);
  if (staged.exitCode === 1) {
    const c = await git(
      guard.worktree,
      [
        'commit',
        '--no-verify',
        '-m',
        `Restore ${refused.join(', ')} to the version before this branch's change`.slice(0, 500),
        '--',
        ...refused,
      ],
      { env: input.env },
    );
    if (c.exitCode !== 0)
      return {
        routed: true,
        note,
        violations: [{ ...only, detail: `${only.detail} (the restore could not be committed)` }],
      };
    restoreCommit = (await git(guard.worktree, ['rev-parse', 'HEAD'])).stdout.trim();
  }
  return { routed: true, note, restoreCommit, violations: await runGuard(guard) };
}

export interface TesterE2eCheckInput {
  worktree: string;
  startSha: string;
  /** The card's entries from the brief; the open ones are numbered 1..k in this order. */
  entries: readonly E2eChangeEntry[] | undefined;
  /** What the tester claimed (`--e2e-change-made <n>`, `--e2e-change-not-made "<n>: <why>"`). */
  claims: readonly E2eChangeClaim[] | undefined;
}

/**
 * The tester's report must account for every open "E2E change required" entry: made (a commit of this shift changes the
 * entry's paths; the newest one is recorded) or not made with a reason. Returns the results to send, or the refusal.
 */
export async function checkTesterE2eChanges(
  input: TesterE2eCheckInput,
): Promise<{ ok: true; results: E2eChangeResult[] } | { ok: false; error: string }> {
  const open = openE2eChanges(input.entries as E2eChangeEntry[] | undefined);
  const claims = input.claims ?? [];
  const results: E2eChangeResult[] = [];
  for (const c of claims)
    if (c.n > open.length)
      return {
        ok: false,
        error: `There is no open E2E change ${c.n} (${open.length === 0 ? 'none are open' : `1 to ${open.length}`})`,
      };
  for (const [i, entry] of open.entries()) {
    const n = i + 1;
    const mine = claims.filter((c) => c.n === n);
    if (mine.length !== 1)
      return {
        ok: false,
        error:
          mine.length === 0
            ? `E2E change ${n} (${entry.paths.join(', ')}) is not accounted for: add --e2e-change-made ${n} or --e2e-change-not-made "${n}: <why>"`
            : `E2E change ${n} is reported more than once: report it once, as made or as not made`,
      };
    const claim = mine[0] as E2eChangeClaim;
    if (!claim.made) {
      const why = (claim.why ?? '').trim();
      if (!why)
        return { ok: false, error: `E2E change ${n} is reported as not made without a reason: say why` };
      results.push({ entryId: entry.id, made: false, why: why.slice(0, 1000) });
      continue;
    }
    const log = await git(input.worktree, [
      'log',
      '--format=%H',
      `${input.startSha}..HEAD`,
      '--',
      ...entry.paths,
    ]);
    const commit = log.exitCode === 0 ? log.stdout.trim().split('\n')[0]?.trim() : '';
    if (!commit)
      return {
        ok: false,
        error: `E2E change ${n}: no commit on the branch changes ${entry.paths.join(', ')} in this shift: commit the change, or report it as not made with why`,
      };
    results.push({ entryId: entry.id, made: true, commit });
  }
  return { ok: true, results };
}
