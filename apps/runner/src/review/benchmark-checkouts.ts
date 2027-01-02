/**
 * The review benchmark's checkout roots under the runner data dir. The runner itself sweeps stale roots at start, so this
 * module ships in the release bundle: it must import nothing from `review/benchmark/` (that folder reaches the
 * benchmark set under `benchmarks/`, which the release workspace does not have).
 */
import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, rmdirSync, rmSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

/**
 * Holds one folder per card-review run under the runner data dir; never the live `worktrees` folder (the runner and its
 * DevOps worktree guard watch that one and would take a sample for a real card).
 */
export const CHECKOUTS_DIR = 'review-checkouts';

const ROOT_NAME = /^[0-9a-f]{12}$/;

/** A fresh checkout root name (12 hex): taken first so the benchmark lease can name it before the folder exists. */
export const newCheckoutRootName = (): string => randomBytes(6).toString('hex');

/** Creates this run's own checkout root: <dataRoot>/review-checkouts/<12 hex>. Never reused, never shared. */
export function createCheckoutRoot(dataRoot: string, name: string = newCheckoutRootName()): string {
  if (!ROOT_NAME.test(name)) throw new Error(`not a checkout root name: ${name}`);
  const base = join(dataRoot, CHECKOUTS_DIR);
  mkdirSync(base, { recursive: true, mode: 0o700 });
  const root = join(base, name);
  mkdirSync(root, { mode: 0o700 }); // not recursive: an existing folder throws instead of being shared
  return root;
}

/**
 * Runner start: removes the checkout roots (12-hex real folders directly under <dataRoot>/review-checkouts) that `keep`
 * does not name, i.e. no live review benchmark holds them (a benchmark killed outright left them). Anything else in the
 * folder, and a symlink, is left alone; removal goes through removeCheckoutRoot's guards. Returns how many it removed;
 * never throws.
 */
export function sweepCheckoutRoots(dataRoot: string, keep: () => ReadonlySet<string>): number {
  const base = join(dataRoot, CHECKOUTS_DIR);
  let names: string[] = [];
  try {
    names = readdirSync(base);
  } catch {
    return 0;
  }
  // listed FIRST, the leases read AFTER: a benchmark names a root in its lease before it creates the folder
  let kept: ReadonlySet<string>;
  try {
    kept = keep();
  } catch {
    return 0; // what is live cannot be known: keep everything
  }
  let removed = 0;
  for (const name of names) {
    if (!ROOT_NAME.test(name) || kept.has(name)) continue;
    const root = join(base, name);
    try {
      if (!lstatSync(root).isDirectory()) continue; // a symlink or a file: not a root this code made
    } catch {
      continue;
    }
    removeCheckoutRoot(dataRoot, root);
    if (!existsSync(root)) removed++;
  }
  return removed;
}

/**
 * Removes a root made by createCheckoutRoot (only a direct child of <dataRoot>/review-checkouts with a 12-hex name),
 * then the review-checkouts folder itself if it is empty. Anything else is left alone. Never throws.
 */
export function removeCheckoutRoot(dataRoot: string, root: string): void {
  const base = resolve(dataRoot, CHECKOUTS_DIR);
  const target = resolve(root);
  if (dirname(target) !== base || !ROOT_NAME.test(basename(target))) return;
  try {
    rmSync(target, { recursive: true, force: true });
  } catch {
    // best effort: a later look by hand finds it under review-checkouts/
  }
  try {
    rmdirSync(base);
  } catch {
    // another run's root is still there, or it is already gone
  }
}
