import { lstatSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { RemoveEmptyRefParamsSchema, RemoveStaleLockParamsSchema, type RepairLockName } from '@aom/shared';
import type { z } from 'zod';
import { findEmptyLooseRefs } from '../../../git/empty-refs.ts';
import { git } from '../../../git/git.ts';
import { protectedRef } from '../target.ts';
import type { RepairAction, RepairTarget } from '../types.ts';
import { refusal } from '../words.ts';

const lst = (p: string) => {
  try {
    return lstatSync(p);
  } catch {
    return undefined;
  }
};

const LOCK_MIN_AGE_MS = 120_000;
const COMMON_LOCKS: ReadonlySet<RepairLockName> = new Set(['branch', 'packed-refs', 'config']);

export const lockPath = (t: RepairTarget, name: RepairLockName): string =>
  name === 'index'
    ? join(t.admin, 'index.lock')
    : name === 'head'
      ? join(t.admin, 'HEAD.lock')
      : name === 'branch'
        ? join(t.common, `${t.branchRef}.lock`)
        : name === 'packed-refs'
          ? join(t.common, 'packed-refs.lock')
          : join(t.common, 'config.lock');

type LockP = z.infer<typeof RemoveStaleLockParamsSchema>;

/** Removes a stale git lock from the fixed set (index, HEAD, the card branch, packed-refs, a non-empty config). */
export const removeStaleLock: RepairAction<LockP> = {
  name: 'remove-stale-lock',
  params: RemoveStaleLockParamsSchema,
  summary:
    'remove-stale-lock [--lock index|head|branch|packed-refs|config]: remove a git lock no git process holds',
  async plan(ctx, p) {
    const names: RepairLockName[] = p.lock ? [p.lock] : ['index', 'head', 'branch', 'packed-refs', 'config'];
    const now = ctx.deps.now?.() ?? Date.now();
    const minAge = ctx.deps.lockMinAgeMs ?? LOCK_MIN_AGE_MS;
    const stale: { name: RepairLockName; path: string }[] = [];
    const fresh: string[] = [];
    for (const name of names) {
      const path = lockPath(ctx.target, name);
      const st = lst(path);
      if (!st || !st.isFile()) continue;
      if (name === 'config' && st.size === 0) continue; // a sandbox stub: its own cleanup
      if (now - st.mtimeMs < minAge) {
        fresh.push(name);
        continue;
      }
      stale.push({ name, path });
    }
    if (stale.length === 0)
      return {
        nothing: fresh.length
          ? `the lock is fresh (${fresh.join(', ')}); a git process may still hold it`
          : 'no stale lock',
      };
    return {
      touches: { refs: [], head: false, index: false, worktreeFiles: false, files: stale.map((s) => s.path) },
      describe: `remove ${stale.map((s) => s.name).join(', ')} lock (older than ${Math.round(minAge / 1000)} s, no shift holds the worktree; a git process outside the runner is covered by the age rule only)`,
      data: { locks: stale, common: stale.some((s) => COMMON_LOCKS.has(s.name)) },
    };
  },
  async apply(_ctx, plan) {
    for (const f of plan.touches.files) unlinkSync(f);
  },
  async verify(_ctx, plan) {
    const left = plan.touches.files.filter((f) => lst(f));
    return left.length ? `still there: ${left.join(', ')}` : null;
  },
};

const VALID_REF = /^([0-9a-f]{40}([0-9a-f]{24})?\n?|ref: refs\/\S+\n?)$/;

type RefP = z.infer<typeof RemoveEmptyRefParamsSchema>;

/** Removes an empty or corrupt loose ref file that breaks git fetch. */
export const removeEmptyRef: RepairAction<RefP> = {
  name: 'remove-empty-ref',
  params: RemoveEmptyRefParamsSchema,
  summary:
    'remove-empty-ref [--ref <refs/...>]: remove an empty or corrupt loose ref file that breaks git fetch',
  async plan(ctx, p) {
    const t = ctx.target;
    let found: { ref: string; path: string; ino: number; dev: number }[];
    if (p.ref) {
      const path = join(t.common, p.ref);
      const st = lst(path);
      if (!st?.isFile()) return { nothing: `${p.ref} has no loose ref file` };
      let text = '';
      try {
        text = readFileSync(path, 'utf8');
      } catch {}
      if (st.size > 0 && VALID_REF.test(text)) return { nothing: `${p.ref} is a valid ref` };
      found = [{ ref: p.ref, path, ino: st.ino, dev: st.dev }];
    } else found = findEmptyLooseRefs(t.common, { gitDir: t.common });
    if (found.length === 0) return { nothing: 'no empty ref file' };
    for (const f of found) if (protectedRef(t, f.ref)) return { refused: refusal('protected_branch', f.ref) };
    return {
      touches: { refs: [], head: false, index: false, worktreeFiles: false, files: found.map((f) => f.path) },
      describe: `remove the empty or corrupt ref file ${found.map((f) => f.ref).join(', ')}`,
      data: { found },
    };
  },
  async apply(_ctx, plan) {
    for (const f of (plan.data as { found: { path: string; ino: number; dev: number }[] }).found) {
      const again = lst(f.path);
      if (!again?.isFile() || again.ino !== f.ino || again.dev !== f.dev)
        throw new Error(`${f.path} changed`);
      unlinkSync(f.path);
    }
  },
  async verify(ctx, plan) {
    const left = plan.touches.files.filter((f) => lst(f));
    if (left.length) return `still there: ${left.join(', ')}`;
    const r = await git(ctx.target.worktree, ['for-each-ref', '--format=%(refname)']);
    return r.exitCode === 0 ? null : `git for-each-ref still fails: ${r.stderr.trim()}`;
  },
};
