import { basename } from 'node:path';
import { redactOriginReason } from './git.ts';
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
  /** Commits reachable from `tip` and from none of `not`. A `not` commit that cannot be read is dropped (fail closed). */
  only(tip: string, not: readonly string[], max?: number): Promise<string[]>;
  isAncestor(a: string, b: string): Promise<boolean>;
  mergeBase(a: string, b: string): Promise<string | null>;
  /** The blob id of `path` at `commit`; null when the path is not there. */
  blobAt(commit: string, path: string): Promise<string | null>;
  /** Exclusions that could not be read (dropped), for a log line. */
  readonly dropped: string[];
}

const SHA = /^[0-9a-f]{40,64}$/;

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
  return {
    repo,
    dropped,
    async only(tip, not, max) {
      await need(tip);
      const keep: string[] = [];
      for (const n of new Set(not)) {
        if (n === tip) return [];
        if ((await have(n)) === null) keep.push(n);
        else dropped.push(n);
      }
      const args = ['rev-list', ...(max ? [`--max-count=${max}`] : []), tip];
      if (keep.length) args.push('--not', ...keep);
      const r = await run(args);
      if (r.code !== 0)
        throw new TrustedHistoryError(
          `the history of ${tip.slice(0, 10)} could not be read in the runner's private repository for ${repo}`,
        );
      return r.out
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean);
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
