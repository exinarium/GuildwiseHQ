/**
 * The file line of a project made from a web game (APP-4 section 5): its versions, and the pure comparison of a later
 * upload against the files the line holds. Browser-safe.
 */
import { z } from 'zod';
import { sha256Hex } from '../graph/sha256.ts';
import type { GameUploadSummary } from './index.ts';

/** `add` = extra pictures and sounds; `replace` = a newer version of the whole game. */
export const GAME_FILE_VERSION_KINDS = ['first', 'replace', 'add'] as const;
export type GameFileVersionKind = (typeof GAME_FILE_VERSION_KINDS)[number];
export const GAME_FILE_ADD_KINDS = ['replace', 'add'] as const;
export type GameFileAddKind = (typeof GAME_FILE_ADD_KINDS)[number];
export const GAME_FILE_VERSION_STATES = ['adding', 'added', 'not_added'] as const;
export type GameFileVersionState = (typeof GAME_FILE_VERSION_STATES)[number];
export const GAME_FILE_NOT_ADDED = ['files_changed', 'files_gone', 'stopped', 'failed'] as const;
export type GameFileNotAdded = (typeof GAME_FILE_NOT_ADDED)[number];

/** The directory every file of the line lives under in the project's files. */
export const GAME_LINE_DIR = 'game';

const SHA = z.string().regex(/^[0-9a-f]{64}$/);

/** One file of the line: its path under `game/`, and its digest and size from the reader. */
export const LineFileSchema = z.strictObject({
  path: z.string().min(1).max(300),
  sha256: SHA,
  size: z.number().int().min(0),
});
export type LineFile = z.infer<typeof LineFileSchema>;

export const GameFilesCompareRequestSchema = z.strictObject({
  uploadId: z.uuid(),
  kind: z.enum(GAME_FILE_ADD_KINDS),
});
export type GameFilesCompareRequest = z.infer<typeof GameFilesCompareRequestSchema>;

export const GameFilesConfirmRequestSchema = GameFilesCompareRequestSchema.extend({
  token: SHA,
  removed: z.array(z.string().max(300)).max(20_000),
});
export type GameFilesConfirmRequest = z.infer<typeof GameFilesConfirmRequestSchema>;

const Shown = z.strictObject({ path: z.string(), size: z.number().int() });
export const GameFilesCompareSchema = z.strictObject({
  kind: z.enum(GAME_FILE_ADD_KINDS),
  baseVersion: z.number().int().min(1),
  /** Paths as shown: relative to `game/`. */
  added: z.array(Shown),
  changed: z.array(Shown),
  /** Always empty for `add`. */
  removed: z.array(z.strictObject({ path: z.string() })),
  unchanged: z.number().int().min(0),
  nothing: z.boolean(),
  token: SHA,
});
export type GameFilesCompare = z.infer<typeof GameFilesCompareSchema>;

export const GameFileVersionDtoSchema = z.strictObject({
  n: z.number().int().min(1),
  kind: z.enum(GAME_FILE_VERSION_KINDS),
  at: z.iso.datetime(),
  by: z.strictObject({ id: z.uuid(), name: z.string() }).nullable(),
  fileCount: z.number().int().min(0),
  /** Null for the first upload. */
  counts: z
    .strictObject({ added: z.number().int(), changed: z.number().int(), removed: z.number().int() })
    .nullable(),
  state: z.enum(GAME_FILE_VERSION_STATES),
  reason: z.enum(GAME_FILE_NOT_ADDED).nullable(),
  card: z.strictObject({ id: z.uuid(), ref: z.string() }).nullable(),
});
export type GameFileVersionDto = z.infer<typeof GameFileVersionDtoSchema>;

export const GameFilesDtoSchema = z.strictObject({
  /** False: the project was not started from files, and its page shows no Game files part. */
  fromFiles: z.boolean(),
  /** Owner/Admin, and no version is being added. */
  canAdd: z.boolean(),
  /** Newest first. */
  versions: z.array(GameFileVersionDtoSchema),
});
export type GameFilesDto = z.infer<typeof GameFilesDtoSchema>;

export const GameFilesConfirmResultSchema = z.strictObject({
  version: GameFileVersionDtoSchema,
  card: z.strictObject({ id: z.uuid(), ref: z.string() }),
});
export type GameFilesConfirmResult = z.infer<typeof GameFilesConfirmResultSchema>;

/** What the runner is asked to put in the line (stored on the version as `changes`, sent in the shift start). */
export const GameFilesChangesSchema = z.strictObject({
  parts: z
    .array(
      z.strictObject({
        n: z.number().int().min(1),
        path: z.string(),
        size: z.number().int().min(0),
        sha256: SHA,
      }),
    )
    .max(2000),
  put: z
    .array(
      z.strictObject({
        part: z.number().int().min(1),
        /** The path in the upload (what the part reader yields). */
        from: z.string(),
        /** The path in the project, under `game/`. */
        path: z.string(),
        size: z.number().int().min(0),
        sha256: SHA,
        change: z.enum(['new', 'changed']),
      }),
    )
    .max(20_000),
  remove: z.array(z.string()).max(20_000),
});
export type GameFilesChanges = z.infer<typeof GameFilesChangesSchema>;

