import type { DiffStats } from '@aom/shared';
import picomatch from 'picomatch';
import {
  excludeStubs,
  placeholderPathsBetween,
  SANDBOX_STUB_NAMES,
} from '../adapters/sandbox-placeholders.ts';
import { type GitResult, git, gitOk, revParse } from './git.ts';
import { cloneRootOf, gitIn, hasCommitIn, ingest, type MergeRepo, withMergeRepo } from './merge-repo.ts';
import { DiffBaseError, type ReviewRefs, resolveReviewRefsIn } from './review-refs.ts';

const TEST_GLOBS = ['**/*.test.*', '**/*.spec.*', '**/test/**', '**/tests/**', '**/__tests__/**'];

/** Ref to diff against: `origin/<base>` when present, else `<base>`. */
export async function baseRef(worktree: string, baseBranch: string): Promise<string> {
  return (await revParse(worktree, `refs/remotes/origin/${baseBranch}`))
    ? `origin/${baseBranch}`
    : baseBranch;
}

/**
 * Where and against what the diff helpers read: `head` (default `HEAD`: an explicit sha when the commits are read from
 * the private merge repository) and `run` (git in that repository; default: git in the worktree).
 */
export interface DiffWhere {
  head?: string;
  run?: (args: string[]) => Promise<GitResult>;
}

/** Most paths a card's own change may name before the diff falls back to the whole `<base>...HEAD` range. */
const OWN_PATHS_MAX = 1500;

/**
 * The paths the card itself changed, when its branch merged other work in (`main`, or the working branch again):
 * `<base>...HEAD` then also lists everything that merge brought, so a small change that merged `main` looked large and
 * high-risk (2,000+ files of other people's work). Looks at the commits only the card branch has (not on the base, not on
 * `main`): a normal commit adds the files it changed, a merge adds only the files where it differs from git's own automatic
 * merge (`--remerge-diff`: the conflict resolutions). Null when the branch has no merge (the plain range is exact) or the list is too long to pass on.
 */
export async function ownChangedPaths(
  worktree: string,
  base: string,
  mainRef?: string,
  where: DiffWhere = {},
): Promise<string[] | null> {
  const head = where.head ?? 'HEAD';
  const run = where.run ?? ((args: string[]) => git(worktree, args));
  // GWP-67: `mainRef` comes from origin (ReviewRefs); absent means no main exclusion. The shared clone's
  // `origin/HEAD` is never read: an agent session can point it at one of the card's own commits and hide them.
  let main = mainRef;
  if (main && (await run(['rev-parse', '--verify', '--quiet', `${main}^{commit}`])).exitCode !== 0)
    main = undefined;
  const log = await run(['rev-list', '--parents', head, `^${base}`, ...(main ? [`^${main}`] : [])]);
  if (log.exitCode !== 0) return null;
  const commits = log.stdout
    .split('\n')
    .map((l) => l.trim().split(' '))
    .filter((c) => c[0]);
  if (!commits.some((c) => c.length > 2)) return null;
  const out = new Set<string>();
  for (const [sha, ...parents] of commits) {
    const r =
      parents.length > 1
        ? await run(['show', '--remerge-diff', '--name-only', '--format=', sha as string])
        : await run(['diff-tree', '--name-only', '--no-commit-id', '-r', '--root', sha as string]);
    if (r.exitCode !== 0) return null;
    for (const p of r.stdout.split('\n')) if (p.trim() && p.trim() !== sha) out.add(p.trim());
    if (out.size > OWN_PATHS_MAX) return null;
  }
  return [...out];
}

/**
 * `git diff` arguments limited to the card's own paths (literal pathspecs); the plain range when there is no limit.
 * `hide`: sandbox placeholders the range adds or drops (`cardPlaceholders`), left out either way.
 */
export function scoped(
  args: string[],
  own: string[] | null,
  hide: ReadonlySet<string> = new Set(),
): string[] {
  if (own === null) return hide.size ? [...args, '--', '.', ...excludeStubs(hide)] : args;
  return [...args, '--', ...own.filter((p) => !hide.has(p)).map((p) => `:(literal)${p}`)];
}

/**
 * The sandbox placeholders (empty `.idea`, `.bashrc`, ... at the root) that `<base>...HEAD` adds or drops: what a WIP
 * commit or an agent's `git add -A` put on the branch is never shown to the reviewers or counted (uat-runner-fixes-3).
 */
export async function cardPlaceholders(
  worktree: string,
  base: string,
  where: DiffWhere = {},
): Promise<Set<string>> {
  const head = where.head ?? 'HEAD';
  const run = where.run ?? ((args: string[]) => git(worktree, args));
  const r = await run([
    'diff',
    '--name-only',
    '-z',
    `${base}...${head}`,
    '--',
    ...SANDBOX_STUB_NAMES.map((n) => `:(top,literal)${n}`),
  ]);
  const names = r.stdout.split('\0').filter(Boolean);
  if (r.exitCode !== 0 || names.length === 0) return new Set();
  const mb = await run(['merge-base', base, head]);
  if (mb.exitCode !== 0 || !mb.stdout.trim()) return new Set();
  return placeholderPathsBetween(worktree, mb.stdout.trim(), head, names, run);
}

