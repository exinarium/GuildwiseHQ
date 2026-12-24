import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { git } from '../../git/git.ts';
import type { TipRecord } from '../../git/pushable-tips.ts';
import { captureState, type RepairState, stateDiff } from './state.ts';
import type { RepairCard, RepairTarget, RepairTouches } from './types.ts';

export const REPAIR_ANCHOR_PREFIX = 'refs/guildwise/repair';

export interface BackupFile {
  n: number;
  path: string;
  existed: boolean;
  size: number;
  mode: number;
  mtimeMs: number;
  sha256: string | null;
  kind: 'file' | 'symlink' | null;
  linkTarget?: string;
}

export interface RepairManifest {
  schema: 1;
  id: string;
  action: string;
  params: Record<string, unknown>;
  card: RepairCard;
  orgId?: string;
  repoKey: string;
  clonePath: string;
  worktreePath: string;
  by: { shiftId: string; agentId?: string; requestId?: string };
  at: string;
  touches: RepairTouches;
  before: RepairState;
  after?: RepairState;
  tipBefore: TipRecord | null;
  files: BackupFile[];
  index: boolean;
  anchors: Record<string, string>;
  undoOf?: string;
  undoneBy?: string;
  /** What the action's own backup kept (`backupExtra`), and its structured report. */
  extra?: Record<string, unknown>;
  /** Set: this record cannot be undone, with the reason (`undoable`). */
  notUndoable?: string;
  /**
   * Set while a long action runs in the background; cleared when it ends (done or rolled back). Still set with no job of
   * this runner behind it: the runner stopped in the middle, and only an undo from this backup puts things back.
   */
  running?: true;
}

const sha256 = (b: Buffer | string): string => createHash('sha256').update(b).digest('hex');

export const newRepairId = (now: number): string => {
  const d = new Date(now);
  const ymd = `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}`;
  return `rp-${ymd}-${randomBytes(4).toString('hex')}`;
};

export const repairsRoot = (dataDir: string): string => join(dataDir, 'repairs');
export const backupDir = (dataDir: string, id: string): string => join(repairsRoot(dataDir), id);

function writeAtomic(path: string, text: string): void {
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, text, { mode: 0o600 });
  renameSync(tmp, path);
}

export function readManifest(dataDir: string, id: string): RepairManifest | null {
  try {
    const m = JSON.parse(
      readFileSync(join(backupDir(dataDir, id), 'manifest.json'), 'utf8'),
    ) as RepairManifest;
    return m && m.schema === 1 && m.id === id ? m : null;
  } catch {
    return null;
  }
}

export function saveManifest(dataDir: string, m: RepairManifest): void {
  writeAtomic(join(backupDir(dataDir, m.id), 'manifest.json'), `${JSON.stringify(m, null, 2)}\n`);
}

export class BackupError extends Error {}

/**
 * Writes the backup of exactly what the plan touches (the before-state, the bytes of each listed file, the index) and
 * the anchor refs that keep the old commits from gc; then reads it back. Throws `BackupError` on any failure: the
 * action then does not run.
 */