/** The key that decides "same path": the same one the upload summary uses for duplicates. */
export const lineKey = (path: string): string => path.normalize('NFC').toLowerCase();

const topOf = (rel: string): string | null => {
  const i = rel.indexOf('/');
  return i < 0 ? null : rel.slice(0, i);
};

/** The path relative to `game/` (as shown on screen). */
export const shownPath = (path: string): string =>
  path.startsWith(`${GAME_LINE_DIR}/`) ? path.slice(GAME_LINE_DIR.length + 1) : path;

/** The one top folder every file of the line shares under `game/`, or '' when there is none. */
export function linePrefixOf(manifest: readonly LineFile[]): string {
  let top: string | null = null;
  for (const f of manifest) {
    const t = topOf(shownPath(f.path));
    if (t === null) return '';
    if (top === null) top = t;
    else if (top !== t) return '';
  }
  return top ?? '';
}

export type IncomingLineFile = LineFile & { from: string };

/**
 * The line path of every accepted file of a new upload. `replace` drops the upload's own top folder; `add` drops it only
 * when it is the line's own top folder. The line's top folder is then put in front, under `game/`.
 */
export function linePathsFor(
  kind: GameFileAddKind,
  summary: Pick<GameUploadSummary, 'root' | 'files'>,
  linePrefix: string,
): IncomingLineFile[] {
  const root = summary.root;
  const strip = root !== null && root !== '' && (kind === 'replace' || root === linePrefix);
  return summary.files.map((f) => {
    const rel = strip && f.path.startsWith(`${root}/`) ? f.path.slice(root.length + 1) : f.path;
    const path = [GAME_LINE_DIR, linePrefix, rel].filter((s) => s !== '').join('/');
    return { path, from: f.path, sha256: f.sha256, size: f.size };
  });
}

export type GameFilePut<T extends LineFile = LineFile> = T & { change: 'new' | 'changed' };

/**
 * New, changed and removed files of an upload against the line. A changed file keeps the line's spelling of its path.
 * `add` never removes, and a file at a path the line already holds counts as changed.
 */
export function compareGameFiles<T extends LineFile>(
  kind: GameFileAddKind,
  manifest: readonly LineFile[],
  incoming: readonly T[],
): { put: GameFilePut<T>[]; remove: string[]; unchanged: number } {
  const have = new Map(manifest.map((f) => [lineKey(f.path), f]));
  const seen = new Set<string>();
  const put: GameFilePut<T>[] = [];
  let unchanged = 0;
  for (const f of incoming) {
    const k = lineKey(f.path);
    if (seen.has(k)) continue;
    seen.add(k);
    const old = have.get(k);
    if (!old) put.push({ ...f, change: 'new' });
    else if (old.sha256 !== f.sha256) put.push({ ...f, path: old.path, change: 'changed' });
    else unchanged += 1;
  }
  const remove =
    kind === 'replace' ? manifest.filter((f) => !seen.has(lineKey(f.path))).map((f) => f.path) : [];
  put.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  remove.sort();
  return { put, remove, unchanged };
}

/** The line after a version: the manifest without `remove`, with `put` in place. Sorted by path. */
export function nextManifest(
  manifest: readonly LineFile[],
  put: readonly LineFile[],
  remove: readonly string[],
): LineFile[] {
  const out = new Map(
    manifest.map((f) => [lineKey(f.path), { path: f.path, sha256: f.sha256, size: f.size }]),
  );
  for (const p of remove) out.delete(lineKey(p));
  for (const f of put) out.set(lineKey(f.path), { path: f.path, sha256: f.sha256, size: f.size });
  return [...out.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** A digest of one comparison: confirming needs the same one, so the person sends exactly what they looked at. */
export function compareToken(input: {
  uploadId: string;
  uploadUpdatedAt: string;
  baseVersion: number;
  kind: GameFileAddKind;
  put: readonly LineFile[];
  remove: readonly string[];
}): string {
  const put = input.put
    .map((f) => [f.path, f.sha256, f.size] as const)
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const remove = [...input.remove].sort();
  return sha256Hex(
    JSON.stringify([input.uploadId, input.uploadUpdatedAt, input.baseVersion, input.kind, put, remove]),
  );
}

/** The comparison as the person sees it (paths relative to `game/`). */
export function comparisonView(
  kind: GameFileAddKind,
  baseVersion: number,
  c: { put: readonly GameFilePut[]; remove: readonly string[]; unchanged: number },
  token: string,
): GameFilesCompare {
  return {
    kind,
    baseVersion,
    added: c.put.filter((f) => f.change === 'new').map((f) => ({ path: shownPath(f.path), size: f.size })),
    changed: c.put
      .filter((f) => f.change === 'changed')
      .map((f) => ({ path: shownPath(f.path), size: f.size })),
    removed: kind === 'replace' ? c.remove.map((p) => ({ path: shownPath(p) })) : [],
    unchanged: c.unchanged,
    nothing: c.put.length === 0 && c.remove.length === 0,
    token,
  };
}
