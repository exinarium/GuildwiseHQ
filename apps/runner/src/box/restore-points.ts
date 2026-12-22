import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { checkSeal, readPolicyKey, seal } from '../policy/integrity.ts';
import { withFileLock } from './tool-box.ts';
import { DigestCache, linkRefusal, type Manifest, rootTreeHash } from './tree-hash.ts';

/**
 * Restore points of tool folders (the maintenance permission's "put back a tool folder it changed"). A point is recorded
 * only when an approved DevOps run outside the box starts while the permission is on for its organization, for the tool
 * folders that run can write; it keeps the folder's content (by digest) so the folder can be put back to exactly the
 * recorded hash. The index is sealed with the policy key (a bad seal means no points); a point whose folder did not change
 * by the end of the run is dropped. A restore never deletes the replaced content, never pins and never installs.
 */
export const RESTORE_POINTS_FILE = 'restore-points.json';
export const DEFAULT_RESTORE_MAX_BYTES = 2 * 1024 ** 3;
const KEEP_PER_FOLDER = 5;
const KEEP_MS = 30 * 24 * 3600_000;

export interface RestorePoint {
  id: string;
  orgId: string;
  shiftId: string;
  requestId: string;
  folder: string;
  hash: string;
  rootMode: string;
  manifestSha: string;
  entries: number;
  bytes: number;
  at: string;
  changed?: boolean;
  /** Not recorded: the folder was over the size limit (kept only to give the plain refusal). */
  overCap?: boolean;
}

export type RecordResult =
  | { kind: 'recorded'; point: RestorePoint }
  | { kind: 'not_recorded'; reason: string; overCap?: boolean };

export type RestoreResult =
  | { ok: true; point: RestorePoint; before: string; after: string; replaced: string }
  | { ok: false; reason: string; point?: RestorePoint; before?: string; after?: string };

export interface RestorePointsOptions {
  policyDir: string;
  dataDir: string;
  maxBytes?: number;
  cache?: DigestCache;
  now?: () => number;
}

const sha = (b: Buffer | string): string => createHash('sha256').update(b).digest('hex');

export class RestorePoints {
  private readonly file: string;
  private readonly base: string;
  private readonly cache: DigestCache;
  private readonly now: () => number;
  readonly maxBytes: number;

  constructor(private readonly o: RestorePointsOptions) {
    this.file = join(o.policyDir, RESTORE_POINTS_FILE);
    this.base = join(o.dataDir, 'maintenance', 'restore');
    this.cache = o.cache ?? new DigestCache();
    this.now = o.now ?? Date.now;
    this.maxBytes = o.maxBytes ?? DEFAULT_RESTORE_MAX_BYTES;
  }

  /** The points (a missing, unsealed or tampered index: none). */
  all(): RestorePoint[] {
    try {
      const { check, body } = checkSeal(this.o.policyDir, JSON.parse(readFileSync(this.file, 'utf8')));
      const pts = (body as { points?: unknown } | null)?.points;
      return check === 'ok' && Array.isArray(pts) ? (pts as RestorePoint[]) : [];
    } catch {
      return [];
    }
  }

  private update(fn: (pts: RestorePoint[]) => RestorePoint[]): void {
    const key = readPolicyKey(this.o.policyDir);
    if (!key) throw new Error('no policy key on this computer');
    mkdirSync(this.o.policyDir, { recursive: true });
    withFileLock(`${this.file}.lock`, () => {
      const next = fn(this.all());
      const tmp = `${this.file}.${process.pid}.tmp`;
      writeFileSync(tmp, `${JSON.stringify(seal(key, { v: 1, points: next }), null, 2)}\n`, { mode: 0o600 });
      renameSync(tmp, this.file);
    });
  }

  private manifestFile(id: string): string {
    return join(this.base, 'points', `${id}.json`);
  }

  private objectFile(digest: string): string {
    return join(this.base, 'objects', digest);
  }

  private hash(folder: string, exclude: readonly string[], manifest: boolean) {
    return rootTreeHash(folder, {
      cache: this.cache,
      budgetBytes: Number.POSITIVE_INFINITY,
      manifest,
      exclude,
      racyMs: 0,
    });
  }