export async function createBackup(input: {
  dataDir: string;
  id: string;
  action: string;
  params: Record<string, unknown>;
  target: RepairTarget;
  by: RepairManifest['by'];
  orgId?: string;
  touches: RepairTouches;
  before: RepairState;
  tipBefore: TipRecord | null;
  at: string;
}): Promise<RepairManifest> {
  const dir = backupDir(input.dataDir, input.id);
  try {
    mkdirSync(join(dir, 'files'), { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    const files: BackupFile[] = input.touches.files.map((path, n) => {
      let st: ReturnType<typeof lstatSync> | undefined;
      try {
        st = lstatSync(path);
      } catch {
        st = undefined;
      }
      if (!st) return { n, path, existed: false, size: 0, mode: 0, mtimeMs: 0, sha256: null, kind: null };
      if (st.isSymbolicLink()) {
        const linkTarget = readlinkSync(path);
        return {
          n,
          path,
          existed: true,
          size: 0,
          mode: st.mode & 0o7777,
          mtimeMs: st.mtimeMs,
          sha256: sha256(linkTarget),
          kind: 'symlink' as const,
          linkTarget,
        };
      }
      if (!st.isFile()) throw new BackupError(`${path} is not a regular file`);
      const bytes = readFileSync(path);
      writeFileSync(join(dir, 'files', String(n)), bytes, { mode: 0o600 });
      return {
        n,
        path,
        existed: true,
        size: bytes.length,
        mode: st.mode & 0o7777,
        mtimeMs: st.mtimeMs,
        sha256: sha256(bytes),
        kind: 'file' as const,
      };
    });
    const realIndex = join(input.target.admin, 'index');
    const index = input.touches.index && existsSync(realIndex);
    if (index) copyFileSync(realIndex, join(dir, 'index'));
    const anchors: Record<string, string> = {};
    const shas = new Set<string>();
    for (const sha of Object.values(input.before.refs)) if (sha) shas.add(sha);
    if (input.before.head.sha) shas.add(input.before.head.sha);
    let k = 0;
    for (const sha of shas) {
      const ref = `${REPAIR_ANCHOR_PREFIX}/${input.id}/${k++}`;
      const r = await git(input.target.worktree, [
        'update-ref',
        '-m',
        `repair ${input.id} backup`,
        ref,
        sha,
        '',
      ]);
      if (r.exitCode !== 0) throw new BackupError(`anchor ${ref}: ${r.stderr.trim()}`);
      anchors[ref] = sha;
    }
    const m: RepairManifest = {
      schema: 1,
      id: input.id,
      action: input.action,
      params: input.params,
      card: input.target.card,
      ...(input.orgId ? { orgId: input.orgId } : {}),
      repoKey: input.target.repoKey,
      clonePath: input.target.clone,
      worktreePath: input.target.worktree,
      by: input.by,
      at: input.at,
      touches: input.touches,
      before: input.before,
      tipBefore: input.tipBefore,
      files,
      index,
      anchors,
    };
    saveManifest(input.dataDir, m);
    verifyBackup(input.dataDir, m);
    return m;
  } catch (e) {
    throw e instanceof BackupError ? e : new BackupError((e as Error).message);
  }
}

/** Reads the backup back: the manifest, and every saved file's size and sha-256. */
export function verifyBackup(dataDir: string, m: RepairManifest): void {
  const back = readManifest(dataDir, m.id);
  if (!back) throw new BackupError('the manifest cannot be read back');
  for (const f of m.files) {
    if (!f.existed || f.kind !== 'file') continue;
    const bytes = readFileSync(join(backupDir(dataDir, m.id), 'files', String(f.n)));
    if (bytes.length !== f.size || sha256(bytes) !== f.sha256)
      throw new BackupError(`the saved copy of ${f.path} does not match`);
  }
  if (m.index && !existsSync(join(backupDir(dataDir, m.id), 'index')))
    throw new BackupError('the saved index is missing');
}

/**
 * Puts back what the manifest's before-state recorded: refs (compare-and-swap from what they are now), HEAD, the
 * worktree content (when the action reset it), the index and the single files. Returns the differences that remain
 * (empty: restored exactly).
 */
export async function restoreBackup(
  dataDir: string,
  m: RepairManifest,
  target: RepairTarget,
  scratch: string,
): Promise<string[]> {
  const wt = target.worktree;
  const errors: string[] = [];
  const step = async (args: string[]) => {
    const r = await git(wt, args);
    if (r.exitCode !== 0)
      errors.push(`git ${args[0]}: ${(r.stderr || r.stdout).trim().split('\n')[0] ?? ''}`);
  };
  for (const [ref, before] of Object.entries(m.before.refs)) {
    const now = (await git(wt, ['rev-parse', '--verify', '-q', ref])).stdout.trim();
    if ((now || null) === before) continue;
    if (before) await step(['update-ref', '-m', `repair ${m.id} restore`, ref, before, now || '']);
    else await step(['update-ref', '-m', `repair ${m.id} restore`, '-d', ref, now]);
  }
  if (m.touches.head) {
    if (m.before.head.symbolic) await step(['symbolic-ref', 'HEAD', m.before.head.symbolic]);
    else if (m.before.head.sha) await step(['update-ref', '--no-deref', 'HEAD', m.before.head.sha]);
  }
  if (m.touches.worktreeFiles && m.before.head.sha) await step(['reset', '--hard', '-q', m.before.head.sha]);
  if (m.index) copyFileSync(join(backupDir(dataDir, m.id), 'index'), join(target.admin, 'index'));
  for (const f of m.files) {
    try {
      let present = false;
      try {
        lstatSync(f.path);
        present = true;
      } catch {}
      if (!f.existed) {
        if (present) unlinkSync(f.path);
        continue;
      }
      if (present) unlinkSync(f.path);
      mkdirSync(dirname(f.path), { recursive: true });
      if (f.kind === 'symlink' && f.linkTarget !== undefined) {
        symlinkSync(f.linkTarget, f.path);
        continue;
      }
      writeFileSync(f.path, readFileSync(join(backupDir(dataDir, m.id), 'files', String(f.n))), {
        flag: 'wx',
        mode: f.mode,
      });
      chmodSync(f.path, f.mode);
      const t = f.mtimeMs / 1000;
      utimesSync(f.path, t, t);
    } catch (e) {
      errors.push(`${f.path}: ${(e as Error).message}`);
    }
  }
  const now = await captureState(target, m.touches, scratch);
  return [...errors, ...stateDiff(m.before, now)];
}

export const RETAIN_MS = 30 * 24 * 60 * 60 * 1000;
export const RETAIN_BYTES = 2 * 1024 * 1024 * 1024;

function dirBytes(dir: string): number {
  let total = 0;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    try {
      total += e.isDirectory() ? dirBytes(p) : lstatSync(p).size;
    } catch {}
  }
  return total;
}

/**
 * Retention: backups older than 30 days go, then the oldest until the rest fits in 2 GB. A pruned backup also drops its
 * anchor refs in its clone (nothing else removes `refs/guildwise/repair/*`); an undo of a pruned id is refused (expired).
 * Never throws. Returns the ids removed.
 */
export async function pruneBackups(
  dataDir: string,
  now: number,
  limits: { maxAgeMs?: number; maxBytes?: number } = {},
): Promise<string[]> {
  const maxAge = limits.maxAgeMs ?? RETAIN_MS;
  const maxBytes = limits.maxBytes ?? RETAIN_BYTES;
  const root = repairsRoot(dataDir);
  let ids: string[];
  try {
    ids = readdirSync(root).filter((n) => /^rp-\d{8}-[0-9a-f]{8}$/.test(n));
  } catch {
    return [];
  }
  const all = ids
    .map((id) => {
      const m = readManifest(dataDir, id);
      const at = m ? Date.parse(m.at) : Number.NaN;
      let bytes = 0;
      try {
        bytes = dirBytes(backupDir(dataDir, id));
      } catch {}
      return { id, m, at: Number.isFinite(at) ? at : 0, bytes };
    })
    .sort((a, b) => a.at - b.at);
  let total = all.reduce((t, b) => t + b.bytes, 0);
  const removed: string[] = [];
  for (const b of all) {
    if (now - b.at <= maxAge && total <= maxBytes) continue;
    try {
      if (b.m) {
        for (const ref of Object.keys(b.m.anchors ?? {}))
          await git(b.m.clonePath, ['update-ref', '-d', ref]).catch(() => undefined);
      }
      rmSync(backupDir(dataDir, b.id), { recursive: true, force: true });
      total -= b.bytes;
      removed.push(b.id);
    } catch {}
  }
  return removed;
}
