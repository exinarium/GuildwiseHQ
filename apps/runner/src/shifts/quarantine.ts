import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

/**
 * GWP-358: a clone or worktree whose restore after a read-only shift could not be proven. It is never left as it is: the
 * next shift that would use it is rejected until a retry of the restore verifies, or a person removes the record. The
 * record lives in the runner's private data dir (`quarantine.json`, atomic write).
 */
export interface QuarantineRecord {
  scope: 'clone' | 'worktree';
  path: string;
  shiftId: string;
  cardRef: string;
  reason: string;
  at: string;
}

/** A path with its symlinks resolved; a path that is gone (or unreadable) as written, made absolute. Never throws. */
const realOr = (p: string): string => {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
};

/**
 * Whether a clone quarantine record's path (the shared git dir, or the clone itself) is the clone at `clonePath`. The
 * record holds a resolved path and the clone is found through the repository roots as written, so both sides are
 * compared as written and then with their symlinks resolved.
 */
export function sameClonePath(commonDir: string, clonePath: string): boolean {
  if (commonDir === clonePath || commonDir === join(clonePath, '.git')) return true;
  const c = realOr(commonDir);
  return c === realOr(clonePath) || c === realOr(join(clonePath, '.git'));
}

export class Quarantine {
  private constructor(private readonly file: string) {}

  static forRoot(root: string): Quarantine {
    return new Quarantine(join(root, 'quarantine.json'));
  }

  list(): QuarantineRecord[] {
    try {
      const raw = JSON.parse(readFileSync(this.file, 'utf8')) as unknown;
      return Array.isArray(raw) ? (raw as QuarantineRecord[]) : [];
    } catch {
      return [];
    }
  }

  private save(list: QuarantineRecord[]): void {
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(list, null, 2), { mode: 0o600 });
    renameSync(tmp, this.file);
  }

  add(rec: Omit<QuarantineRecord, 'at'>, now = new Date()): void {
    const list = this.list().filter((r) => !(r.scope === rec.scope && r.path === rec.path));
    list.push({ ...rec, at: now.toISOString() });
    this.save(list);
  }

  lift(scope: QuarantineRecord['scope'], path: string): void {
    if (!existsSync(this.file)) return;
    this.save(this.list().filter((r) => !(r.scope === scope && r.path === path)));
  }

  /** The record that covers any of these paths (a clone or worktree), if any. */
  find(paths: { clone?: string; worktree?: string }): QuarantineRecord | undefined {
    return this.list().find(
      (r) =>
        (r.scope === 'clone' && r.path === paths.clone) ||
        (r.scope === 'worktree' && r.path === paths.worktree),
    );
  }
}
