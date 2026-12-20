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
const SWEEP_EVERY_MS = 3600_000;

/** A config key in one spelling: section and variable lower case, the subsection as it is (as `git config --list`). */
export function normalizeConfigKey(key: string): string {
  const first = key.indexOf('.');
  const last = key.lastIndexOf('.');
  if (first < 0 || last === first) return key.toLowerCase();
  return `${key.slice(0, first).toLowerCase()}${key.slice(first, last)}${key.slice(last).toLowerCase()}`;
}

const CONFIG_READS = new Set([
  '--get',
  '--get-all',
  '--get-regexp',
  '--get-urlmatch',
  '-l',
  '--list',
  'get',
  'list',
]);

/** The config keys a git command line writes: `config [opts] <key> ...` and `remote set-url <name>`; [] otherwise. */
export function configKeysWritten(args: readonly string[]): string[] {
  if (args[0] === 'remote' && args[1] === 'set-url') {
    const name = args.slice(2).find((a) => !a.startsWith('-'));
    return name ? [normalizeConfigKey(`remote.${name}.url`)] : [];
  }
  if (args[0] !== 'config') return [];
  const rest = args.slice(1);
  if (rest.some((a) => CONFIG_READS.has(a))) return [];
  let i = 0;
  // the subcommand form (`git config set|unset <key>`)
  if (rest[0] === 'set' || rest[0] === 'unset') i = 1;
  for (; i < rest.length; i++) {
    const a = rest[i] ?? '';
    if (
      a === '-f' ||
      a === '--file' ||
      a === '--blob' ||
      a === '--type' ||
      a === '--comment' ||
      a === '--value'
    ) {
      i++;
      continue;
    }
    if (a.startsWith('-')) continue;
    return [normalizeConfigKey(a)];
  }
  return [];
}

export class RefJournal {
  readonly hooksDir: string;
  readonly dir: string;
  private sweptAt = 0;
  private configWrites: { key: string; at: number }[] = [];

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
  since(fromMs: number, now = Date.now()): JournalEntry[] {
    const out: JournalEntry[] = [];
    if (now - this.sweptAt > SWEEP_EVERY_MS) this.sweep(now);
    let names: string[];
    try {
      names = readdirSync(this.dir);
    } catch {
      return out;
    }
    const files: { name: string; at: number }[] = [];
    for (const name of names) {
      // the file name starts with the second the hook ran: older files are skipped without a stat
      const secs = Number(/^(\d+)-/.exec(name)?.[1]);
      if (Number.isFinite(secs) && (secs + 1) * 1000 < fromMs - 2000) continue;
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

  /**
   * Notes the config keys a runner git command writes (`git config <key> ...`, `git remote set-url`); the guard of a
   * read-only shift does not count them as the shift's. In memory: a restart starts the list again.
   */
  noteConfigWrite(args: readonly string[], now = Date.now()): void {
    const keys = configKeysWritten(args);
    if (keys.length === 0) return;
    for (const key of keys) this.configWrites.push({ key, at: now });
    const cut = now - MAX_AGE_MS;
    if (this.configWrites.length > 1000 || (this.configWrites[0]?.at ?? now) < cut)
      this.configWrites = this.configWrites.filter((w) => w.at >= cut).slice(-1000);
  }

  /** The config keys (normalized: section and variable lower case) the runner wrote at or after `fromMs`. */
  configKeysSince(fromMs: number): Set<string> {
    return new Set(this.configWrites.filter((w) => w.at >= fromMs - 2000).map((w) => w.key));
  }

  /** Removes journal files older than a day. */
  sweep(now = Date.now()): void {
    this.sweptAt = now;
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
