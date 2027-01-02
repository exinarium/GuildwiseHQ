import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { writeFileAtomic } from '../policy/store.ts';
import { ledgerRepoKey } from './branch-ledger.ts';
import { type BranchMove, git } from './git.ts';
import { withTrustedHistory } from './trusted-history.ts';

/**
 * The runner's own moves of a card branch (a sign-off rewrite, a DevOps conflict-resolution fast-forward):
 * `<dataDir>/branch-moves.json`, mode 600, in `RUNNER_PRIVATE`. Every tagged move that goes through `casUpdateRef` /
 * `moveBranchAt` is appended here by the recorder the runner installs (`setBranchMoveRecorder`). The guard of a
 * read-only shift accepts a HEAD move only through an unbroken chain of these records for the shift's card and branch,
 * each link checked again against git. Records are dropped after 7 days. A failed write never fails the caller.
 */

export const BRANCH_MOVES_FILE = 'branch-moves.json';
const MAX_AGE_MS = 7 * 24 * 3_600_000;
const MAX_ENTRIES = 2_000;
const MAX_CHAIN = 16;
const SHA = /^[0-9a-f]{40,64}$/;

/** `repair` (GWP-597): a named DevOps repair moved the card branch; its backup anchors the old tip. */
export type RunnerMoveKind = 'sign-off' | 'conflict-merge' | 'repair';

export interface RunnerMove {
  /** The ledger key of the clone (normalized origin, else its real path). */
  repo: string;
  /** The short branch name. */
  branch: string;
  /** The card ref, upper case. */
  cardRef: string;
  from: string;
  to: string;
  kind: RunnerMoveKind;
  /** The reason the runner gave for the move. */
  why: string;
  at: string;
}

export class BranchMoves {
  constructor(readonly file: string) {}

  static forRoot(root: string): BranchMoves {
    return new BranchMoves(join(root, BRANCH_MOVES_FILE));
  }

  entries(now = Date.now()): RunnerMove[] {
    try {
      const v = JSON.parse(readFileSync(this.file, 'utf8')) as { entries?: unknown };
      if (!Array.isArray(v.entries)) return [];
      return (v.entries as RunnerMove[]).filter(
        (e) =>
          !!e &&
          typeof e.repo === 'string' &&
          typeof e.branch === 'string' &&
          typeof e.cardRef === 'string' &&
          SHA.test(e.from ?? '') &&
          SHA.test(e.to ?? '') &&
          (e.kind === 'sign-off' || e.kind === 'conflict-merge' || e.kind === 'repair') &&
          now - Date.parse(e.at) < MAX_AGE_MS,
      );
    } catch {
      return [];
    }
  }

  /** Appends a move (never replaces one: a chain needs every link). Never throws. */
  record(m: Omit<RunnerMove, 'at'>): void {
    try {
      const all = this.entries();
      all.push({ ...m, cardRef: m.cardRef.toUpperCase(), at: new Date().toISOString() });
      mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
      writeFileAtomic(this.file, `${JSON.stringify({ entries: all.slice(-MAX_ENTRIES) }, null, 1)}\n`, 0o600);
    } catch {
      // without the record a read-only shift is simply judged as before
    }
  }

  /** The moves recorded for this repository, branch and card, oldest first. */
  forBranch(repo: string, branch: string, cardRef: string): RunnerMove[] {
    const card = cardRef.toUpperCase();
    return this.entries().filter((e) => e.repo === repo && e.branch === branch && e.cardRef === card);
  }
}

/** The runner's store, set once at start (tests set their own). Unset: nothing is recorded or accepted. */
let current: BranchMoves | null = null;
export const setBranchMoves = (s: BranchMoves | null): void => {
  current = s;
};
export const branchMoves = (): BranchMoves | null => current;

/** The recorder installed with `setBranchMoveRecorder`: persists a tagged move. Never throws. */
export async function recordBranchMove(m: BranchMove): Promise<void> {
  const store = current;
  if (!store || !m.cardRef || !m.kind || !SHA.test(m.from) || !SHA.test(m.to)) return;
  try {
    store.record({
      repo: await ledgerRepoKey(m.repo),
      branch: m.branch,
      cardRef: m.cardRef,
      from: m.from,
      to: m.to,
      kind: m.kind,
      why: m.why,
    });
  } catch {
    // best effort
  }
}

/** What `runnerChain` needs to know about the shift. */
export interface RunnerChainInput {
  worktree: string;
  branchName: string;
  cardRef?: string;
  baseBranch?: string;
  startSha: string;
  /** origin's tip of the base read at the shift start (trusted only with `baseFromOrigin`). */
  baseSha?: string;
  baseFromOrigin?: boolean;
}

