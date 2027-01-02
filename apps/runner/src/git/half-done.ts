import { existsSync, lstatSync, readdirSync, readFileSync, rmdirSync, unlinkSync } from 'node:fs';
import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import {
  excludeStubs,
  otherShiftsWork,
  sandboxStubNoise,
  withWorktreeHeld,
} from '../adapters/sandbox-placeholders.ts';
import { git } from './git.ts';
import { withInstallOutputIgnored } from './install-output.ts';

/**
 * A rebase, merge, cherry-pick or revert left half done in a card worktree, and the files such an operation leaves
 * behind when it failed without leaving any state (a checkout that stopped on a read-only folder): found, kept and
 * undone before the runner commits the leftovers of a shift.
 */

export type GitOperation = 'rebase' | 'merge' | 'cherry-pick' | 'revert';

/** The runner's identity for the evidence it keeps (a local ref, never pushed): works without a Commit as. */
const SET_ASIDE_IDENTITY = {
  GIT_AUTHOR_NAME: 'Guildwise runner',
  GIT_AUTHOR_EMAIL: 'runner@guildwise.invalid',
  GIT_COMMITTER_NAME: 'Guildwise runner',
  GIT_COMMITTER_EMAIL: 'runner@guildwise.invalid',
};

/** Paths given to git are literal paths, never pathspec magic or globs. */
const LITERAL = { GIT_LITERAL_PATHSPECS: '1' };

const STATE_NAMES = [
  'rebase-merge',
  'rebase-apply',
  'MERGE_HEAD',
  'CHERRY_PICK_HEAD',
  'REVERT_HEAD',
  'sequencer',
] as const;

const readTrim = (p: string): string => {
  try {
    return readFileSync(p, 'utf8').trim();
  } catch {
    return '';
  }
};

/** The state files of this worktree's own git dir (`rev-parse --git-path`, never another worktree's). Null: git failed. */
async function statePaths(worktree: string): Promise<Record<(typeof STATE_NAMES)[number], string> | null> {
  const r = await git(worktree, [
    'rev-parse',
    '--path-format=absolute',
    ...STATE_NAMES.flatMap((n) => ['--git-path', n]),
  ]);
  if (r.exitCode !== 0) return null;
  const lines = r.stdout.split('\n').map((l) => l.trim());
  if (lines.length < STATE_NAMES.length) return null;
  const out = {} as Record<(typeof STATE_NAMES)[number], string>;
  STATE_NAMES.forEach((n, i) => {
    out[n] = lines[i] ?? '';
  });
  return out;
}

/** The operation in progress in this worktree, with what it brings in (the rebase's new base, the merged commit, ...). */
export async function operationInProgress(
  worktree: string,
): Promise<{ op: GitOperation; target?: string } | null> {
  const p = await statePaths(worktree);
  if (!p) return null;
  const withTarget = (op: GitOperation, target: string) => (target ? { op, target } : { op });
  for (const dir of ['rebase-merge', 'rebase-apply'] as const)
    if (existsSync(p[dir])) return withTarget('rebase', readTrim(join(p[dir], 'onto')));
  if (existsSync(p.MERGE_HEAD)) return withTarget('merge', readTrim(p.MERGE_HEAD).split('\n')[0] ?? '');
  if (existsSync(p.CHERRY_PICK_HEAD)) return withTarget('cherry-pick', readTrim(p.CHERRY_PICK_HEAD));
  if (existsSync(p.REVERT_HEAD)) return withTarget('revert', readTrim(p.REVERT_HEAD));
  if (existsSync(p.sequencer)) {
    const first = readTrim(join(p.sequencer, 'todo')).split('\n')[0] ?? '';
    const [verb, sha] = first.split(/\s+/);
    const op: GitOperation = verb === 'revert' || verb === 'r' ? 'revert' : 'cherry-pick';
    return withTarget(op, sha ?? '');
  }
  return null;
}

/** A commit whose files may have been left in the worktree: what it brings is `diff(from..sha)`. */
export interface ForeignSource {
  sha: string;
  /** Default: the merge base of HEAD and `sha`. */
  from?: string;
}

