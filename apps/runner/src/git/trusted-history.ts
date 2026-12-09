import { basename } from 'node:path';
import { type GitResult, redactOriginReason } from './git.ts';
import { cloneRootOf, gitIn, hasCommitIn, ingest, type MergeRepo, withMergeRepo } from './merge-repo.ts';

/**
 * A history question could not be answered in the runner's private repository. The message names the repository,
 * the commit and git's first line.
 */
export class TrustedHistoryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TrustedHistoryError';
  }
}

/**
 * Ancestry read in the runner's private merge repository, never in the shared clone's object store (sessions can write
 * loose objects there, and git does not re-hash them on read). Commits come in by `ingest` (upload-pack plus index-pack,
 * so every object is hashed again) unless they are already there (fetched from origin). No network call.
 */
export interface TrustedHistory {
  readonly repo: string;
  /**
   * Commits reachable from `tip` and from none of `not`. A `not` commit that cannot be read is dropped (fail closed), or,
   * with `strictNot`, throws. `noMerges`: merge commits are left out.
   */
  only(tip: string, not: readonly string[], max?: number, o?: OnlyOptions): Promise<string[]>;
  /** Whether `sha` is (or can be ingested as) a commit here. Never throws. */
  has(sha: string): Promise<boolean>;
  /**
   * Merge commits reachable from `tip` and from none of `not`, each with its parents. `strict` exclusions must be
   * readable (else it throws); the other exclusions are dropped when they cannot be read.
   */
  merges(
    tip: string,
    not: readonly string[],
    strict?: readonly string[],
  ): Promise<Array<{ sha: string; parents: string[] }>>;
  /** The paths that differ between the commits `a` and `b`. */
  diffNames(a: string, b: string): Promise<Set<string>>;
  /** The parents of a commit, first parent first. */
  parents(sha: string): Promise<string[]>;
  /**
   * A read-only git command run here, for helpers that take a `run`. The caller has already made the commits it names
   * available through another call.
   */
  read(args: string[]): Promise<GitResult>;
  isAncestor(a: string, b: string): Promise<boolean>;
  mergeBase(a: string, b: string): Promise<string | null>;
  /** The blob id of `path` at `commit`; null when the path is not there. */
  blobAt(commit: string, path: string): Promise<string | null>;
  /** Exclusions that could not be read (dropped), for a log line. */
  readonly dropped: string[];
}

export interface OnlyOptions {
  /** An exclusion that cannot be read throws instead of being dropped. */
  strictNot?: boolean;
  /** rev-list --no-merges. */
  noMerges?: boolean;
}

const SHA = /^[0-9a-f]{40,64}$/;

const nonEmptyLines = (out: string): string[] =>
  out
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