  /** Records the folder's state before a DevOps run (copying the content not yet kept). */
  record(
    folder: string,
    who: { orgId: string; shiftId: string; requestId: string },
    exclude: readonly string[] = [],
  ): RecordResult {
    let real: string;
    try {
      real = realpathSync(folder);
    } catch {
      return { kind: 'not_recorded', reason: 'the folder does not exist' };
    }
    const h = this.hash(real, exclude, true);
    if (h.kind === 'absent') return { kind: 'not_recorded', reason: 'the folder does not exist' };
    if (h.kind !== 'ok') return { kind: 'not_recorded', reason: h.reason };
    if (!h.manifest) return { kind: 'not_recorded', reason: 'the folder could not be listed' };
    const manifest = h.manifest;
    let bytes = 0;
    for (const [rel, v] of Object.entries(manifest))
      if (v.startsWith('f ')) bytes += lstatSync(join(real, rel)).size;
    const base = {
      id: randomUUID(),
      orgId: who.orgId.toLowerCase(),
      shiftId: who.shiftId,
      requestId: who.requestId,
      folder: real,
      hash: h.hash,
      rootMode: (statSync(real).mode & 0o7777).toString(8),
      entries: Object.keys(manifest).length,
      bytes,
      at: new Date(this.now()).toISOString(),
    };
    if (bytes > this.maxBytes) {
      this.update((pts) => [
        ...pts.filter((p) => !(p.folder === real && p.overCap && p.orgId === base.orgId)),
        { ...base, manifestSha: '', overCap: true },
      ]);
      return { kind: 'not_recorded', reason: 'over the size limit', overCap: true };
    }
    mkdirSync(join(this.base, 'objects'), { recursive: true, mode: 0o700 });
    mkdirSync(join(this.base, 'points'), { recursive: true, mode: 0o700 });
    for (const [rel, v] of Object.entries(manifest)) {
      if (!v.startsWith('f ')) continue;
      const digest = v.slice(v.lastIndexOf(' ') + 1);
      const obj = this.objectFile(digest);
      if (existsSync(obj)) continue;
      const tmp = `${obj}.${process.pid}.tmp`;
      copyFileSync(join(real, rel), tmp, constants.COPYFILE_FICLONE);
      if (sha(readFileSync(tmp)) !== digest) {
        rmSync(tmp, { force: true });
        return { kind: 'not_recorded', reason: 'the folder changed while it was copied' };
      }
      chmodSync(tmp, 0o400);
      renameSync(tmp, obj);
    }
    const text = JSON.stringify(manifest);
    writeFileSync(this.manifestFile(base.id), text, { mode: 0o600 });
    const point: RestorePoint = { ...base, manifestSha: sha(text) };
    this.update((pts) => this.pruned([...pts, point]));
    return { kind: 'recorded', point };
  }

  /** At the end of the run: a point whose folder is unchanged is dropped; a changed one is marked. */
  markEnd(shiftId: string, excludeOf: (folder: string) => readonly string[] = () => []): RestorePoint[] {
    const changed: RestorePoint[] = [];
    const mine = this.all().filter((p) => p.shiftId === shiftId && !p.overCap && p.changed === undefined);
    if (mine.length === 0) return changed;
    const verdict = new Map<string, boolean>();
    for (const p of mine) {
      const h = this.hash(p.folder, excludeOf(p.folder), false);
      const isChanged = !(h.kind === 'ok' && h.hash === p.hash);
      verdict.set(p.id, isChanged);
      if (isChanged) changed.push({ ...p, changed: true });
    }
    this.update((pts) =>
      this.pruned(
        pts
          .filter((p) => verdict.get(p.id) !== false)
          .map((p) => (verdict.get(p.id) === true ? { ...p, changed: true } : p)),
      ),
    );
    for (const [id, c] of verdict) if (!c) rmSync(this.manifestFile(id), { force: true });
    return changed;
  }

  private pruned(pts: RestorePoint[]): RestorePoint[] {
    const cutoff = this.now() - KEEP_MS;
    const byFolder = new Map<string, RestorePoint[]>();
    for (const p of pts) {
      if (Date.parse(p.at) < cutoff) continue;
      const list = byFolder.get(p.folder) ?? [];
      list.push(p);
      byFolder.set(p.folder, list);
    }
    return [...byFolder.values()].flatMap((l) => l.slice(-KEEP_PER_FOLDER));
  }

  /** This organization's restorable points (changed by a DevOps run). */
  list(orgId: string): RestorePoint[] {
    const org = orgId.toLowerCase();
    return this.all().filter((p) => p.orgId === org && p.changed === true && !p.overCap);
  }

  /** The point a restore would use, or why there is none. */
  find(folder: string, orgId: string, pointId?: string): RestorePoint | { refusal: 'none' | 'over_cap' } {
    let real: string;
    try {
      real = realpathSync(folder);
    } catch {
      real = folder;
    }
    const org = orgId.toLowerCase();
    const all = this.all().filter((p) => p.orgId === org && p.folder === real);
    const ok = all.filter((p) => p.changed === true && !p.overCap && (!pointId || p.id === pointId));
    if (ok.length > 0) return ok[ok.length - 1] as RestorePoint;
    if (!pointId && all.some((p) => p.overCap)) return { refusal: 'over_cap' };
    return { refusal: 'none' };
  }