export interface ForeignPath {
  path: string;
  kind: 'added' | 'modified' | 'deleted';
  /** The source commit whose content the path has. */
  source: string;
  /** The source changed this path since its fork from HEAD (weak: the card's own change undone back to the fork). */
  strong: boolean;
}

interface RawEntry {
  status: string;
  path: string;
}

/** `diff --raw -z --no-renames` entries. */
async function rawDiff(worktree: string, a: string, b: string): Promise<RawEntry[] | null> {
  const r = await git(worktree, ['diff', '--raw', '-z', '--no-renames', '--no-ext-diff', a, b]);
  if (r.exitCode !== 0) return null;
  const out: RawEntry[] = [];
  const parts = r.stdout.split('\0');
  for (let i = 0; i < parts.length; ) {
    const head = parts[i++] ?? '';
    if (!head.startsWith(':')) continue;
    const status = (head.slice(1).split(' ')[4] ?? '')[0] ?? '';
    out.push({ status, path: parts[i++] ?? '' });
  }
  return out;
}

const resolveSha = async (worktree: string, rev: string): Promise<string> => {
  const r = await git(worktree, ['rev-parse', '-q', '--verify', `${rev}^{commit}`]);
  return r.exitCode === 0 ? r.stdout.trim() : '';
};

/**
 * The tree `git add -A` would make of the worktree, on a temporary copy of the index (the real index is never
 * touched), install output and the sandbox's empty stubs left out. Null when git failed.
 */
