import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import {
  BENCH_CARD_PROJECT,
  type CardEvidence,
  cardBranchOf,
  cardRefOf,
  type ParsedCard,
  parseCard,
} from './card-brief.ts';
import type { BenchSet } from './manifest.ts';
import { type BenchmarkCase, setGit } from './set.ts';
import type { StagedCase } from './stage.ts';

/** One case staged as an open card: main = B, the card branch = H (no merge), and the builder's measured test run. */
export interface CardStagedCase {
  caseId: string;
  /** The bare host the per-sample checkouts are cloned from. */
  host: string;
  ref: string;
  branch: string;
  baseSha: string;
  headSha: string;
  evidence: CardEvidence;
}

/** The remote URL a per-sample checkout shows: a neutral host, nothing of the runner data dir. */
export const cardRemoteOf = (opaque: string): string => `https://git.example.com/shop/${opaque}.git`;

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

/**
 * Where a sample's card checkout lives: under this run's own checkout root (createCheckoutRoot). The name stays
 * neutral, as the reviewer sees it as its working folder.
 */
export const cardCheckoutPath = (checkoutRoot: string, ref: string): string =>
  join(checkoutRoot, `${BENCH_CARD_PROJECT.key}-${BENCH_CARD_PROJECT.id.slice(0, 8)}`, ref);

/** The command recorded as the builder's test evidence (the fixture's `npm test`). */
export const VISIBLE_TEST_COMMAND = 'node --test test/*.test.ts';

const run = (cwd: string, args: string[]): Promise<{ code: number; output: string }> =>
  new Promise((resolve) => {
    execFile(
      process.execPath,
      args,
      {
        cwd,
        env: { PATH: process.env.PATH, TZ: 'UTC', LANG: 'C', NODE_NO_WARNINGS: '1' },
        timeout: 60_000,
        maxBuffer: 16 * 1024 * 1024,
      },
      (err, stdout, stderr) =>
        resolve({
          code: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
          output: `${stdout}\n${stderr}`,
        }),
    );
  });

/** Runs the visible tests of a checkout (as the set's validator does) and returns the evidence line. */
export async function visibleTestEvidence(checkout: string): Promise<CardEvidence> {
  const testDir = join(checkout, 'test');
  const files = existsSync(testDir)
    ? readdirSync(testDir)
        .filter((f) => f.endsWith('.test.ts'))
        .sort()
        .map((f) => `test/${f}`)
    : [];
  if (files.length === 0) return { command: VISIBLE_TEST_COMMAND, status: 'failed', result: 'no test files' };
  const r = await run(checkout, ['--test', '--test-reporter=tap', '--test-timeout=10000', ...files]);
  const count = (name: string) => r.output.match(new RegExp(`^# ${name} (\\d+)`, 'm'))?.[1];
  const tests = count('tests');
  const pass = count('pass');
  const fail = count('fail');
  const result =
    tests !== undefined
      ? `tests ${tests}, pass ${pass ?? '?'}, fail ${fail ?? '?'}`
      : `exit ${r.code} (no test summary)`;
  return { command: VISIBLE_TEST_COMMAND, status: r.code === 0 ? 'passed' : 'failed', result };
}

async function stillValid(s: CardStagedCase): Promise<boolean> {
  try {
    if (!existsSync(s.host)) return false;
    return (
      (await setGit(s.host, ['rev-parse', 'refs/heads/main'])).trim() === s.baseSha &&
      (await setGit(s.host, ['rev-parse', `refs/heads/${s.branch}`])).trim() === s.headSha
    );
  } catch {
    return false;
  }
}

/** The card text of a case (title, description, criteria). */
export const cardOf = (set: BenchSet, entry: BenchmarkCase): ParsedCard =>
  parseCard(readFileSync(join(set.root, entry.card), 'utf8'));

/**
 * Builds (or reuses) the card form of a staged case: a bare `card-host.git` next to the PR host with main = B and the
 * card branch = H, and the visible tests run once at H. Cached in `card-staged.json` next to `staged.json`.
 */
export async function stageCardCase(
  set: BenchSet,
  entry: BenchmarkCase,
  staged: StagedCase,
  root: string,
): Promise<CardStagedCase> {
  const indexFile = join(root, 'card-staged.json');
  const index: Record<string, CardStagedCase> = existsSync(indexFile)
    ? (JSON.parse(readFileSync(indexFile, 'utf8')) as Record<string, CardStagedCase>)
    : {};
  const known = index[entry.id];
  if (
    known &&
    known.baseSha === staged.baseSha &&
    known.headSha === staged.headSha &&
    (await stillValid(known))
  )
    return known;

  const card = cardOf(set, entry);
  const ref = cardRefOf(staged.opaque);
  const branch = cardBranchOf(ref, card.title);
  const host = join(staged.dir, 'card-host.git');
  rmSync(host, { recursive: true, force: true });
  mkdirSync(host, { recursive: true });
  await setGit(host, ['init', '--bare', '-q']);
  const seed = join(staged.dir, 'seed');
  await setGit(seed, [
    'push',
    '-q',
    host,
    `${staged.baseSha}:refs/heads/main`,
    `${staged.headSha}:refs/heads/${branch}`,
  ]);
  await setGit(host, ['symbolic-ref', 'HEAD', 'refs/heads/main']);

  const probe = join(staged.dir, 'card-evidence');
  rmSync(probe, { recursive: true, force: true });
  let evidence: CardEvidence;
  try {
    await setGit(staged.dir, ['clone', '-q', '--branch', branch, host, probe]);
    evidence = await visibleTestEvidence(probe);
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
  const out: CardStagedCase = {
    caseId: entry.id,
    host,
    ref,
    branch,
    baseSha: staged.baseSha,
    headSha: staged.headSha,
    evidence,
  };
  index[entry.id] = out;
  writeFileSync(indexFile, `${JSON.stringify(index, null, 2)}\n`);
  return out;
}

/**
 * A fresh checkout of the card branch for one sample, at `dest` (`cardCheckoutPath`). origin/main = B, and
 * the remote URL is rewritten to a neutral host so no runner path shows in `git remote -v`.
 */
export async function checkoutCard(c: CardStagedCase, opaque: string, dest: string): Promise<string> {
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(dirname(dest), { recursive: true });
  await setGit(dirname(dest), ['clone', '-q', '--branch', c.branch, c.host, dest]);
  await setGit(dest, ['remote', 'set-url', 'origin', cardRemoteOf(opaque)]);
  return dest;
}