  /**
   * Puts the folder back to the point: builds the recorded tree beside it, swaps it in, checks the hash (rolls back on a
   * mismatch) and moves the replaced content aside (kept, never deleted). `keep` names folders directly in the root that
   * stay as they are (the live `devops/` of the Guildwise tool folder).
   */
  restore(point: RestorePoint, keep: readonly string[] = []): RestoreResult {
    const folder = point.folder;
    const exclude = keep.map((k) => join(folder, basename(k)));
    // the folder's hash as it is now (its changed state), with the same exclude as the recorded and the after hash
    const now = this.hash(folder, exclude, false);
    const before = now.kind === 'ok' ? now.hash : '';
    let manifest: Manifest;
    try {
      const text = readFileSync(this.manifestFile(point.id), 'utf8');
      if (sha(text) !== point.manifestSha)
        return { ok: false, point, before, reason: 'the recorded state was changed outside the runner' };
      manifest = JSON.parse(text) as Manifest;
    } catch {
      return { ok: false, point, before, reason: 'the recorded state is missing' };
    }
    for (const v of Object.values(manifest)) {
      if (!v.startsWith('f ')) continue;
      const digest = v.slice(v.lastIndexOf(' ') + 1);
      try {
        if (sha(readFileSync(this.objectFile(digest))) !== digest)
          return { ok: false, point, before, reason: 'a stored copy does not match its recorded content' };
      } catch {
        return { ok: false, point, before, reason: 'a stored copy is missing' };
      }
    }
    const id = randomUUID().slice(0, 8);
    const parent = dirname(folder);
    const name = basename(folder);
    const staging = join(parent, `.${name}.restore-${id}`);
    const aside = join(parent, `.${name}.replaced-${id}`);
    const keepNames = keep.map((k) => basename(k));
    try {
      mkdirSync(staging, { mode: 0o700 });
      const entries = Object.entries(manifest).sort(
        ([a], [b]) => a.split('/').length - b.split('/').length || a.localeCompare(b),
      );
      for (const [rel, v] of entries) {
        if (keepNames.includes(rel.split('/')[0] as string)) continue;
        const p = join(staging, rel);
        if (v.startsWith('d ')) mkdirSync(p, { mode: 0o700 });
        else if (v.startsWith('l ')) symlinkSync(v.slice(2), p);
        else {
          const [, , digest] = v.split(' ');
          copyFileSync(this.objectFile(digest as string), p, constants.COPYFILE_FICLONE);
        }
      }
      for (const [rel, v] of entries) {
        if (keepNames.includes(rel.split('/')[0] as string)) continue;
        const p = join(staging, rel);
        if (v.startsWith('l ')) {
          const why = linkRefusal(p, realpathSync(dirname(p)), realpathSync(staging));
          if (why) throw new Error(why);
        }
      }
      // modes last, deepest first (a read-only folder could not be filled otherwise)
      for (const [rel, v] of [...entries].reverse()) {
        if (keepNames.includes(rel.split('/')[0] as string) || v.startsWith('l ')) continue;
        chmodSync(join(staging, rel), Number.parseInt(v.split(' ')[1] as string, 8));
      }
    } catch (err) {
      rmSync(staging, { recursive: true, force: true });
      return {
        ok: false,
        point,
        before,
        reason: `the recorded tree could not be built: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    renameSync(folder, aside);
    renameSync(staging, folder);
    for (const k of keepNames) if (existsSync(join(aside, k))) renameSync(join(aside, k), join(folder, k));
    chmodSync(folder, Number.parseInt(point.rootMode, 8));
    const after = this.hash(folder, exclude, false);
    const afterHash = after.kind === 'ok' ? after.hash : '';
    if (afterHash !== point.hash) {
      for (const k of keepNames) if (existsSync(join(folder, k))) renameSync(join(folder, k), join(aside, k));
      renameSync(folder, staging);
      renameSync(aside, folder);
      rmSync(staging, { recursive: true, force: true });
      return {
        ok: false,
        point,
        before,
        after: afterHash,
        reason: 'the folder did not match its recorded state after the restore',
      };
    }
    // the replaced content is kept (in the data dir when on the same filesystem, else beside the folder)
    let replaced = aside;
    try {
      const target = join(this.base, 'replaced', id);
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
      if (statSync(dirname(target)).dev === statSync(aside).dev) {
        renameSync(aside, target);
        replaced = target;
      }
    } catch {
      replaced = aside;
    }
    return { ok: true, point, before, after: afterHash, replaced };
  }
}