async function pendingTree(worktree: string, gitPrefix: string[]): Promise<string | null> {
  const dir = await mkdtemp(join(tmpdir(), 'aom-half-done-'));
  try {
    const tmpIdx = join(dir, 'index');
    const env = { GIT_INDEX_FILE: tmpIdx };
    const idx = await git(worktree, ['rev-parse', '--path-format=absolute', '--git-path', 'index']);
    if (idx.exitCode !== 0) return null;
    const real = idx.stdout.trim();
    if (real && existsSync(real)) await copyFile(real, tmpIdx);
    else if ((await git(worktree, ['read-tree', 'HEAD'], { env })).exitCode !== 0) return null;
    const stubs = await sandboxStubNoise(worktree);
    if (
      (await git(worktree, [...gitPrefix, 'add', '-A', '--', '.', ...excludeStubs(stubs)], { env }))
        .exitCode !== 0
    )
      return null;
    const wt = await git(worktree, ['write-tree'], { env });
    return wt.exitCode === 0 ? wt.stdout.trim() : null;
  } catch {
    return null;
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * Read only. The pending paths (what `add -A` would commit) whose content equals a source commit and not HEAD. Per source
 * C (skipped when it is HEAD, or, without `from`, an ancestor of HEAD or without a merge base):
 *   strong: C changed the path since `from` and the pending content is C's (a deletion in both counts too);
 *   weak (only when C has a strong path): the pending content is C's although C did not change the path, i.e. the
 *   card's own change set back to the fork's version (a failed checkout writes the new base's files over the card's).
 * `tree`: the pending tree when the caller already has it (else it is built here with `gitPrefix`).
 */
export async function foreignPaths(
  worktree: string,
  sources: ForeignSource[],
  gitPrefix: string[],
  tree?: string,
): Promise<ForeignPath[]> {
  if (!sources.length) return [];
  const head = await resolveSha(worktree, 'HEAD');
  if (!head) return [];
  const pending = tree ?? (await pendingTree(worktree, gitPrefix));
  if (!pending) return [];
  const p = await rawDiff(worktree, 'HEAD', pending);
  if (!p?.length) return [];
  const kindOf = (s: string): ForeignPath['kind'] =>
    s === 'A' ? 'added' : s === 'D' ? 'deleted' : 'modified';
  const found = new Map<string, ForeignPath>();
  const seen = new Set<string>();
  for (const src of sources) {
    const c = await resolveSha(worktree, src.sha);
    if (!c || c === head || seen.has(`${c}:${src.from ?? ''}`)) continue;
    seen.add(`${c}:${src.from ?? ''}`);
    let from = src.from ? await resolveSha(worktree, src.from) : '';
    if (!src.from) {
      if ((await git(worktree, ['merge-base', '--is-ancestor', c, head])).exitCode === 0) continue;
      const mb = await git(worktree, ['merge-base', head, c]);
      if (mb.exitCode !== 0) continue;
      from = mb.stdout.trim().split('\n')[0] ?? '';
    }
    if (!from) continue;
    const brings = await rawDiff(worktree, from, c);
    const differs = await rawDiff(worktree, c, pending);
    if (!brings || !differs) continue;
    const changedByC = new Set(brings.map((e) => e.path));
    const notLikeC = new Set(differs.map((e) => e.path));
    const likeC = p.filter((e) => !notLikeC.has(e.path));
    const strong = likeC.filter((e) => changedByC.has(e.path));
    if (!strong.length) continue;
    for (const e of strong)
      found.set(e.path, { path: e.path, kind: kindOf(e.status), source: c, strong: true });
    for (const e of likeC)
      if (!changedByC.has(e.path) && !found.has(e.path))
        found.set(e.path, { path: e.path, kind: kindOf(e.status), source: c, strong: false });
  }
  return [...found.values()].sort((a, b) => a.path.localeCompare(b.path));
}

export interface SettleResult {
  operation?: GitOperation;
  /** The operation's target (the rebase's new base, the merged commit), when known. */
  target?: string;
  aborted: boolean;
  /** Paths restored to the branch's last commit (or removed, when they were new). */
  setAside: ForeignPath[];
  /** The ref that keeps the whole worktree as it was before anything was touched. */
  keptAt?: string;
  /** The branch's commit after the settle. */
  head?: string;
  /** Empty: the worktree is on its branch, with no operation in progress and no foreign path. */
  problems: string[];
}

export interface SettleOptions {
  branch: string;
  sources: ForeignSource[];
  /** A merge in progress is left alone (the architect's merge of the main branch, resolved in its shift). */
  keepMerge: boolean;
  shiftId: string;
}

const safeRefPart = (s: string): string => s.replace(/[^\w.-]+/g, '-').replace(/^[.-]+/, '') || 'branch';

/** Keeps the whole worktree (as `add -A` sees it) as a commit on HEAD under `refs/guildwise/set-aside/...`. */
async function snapshot(
  worktree: string,
  o: SettleOptions,
  gitPrefix: string[],
  what: string,
): Promise<{ ref: string } | { error: string }> {
  const tree = await pendingTree(worktree, gitPrefix);
  if (!tree) return { error: 'the worktree could not be read to keep it' };
  const head = await resolveSha(worktree, 'HEAD');
  const c = await git(
    worktree,
    [
      'commit-tree',
      tree,
      ...(head ? ['-p', head] : []),
      '-m',
      `set aside: worktree of ${o.branch} before ${what}`,
    ],
    { env: SET_ASIDE_IDENTITY },
  );
  const sha = c.stdout.trim();
  if (c.exitCode !== 0 || !sha)
    return { error: `git commit-tree failed: ${c.stderr.trim().split('\n')[0] ?? ''}` };
  const ref = `refs/guildwise/set-aside/${safeRefPart(o.shiftId.slice(0, 8))}/${safeRefPart(o.branch)}-${sha.slice(0, 10)}`;
  const u = await git(worktree, ['update-ref', ref, sha]);
  if (u.exitCode !== 0) return { error: `git update-ref failed: ${u.stderr.trim().split('\n')[0] ?? ''}` };
  return { ref };
}

/** Removes a file the operation added: inside the worktree only, never through a link, then the folders it emptied. */
function unlinkAdded(worktree: string, path: string): boolean {
  const root = resolve(worktree);
  const abs = resolve(root, path);
  const rel = relative(root, abs);
  if (!rel || rel.startsWith('..') || isAbsolute(rel) || rel.split(/[\\/]/)[0] === '.git') return false;
  // no folder on the way may be a link (the file would be outside the worktree)
  let dir = dirname(abs);
  while (dir !== root && dir.startsWith(root)) {
    try {
      if (lstatSync(dir).isSymbolicLink()) return false;
    } catch {
      return true;
    }
    dir = dirname(dir);
  }
  try {
    const st = lstatSync(abs);
    if (st.isDirectory()) return false;
    unlinkSync(abs);
  } catch {
    return !existsSync(abs);
  }
  for (let d = dirname(abs); d !== root && d.startsWith(root); d = dirname(d)) {
    try {
      if (readdirSync(d).length > 0) break;
      rmdirSync(d);
    } catch {
      break;
    }
  }
  return true;
}

/**
 * Host side, with no session working in the worktree. Takes a half-finished operation and the files of another branch
 * out of the worktree, so the leftovers commit holds only the agent's own work:
 *  1. detect the operation (and its target) and the foreign paths;
 *  2. if there is anything to do: keep the whole worktree under `refs/guildwise/set-aside/...` FIRST; if that fails
 *     nothing is touched and `problems` says why (the caller then commits nothing);
 *  3. `git <op> --abort`, then check the operation is gone and HEAD is on the branch;
 *  4. restore the foreign paths to HEAD (new ones are removed).
 * With `keepMerge` a merge in progress is left as it is.
 */
export async function settleHalfDone(worktree: string, o: SettleOptions): Promise<SettleResult> {
  return withWorktreeHeld(worktree, 'settle', () =>
    withInstallOutputIgnored(worktree, (prefix) => settleLocked(worktree, o, prefix), {}),
  );
}

async function settleLocked(worktree: string, o: SettleOptions, prefix: string[]): Promise<SettleResult> {
  const result: SettleResult = { aborted: false, setAside: [], problems: [] };
  const found = await operationInProgress(worktree);
  if (found?.op === 'merge' && o.keepMerge) return result;
  const opSources = (f: NonNullable<typeof found>): ForeignSource[] => {
    if (!f.target) return [];
    if (f.op === 'cherry-pick') return [{ sha: f.target, from: `${f.target}^` }];
    if (f.op === 'revert') return [{ sha: `${f.target}^`, from: f.target }];
    return [{ sha: f.target }];
  };
  const sources = [...(found ? opSources(found) : []), ...o.sources];
  if (found) {
    result.operation = found.op;
    if (found.target) result.target = found.target;
  }
  // nothing in progress: only foreign paths are a reason to act (an ordinary dirty tree is left alone)
  const before = found ? [] : await foreignPaths(worktree, sources, prefix);
  if (!found && before.length === 0) return result;
  const kept = await snapshot(
    worktree,
    o,
    prefix,
    found ? `aborting a ${found.op}` : 'restoring files of another branch',
  );
  if ('error' in kept) {
    result.problems.push(
      `the worktree could not be kept before changing it (${kept.error}); nothing was changed`,
    );
    return result;
  }
  result.keptAt = kept.ref;
  if (found) {
    const a = await git(worktree, [found.op, '--abort']);
    const still = await operationInProgress(worktree);
    if (still) {
      result.problems.push(
        `git ${found.op} --abort did not end the ${found.op}${a.exitCode !== 0 ? ` (${a.stderr.trim().split('\n')[0] ?? ''})` : ''}`,
      );
      return result;
    }
    result.aborted = true;
  }
  const on = await git(worktree, ['symbolic-ref', '-q', 'HEAD']);
  if (on.stdout.trim() !== `refs/heads/${o.branch}`) {
    result.problems.push(`the worktree is not on ${o.branch} (HEAD is ${on.stdout.trim() || 'detached'})`);
    return result;
  }
  const foreign = found ? await foreignPaths(worktree, sources, prefix) : before;
  const tracked = foreign.filter((f) => f.kind !== 'added').map((f) => f.path);
  const added = foreign.filter((f) => f.kind === 'added').map((f) => f.path);
  if (tracked.length) {
    const r = await git(worktree, ['restore', '--source=HEAD', '--staged', '--worktree', '--', ...tracked], {
      env: LITERAL,
    });
    if (r.exitCode !== 0)
      result.problems.push(
        `git restore of ${tracked.length} files failed: ${r.stderr.trim().split('\n')[0] ?? ''}`,
      );
  }
  if (added.length) {
    await git(worktree, ['rm', '--cached', '-q', '--ignore-unmatch', '--', ...added], { env: LITERAL });
    const left = added.filter((p) => !unlinkAdded(worktree, p));
    if (left.length)
      result.problems.push(`these new files could not be removed: ${left.slice(0, 10).join(', ')}`);
  }
  result.setAside = foreign;
  result.head = await resolveSha(worktree, 'HEAD');
  return result;
}

/** Something was found and done (or could not be done). */
export const settleDidSomething = (r: SettleResult): boolean =>
  !!r.operation || r.setAside.length > 0 || r.problems.length > 0;

const MAX_LISTED = 30;

/** The note for the shift log and the card thread. */
export function halfDoneNote(
  r: SettleResult,
  o: { branch: string; where: 'shift_end' | 'shift_start'; shiftId: string },
): string {
  const when =
    o.where === 'shift_end'
      ? `At the end of shift ${o.shiftId.slice(0, 8)}`
      : `At the start of shift ${o.shiftId.slice(0, 8)}`;
  const lines: string[] = [];
  const target = r.target ? ` (${r.operation === 'rebase' ? 'onto' : 'of'} ${r.target.slice(0, 7)})` : '';
  if (r.operation)
    lines.push(
      `${when} the worktree of ${o.branch} had a ${r.operation} in progress${target}.` +
        (r.aborted
          ? ` The runner aborted it; the branch is on ${(r.head ?? '').slice(0, 7) || 'its last commit'}.`
          : ' The runner could not abort it.'),
    );
  else if (r.setAside.length) lines.push(`${when} the worktree of ${o.branch} held files of another branch.`);
  if (r.setAside.length) {
    lines.push(
      `${r.setAside.length} file${r.setAside.length === 1 ? '' : 's'} had the content of another branch and were not this card's change; they were restored to the branch's last commit (new ones removed):`,
    );
    for (const f of r.setAside.slice(0, MAX_LISTED)) lines.push(`- \`${f.path}\` (${f.kind})`);
    if (r.setAside.length > MAX_LISTED) lines.push(`- ... and ${r.setAside.length - MAX_LISTED} more`);
  }
  if (r.keptAt)
    lines.push(`The worktree as it was is kept at \`${r.keptAt}\` (\`git diff HEAD ${r.keptAt}\` shows it).`);
  if (r.problems.length)
    lines.push(
      `Not finished: ${r.problems.join('; ')}. The leftovers were not committed; the worktree needs a look before the next shift.`,
    );
  else
    lines.push(
      "Uncommitted changes that are the agent's own stay in the worktree. To bring the branch up to date, ask the runner; do not rebase or merge in the sandbox.",
    );
  return lines.join('\n');
}

/**
 * The `settle` hook for `ensureWorktree` at the start of a shift: a worktree an earlier shift left mid-rebase
 * (detached) or mid-merge is settled before it is reused. Never while another shift or chat works there; the runner's
 * own hold (the one `ensureWorktree` takes around the hook) does not count. `onSettled` gets the note when it acted.
 */
export function startSettleHook(o: {
  shiftId: string;
  keepMerge: boolean;
  onSettled: (r: SettleResult, note: string) => void;
}): (path: string, branch: string) => Promise<SettleResult | null> {
  return async (path, branch) => {
    if (otherShiftsWork(path, o.shiftId)) return null;
    const r = await settleHalfDone(path, { branch, sources: [], keepMerge: o.keepMerge, shiftId: o.shiftId });
    if (settleDidSomething(r))
      o.onSettled(r, halfDoneNote(r, { branch, where: 'shift_start', shiftId: o.shiftId }));
    return r;
  };
}
