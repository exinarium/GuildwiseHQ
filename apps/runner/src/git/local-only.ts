import { isSafeGitRef } from '@aom/shared';
import { redactSecrets } from '../secrets/redact.ts';
import { type GitResult, git, revParse } from './git.ts';
import { knowClone, latestTip } from './pushable-tips.ts';

/**
 * gate-fixes-4 F1: a commit of a card branch that exists only on this clone's local base branch (not on origin): the
 * commit itself (by sha), or a rewritten copy of it (the same patch, `--cherry-mark`), for example a hand commit on the
 * clone's `main` that a builder's `git rebase main` carried into the card branch. Such a commit is never card content.
 */
export interface LocalOnlyCommit {
  sha: string;
  /** The commit's subject, secrets redacted. */
  subject: string;
  /** A rewritten copy of a local-only commit (found by its patch), not the commit itself. */
  copy: boolean;
}

const SHA = /^[0-9a-f]{40,64}$/;
const lines = (s: string) =>
  s
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

/** Runs git in the repository the commits are read from (default: `cwd`; the private merge repository for D1). */
export type Run = (args: string[]) => Promise<GitResult>;

/** Does `sha` change nothing against its first parent (an empty commit)? Never counted as a copy (two empty commits match). */
async function emptyCommit(run: Run, sha: string): Promise<boolean> {
  const r = await run(['diff-tree', '--no-commit-id', '--name-only', '-r', '--root', sha]);
  return r.exitCode === 0 && r.stdout.trim() === '';
}

/**
 * The commits of `head` that are not on origin (`originSha`, the Rule B tip) but exist only on the local `refs/heads/<b>`
 * of one of `bases`, by sha or as a patch-equal copy. Oldest first. Empty when no base branch has local-only commits.
 * Every git call goes through `git()`; only shas are passed to git.
 */
export async function localOnlyCommits(
  cwd: string,
  head: string,
  originSha: string,
  bases: string[],
  /**
   * For a repository other than the clone (the private one): `localTips` gives the tip of each local base branch as a
   * sha (read instead of `refs/heads/<b>` of `cwd`), `run` runs git there instead of in `cwd`.
   */
  opts: { localTips?: Record<string, string>; run?: Run } = {},
): Promise<LocalOnlyCommit[]> {
  const run: Run = opts.run ?? ((args) => git(cwd, args));
  if (!SHA.test(head) || !SHA.test(originSha)) return [];
  const own = await run(['rev-list', '--reverse', head, '--not', originSha]);
  if (own.exitCode !== 0) return [];
  const chain = lines(own.stdout);
  if (chain.length === 0) return [];
  const found = new Map<string, boolean>();
  for (const b of new Set(bases)) {
    if (!isSafeGitRef(b)) continue;
    const local = opts.localTips ? (opts.localTips[b] ?? null) : await revParse(cwd, `refs/heads/${b}`);
    if (!local) continue;
    const onlyLocal = await run(['rev-list', local, '--not', originSha]);
    const localSet = new Set(onlyLocal.exitCode === 0 ? lines(onlyLocal.stdout) : []);
    if (localSet.size === 0) continue;
    // the local-only commits themselves
    for (const c of chain) if (localSet.has(c) && !found.has(c)) found.set(c, false);
    // rewritten copies: commits of head (not of the local base) whose patch equals a local-only commit
    const marked = await run([
      'rev-list',
      '--right-only',
      '--cherry-mark',
      '--no-merges',
      `${local}...${head}`,
      '--not',
      originSha,
    ]);
    if (marked.exitCode !== 0) continue;
    for (const l of lines(marked.stdout)) {
      if (!l.startsWith('=')) continue;
      const sha = l.slice(1).trim();
      if (!SHA.test(sha) || found.has(sha)) continue;
      if (await emptyCommit(run, sha)) continue;
      found.set(sha, true);
    }
  }
  const out: LocalOnlyCommit[] = [];
  for (const sha of chain) {
    if (!found.has(sha)) continue;
    const s = await run(['log', '-1', '--format=%s', sha]);
    out.push({ sha, subject: redactSecrets(s.stdout.trim()).slice(0, 200), copy: found.get(sha) === true });
  }
  return out;
}

const listed = (dropped: LocalOnlyCommit[]) =>
  dropped.map((c) => `${c.sha.slice(0, 10)} ${c.subject}`).join('; ');

/** The card note for commits the runner left out of a card branch (S4). */
export function droppedNote(base: string, dropped: LocalOnlyCommit[]): string {
  const n = dropped.length;
  return `The runner left out ${n} commit${n === 1 ? '' : 's'} because ${n === 1 ? 'it is' : 'they are'} on this clone's local ${base} and not on origin: ${listed(dropped)}. If one is this card's work, push ${base} or tell the builder.`;
}

/** Why a card branch carrying local-only commits cannot be cleaned (or, at finalize, is refused). */
export function localOnlyRefusal(base: string, commits: LocalOnlyCommit[], extra = ''): string {
  const n = commits.length;
  return `${listed(commits)}: ${n === 1 ? 'this commit is' : 'these commits are'} only on this clone's local ${base}, not on origin (origin may have been rewritten)${extra}; remove ${n === 1 ? 'it' : 'them'} from the card branch, or push ${base} if ${n === 1 ? 'it belongs' : 'they belong'} there`;
}

/**
 * gate-fixes-4 Rework 1: origin has no branch `<base>` (deleted there). The local `refs/heads/<base>` may stand in only
 * when its tip is this runner's latest record of it (a runner move, the user's idle commit, or the seed); otherwise it may
 * carry a commit made while an agent session ran, and nothing is based on it. Returns that sha, or null.
 */
export async function trustedLocalBase(cwd: string, base: string): Promise<string | null> {
  if (!isSafeGitRef(base)) return null;
  const local = await revParse(cwd, `refs/heads/${base}`);
  if (!local) return null;
  await knowClone(cwd);
  return (await latestTip(cwd, `refs/heads/${base}`))?.sha === local ? local : null;
}

/** The refusal when origin lacks the base branch and the local one is not trusted (a card note and a WARN). */
export const baseMissingOnOrigin = (base: string): string =>
  `the base branch ${base} is missing on origin, and the local ${base} is not a tip this runner made or recorded (it may hold a commit made while an agent session was running): nothing is based on it. Push ${base} to origin, or set the card's base branch to one that exists there`;