/** A trusted-history view over an open private repository (the caller holds it). */
export function trustedHistoryIn(mr: MergeRepo): TrustedHistory {
  const repo = basename(mr.clone);
  const known = new Map<string, Promise<string | null>>();
  const dropped: string[] = [];
  /** Null when `sha` is a commit here; else why it could not be brought in. */
  const have = (sha: string): Promise<string | null> => {
    let p = known.get(sha);
    if (!p) {
      p = (async () => {
        if (!SHA.test(sha)) return `${sha.slice(0, 40)} is not a commit id`;
        if (await hasCommitIn(mr, sha)) return null;
        const r = await ingest(mr, sha, { what: `commit ${sha.slice(0, 10)}` });
        return r.ok ? null : r.reason;
      })();
      known.set(sha, p);
    }
    return p;
  };
  const need = async (sha: string): Promise<void> => {
    const why = await have(sha);
    if (why !== null)
      throw new TrustedHistoryError(
        `commit ${sha.slice(0, 10)} could not be read into the runner's private repository for ${repo}: ${redactOriginReason(why)}`,
      );
  };
  const run = async (args: string[]): Promise<{ code: number; out: string }> => {
    const r = await gitIn(mr, args);
    return { code: r.exitCode, out: r.stdout };
  };
  /** The exclusions that can be read here; `strict` ones that cannot throw, the others are dropped. */
  const readable = async (
    not: Iterable<string>,
    strict: (n: string) => boolean,
  ): Promise<string[]> => {
    const keep: string[] = [];
    for (const n of new Set(not)) {
      if (strict(n)) {
        await need(n);
        keep.push(n);
      } else if ((await have(n)) === null) keep.push(n);
      else dropped.push(n);
    }
    return keep;
  };
  const historyError = (tip: string): TrustedHistoryError =>
    new TrustedHistoryError(
      `the history of ${tip.slice(0, 10)} could not be read in the runner's private repository for ${repo}`,
    );
  return {
    repo,
    dropped,
    async only(tip, not, max, o = {}) {
      await need(tip);
      if (not.includes(tip)) {
        // still fail closed on an unreadable strict exclusion
        if (o.strictNot) for (const n of not) await need(n);
        return [];
      }
      const keep = await readable(not, () => o.strictNot === true);
      const args = [
        'rev-list',
        ...(o.noMerges ? ['--no-merges'] : []),
        ...(max ? [`--max-count=${max}`] : []),
        tip,
      ];
      if (keep.length) args.push('--not', ...keep);
      const r = await run(args);
      if (r.code !== 0) throw historyError(tip);
      return nonEmptyLines(r.out);
    },
    async has(sha) {
      try {
        return (await have(sha)) === null;
      } catch {
        return false;
      }
    },
    async merges(tip, not, strict = []) {
      await need(tip);
      const strictSet = new Set(strict);
      const keep = await readable([...not, ...strict], (n) => strictSet.has(n));
      const args = ['rev-list', '--merges', '--parents', tip];
      if (keep.length) args.push('--not', ...keep);
      const r = await run(args);
      if (r.code !== 0) throw historyError(tip);
      return nonEmptyLines(r.out).map((l) => {
        const [sha = '', ...parents] = l.split(' ');
        return { sha, parents };
      });
    },
    async diffNames(a, b) {
      await need(a);
      await need(b);
      const r = await run(['diff', '--name-only', '--no-renames', a, b]);
      if (r.code !== 0)
        throw new TrustedHistoryError(
          `${a.slice(0, 10)}..${b.slice(0, 10)} could not be compared in the runner's private repository for ${repo}`,
        );
      return new Set(nonEmptyLines(r.out));
    },
    async parents(sha) {
      await need(sha);
      const r = await run(['rev-list', '--parents', '-n', '1', sha]);
      if (r.code !== 0) throw historyError(sha);
      return (r.out.trim().split(' ') ?? []).slice(1).filter(Boolean);
    },
    read(args) {
      return gitIn(mr, args);
    },
    async isAncestor(a, b) {
      await need(a);
      await need(b);
      return (await run(['merge-base', '--is-ancestor', a, b])).code === 0;
    },
    async mergeBase(a, b) {
      await need(a);
      await need(b);
      const r = await run(['merge-base', a, b]);
      const out = r.out.trim();
      return r.code === 0 && out ? out : null;
    },
    async blobAt(commit, path) {
      await need(commit);
      const r = await run(['rev-parse', '--verify', '--quiet', `${commit}:${path}`]);
      return r.code === 0 && r.out.trim() ? r.out.trim() : null;
    },
  };
}

/** Runs `fn` with the trusted history of the clone `dir` belongs to (a clone or one of its worktrees). */
export async function withTrustedHistory<T>(dir: string, fn: (h: TrustedHistory) => Promise<T>): Promise<T> {
  const clone = await cloneRootOf(dir);
  if (!clone) throw new TrustedHistoryError(`${basename(dir)} is not a git clone`);
  try {
    return await withMergeRepo(clone, (mr) => fn(trustedHistoryIn(mr)));
  } catch (err) {
    if (err instanceof TrustedHistoryError) throw err;
    throw new TrustedHistoryError(
      `the runner's private repository for ${basename(clone)} could not be used: ${redactOriginReason(err instanceof Error ? err.message : String(err))}`,
    );
  }
}