export interface DiffInput {
  worktree: string;
  baseBranch: string;
  architecturalGlobs: string[];
  /** The refs resolved once for this handoff (no network call then); absent: resolved here from origin. */
  refs?: ReviewRefs;
  /** The host's credentials for origin when the refs are resolved here; absent: git's own. */
  auth?: { args: string[]; env: Record<string, string> };
}

/**
 * D1: reads commits of the shared clone into the private repository, one fetch by sha each (upload-pack: every object
 * is hashed on arrival, so a forged object in the shared store cannot change what a diff there shows). Returns the
 * reason when one is refused or cannot be read, else null.
 */
export async function ingestForDiff(
  mr: MergeRepo,
  shas: Array<{ sha: string | undefined | null; what: string }>,
): Promise<string | null> {
  for (const s of shas) {
    if (!s.sha) continue;
    const got = await ingest(mr, s.sha, { what: s.what });
    if (!got.ok) return got.reason;
  }
  return null;
}

/** git in the private repository for a diff of `head`: attributes (binary, diff drivers) come from its committed files. */
export const diffRunIn =
  (mr: MergeRepo, head: string) =>
  (args: string[]): Promise<GitResult> =>
    gitIn(mr, ['-c', `attr.tree=${head}`, ...args]);

/**
 * `git diff --numstat <base>...HEAD` summarised, plus architectural path matches and the test file count. D1: read in
 * the runner's private repository on explicit shas, so a forged object in the shared clone cannot understate it.
 */
export async function computeDiffStats(input: DiffInput): Promise<DiffStats> {
  const wt = input.worktree;
  const clone = await cloneRootOf(wt);
  if (!clone) throw new DiffBaseError(`${wt} is not in a git clone`);
  const headSha = await gitOk(wt, ['rev-parse', 'HEAD']);
  const out = await withMergeRepo(clone, async (mr) => {
    // GWP-67: the base and main come from origin (or a runner-recorded tip), never from the shared clone's refs
    const refs = input.refs ?? (await resolveReviewRefsIn(mr, wt, input.baseBranch, input.auth));
    const baseSha = refs.baseSha;
    const bad = await ingestForDiff(mr, [
      { sha: headSha, what: "the card's commit" },
      { sha: refs.baseFrom === 'recorded' ? baseSha : null, what: `the diff base ${refs.label}` },
    ]);
    if (bad)
      throw new DiffBaseError(`the diff could not be read into the runner's private repository: ${bad}`);
    if (!(await hasCommitIn(mr, baseSha)))
      throw new DiffBaseError(`the diff base ${refs.label} is not in the runner's private repository`);
    const mainSha = refs.main && (await hasCommitIn(mr, refs.main.sha)) ? refs.main.sha : undefined;
    const run = diffRunIn(mr, headSha);
    const where: DiffWhere = { head: headSha, run };
    const hide = await cardPlaceholders(wt, baseSha, where);
    const own = (await ownChangedPaths(wt, baseSha, mainSha, where))?.filter((p) => !hide.has(p)) ?? null;
    if (own?.length === 0) return '';
    const d = await run(scoped(['diff', '--numstat', `${baseSha}...${headSha}`], own, hide));
    if (d.exitCode !== 0) throw new Error(`git diff --numstat failed: ${(d.stderr || d.stdout).trim()}`);
    return d.stdout;
  });
  let added = 0;
  let removed = 0;
  const paths: string[] = [];
  for (const line of out.split('\n')) {
    if (!line.trim()) continue;
    const [a, r, ...rest] = line.split('\t');
    added += a === '-' ? 0 : Number(a);
    removed += r === '-' ? 0 : Number(r);
    paths.push(rest.join('\t'));
  }
  const isArch = picomatch(input.architecturalGlobs.length ? input.architecturalGlobs : ['!**'], {
    dot: true,
  });
  const architecturalPaths = input.architecturalGlobs.length ? paths.filter((p) => isArch(p)) : [];

  // M9: how many changed files are tests (the HR board's "test coverage of its changes").
  const isTest = picomatch(TEST_GLOBS, { dot: true });
  const stats: DiffStats = {
    files: paths.length,
    added,
    removed,
    architecturalPaths,
    testFiles: paths.filter((p) => isTest(p)).length,
  };
  return stats;
}

export function riskTier(stats: DiffStats, cardType: string): 'small' | 'large' {
  if (stats.added + stats.removed >= 200 || stats.architecturalPaths.length > 0 || cardType === 'refactor') {
    return 'large';
  }
  return 'small';
}