async function out(cwd: string, args: string[]): Promise<string | null> {
  try {
    const r = await git(cwd, args);
    return r.exitCode === 0 ? r.stdout.trim() : null;
  } catch {
    return null;
  }
}

/** Is the recorded move a valid link? Any git failure means no (fail closed). */
async function validLink(o: RunnerChainInput, m: RunnerMove): Promise<boolean> {
  if (m.kind === 'sign-off') {
    // a 1:1 rewrite: the same tree and the same number of commits since the base
    if (!o.baseBranch) return false;
    const [a, b] = [
      await out(o.worktree, ['rev-parse', `${m.from}^{tree}`]),
      await out(o.worktree, ['rev-parse', `${m.to}^{tree}`]),
    ];
    if (!a || !b || a !== b) return false;
    // GWP-108: counted in the runner's private repository from origin's base tip read at the start (else from where
    // the two histories meet); never from the clone's `origin/<base>` or its object store
    const trusted = o.baseFromOrigin && o.baseSha ? o.baseSha : null;
    return withTrustedHistory(o.worktree, async (h) => {
      const base = trusted ?? (await h.mergeBase(m.from, m.to));
      if (!base) return false;
      const ca = await h.only(m.from, [base]);
      const cb = await h.only(m.to, [base]);
      return ca.length === cb.length;
    }).catch(() => false);
  }
  if (m.kind === 'conflict-merge') {
    // a merge commit that builds on the old tip
    const parents = await out(o.worktree, ['rev-list', '--parents', '-n', '1', m.to]);
    if (!parents || parents.split(/\s+/).length < 3) return false;
    return (
      (await git(o.worktree, ['merge-base', '--is-ancestor', m.from, m.to]).catch(() => null))?.exitCode === 0
    );
  }
  if (m.kind === 'repair') {
    // the commit it moved to exists, and the old tip is anchored by a repair backup (the runner made the move and its
    // backup proves where it came from)
    if (!(await out(o.worktree, ['rev-parse', '--verify', '-q', `${m.to}^{commit}`]))) return false;
    const anchored = await out(o.worktree, [
      'for-each-ref',
      '--points-at',
      m.from,
      '--format=%(refname)',
      'refs/guildwise/repair/',
    ]);
    return !!anchored;
  }
  return false;
}

/**
 * The chain of valid recorded runner moves from `startSha` to `head` for this card and branch, oldest first, or null
 * (no store, no card, no move, a gap, or an invalid link).
 */
export async function runnerChain(o: RunnerChainInput, head: string): Promise<RunnerMove[] | null> {
  const store = current;
  if (
    !store ||
    !o.cardRef ||
    !o.branchName ||
    head === o.startSha ||
    !SHA.test(head) ||
    !SHA.test(o.startSha)
  )
    return null;
  let candidates: RunnerMove[];
  try {
    candidates = store.forBranch(await ledgerRepoKey(o.worktree), o.branchName, o.cardRef);
  } catch {
    return null;
  }
  if (!candidates.length) return null;
  const valid = new Map<RunnerMove, boolean>();
  const isValid = async (m: RunnerMove): Promise<boolean> => {
    const known = valid.get(m);
    if (known !== undefined) return known;
    const ok = await validLink(o, m);
    valid.set(m, ok);
    return ok;
  };
  const visited = new Set<string>([o.startSha]);
  const walk = async (at: string, path: RunnerMove[]): Promise<RunnerMove[] | null> => {
    if (at === head) return path;
    if (path.length >= MAX_CHAIN) return null;
    const next = candidates.filter((m) => m.from === at && !visited.has(m.to)).reverse();
    for (const m of next) {
      if (visited.has(m.to) || !(await isValid(m))) continue;
      visited.add(m.to);
      const found = await walk(m.to, [...path, m]);
      if (found) return found;
    }
    return null;
  };
  return walk(o.startSha, []);
}

const LABEL: Record<RunnerMoveKind, string> = {
  'sign-off': 'sign-off',
  'conflict-merge': 'conflict merge',
  repair: 'repair',
};

/** `HEAD moved by the runner (sign-off): 39ad39b9 -> 26f78629, accepted` (distinct kinds joined in chain order). */
export function runnerMoveNote(from: string, to: string, links: readonly RunnerMove[]): string {
  const kinds: string[] = [];
  for (const l of links) {
    const label = LABEL[l.kind];
    if (!kinds.includes(label)) kinds.push(label);
  }
  return `HEAD moved by the runner (${kinds.join(' + ')}): ${from.slice(0, 8)} -> ${to.slice(0, 8)}, accepted`;
}
