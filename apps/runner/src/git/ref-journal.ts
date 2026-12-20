import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

/**
 * GWP-358: a journal of the ref changes the runner's own git makes. The post-shift guard of a read-only role compares the
 * refs of the shared repository with its start snapshot; what the runner itself changed in between (a sign-off, a branch
 * removal after a merge, a fetched tag, another card's worktree) is told apart through this journal, written by git's own
 * `reference-transaction` hook, which is on only for the git the runner starts (`runnerGitArgs`). Sessions, boxes and the
 * `aom` CLI keep `core.hooksPath=/dev/null` and no `GW_REF_JOURNAL_DIR`, so an agent cannot write here through git.
 *
 * Trust: the runner's private data dir, as for `branch-moves.json`. The hook is inert: it exits 0 whatever happens, so a
 * journal write can never abort a runner transaction.
 */

export const REF_JOURNAL_DIR_ENV = 'GW_REF_JOURNAL_DIR';

export const HOOK_SCRIPT = `#!/bin/sh
[ "$1" = committed ] || exit 0
[ -n "$GW_REF_JOURNAL_DIR" ] || exit 0
f="$GW_REF_JOURNAL_DIR/$(date +%s)-$$-$PPID"
{ cat; } 2>/dev/null >> "$f" || true
exit 0
`;

export interface JournalEntry {
  ref: string;
  old: string;
  new: string;
  /** mtime of the journal file (ms) */
  at: number;
}

const ZERO = /^0+$/;
const MAX_AGE_MS = 24 * 3600_000;

export class RefJournal {
  readonly hooksDir: string;
  readonly dir: string;

  private constructor(root: string) {
    this.hooksDir = join(root, 'git-hooks');
    this.dir = join(root, 'ref-journal');
  }

  /** Creates (or rewrites) the hook and the journal folder under the runner's data dir. */
  static forRoot(root: string): RefJournal {
    const j = new RefJournal(root);
    mkdirSync(j.hooksDir, { recursive: true, mode: 0o700 });
    mkdirSync(j.dir, { recursive: true, mode: 0o700 });
    const hook = join(j.hooksDir, 'reference-transaction');
    writeFileSync(hook, HOOK_SCRIPT, { mode: 0o755 });
    chmodSync(hook, 0o755);
    j.sweep();
    return j;
  }

  /** Entries written at or after `fromMs` (two seconds of slack for the one-second file names), in time order. */
  since(fromMs: number): JournalEntry[] {
    const out: JournalEntry[] = [];
    let names: string[];
    try {
      names = readdirSync(this.dir);
    } catch {
      return out;
    }
    const files: { name: string; at: number }[] = [];
    for (const name of names) {
      try {
        const at = statSync(join(this.dir, name)).mtimeMs;
        if (at >= fromMs - 2000) files.push({ name, at });
      } catch {
        /* gone */
      }
    }
    files.sort((a, b) => a.at - b.at || a.name.localeCompare(b.name));
    for (const f of files) {
      let text: string;
      try {
        text = readFileSync(join(this.dir, f.name), 'utf8');
      } catch {
        continue;
      }
      for (const line of text.split('\n')) {
        const m = /^([0-9a-f]{40,64}) ([0-9a-f]{40,64}) (\S.*)$/.exec(line);
        if (m?.[1] && m[2] && m[3]) out.push({ ref: m[3], old: m[1], new: m[2], at: f.at });
      }
    }
    return out;
  }

  /** Removes journal files older than a day. */
  sweep(now = Date.now()): void {
    if (!existsSync(this.dir)) return;
    for (const name of readdirSync(this.dir)) {
      try {
        if (now - statSync(join(this.dir, name)).mtimeMs > MAX_AGE_MS)
          rmSync(join(this.dir, name), { force: true });
      } catch {
        /* ignore */
      }
    }
  }
}

/** The value a journal entry leaves a ref at; undefined for a deletion. */
export const journalValue = (e: JournalEntry): string | undefined => (ZERO.test(e.new) ? undefined : e.new);

let current: RefJournal | null = null;
export const setRefJournal = (j: RefJournal | null): void => {
  current = j;
};
export const getRefJournal = (): RefJournal | null => current;
