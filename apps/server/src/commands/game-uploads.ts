/**
 * Game uploads (docs/investigations/APP-4 section 3, APP-16): the files of a game made as a web page, read in memory by
 * the shared reader and kept with their scans until a project is made from them. Operational rows, no events. Only the
 * person who uploaded may see or use an upload: every query is scoped to the user and the organization, and anyone
 * else (an Owner or Admin of the same organization included) gets the same 404 as for an upload that does not exist.
 * Nothing here creates a project, card, repository, plan draft or build.
 */
import { createHash, randomUUID } from 'node:crypto';
import {
  canCreateProject,
  GAME_UPLOAD_LIMITS,
  type GamePartRefusal,
  type GamePartScan,
  GamePartScanSchema,
  type GameUploadDto,
  type GameUploadSummary,
  GameUploadSummarySchema,
  gameRefBudget,
  gameRefusalSentence,
  keepGameScanWithin,
  type OrgRole,
  safeGameName,
  summarizeGameScans,
} from '@aom/shared';
import { scanGamePart } from '@aom/shared/uploads/read';
import type { AuthSession } from '../auth/sessions.ts';
import type { Ctx } from '../context.ts';
import { exec, one, type Queryable, rows } from '../db/sql.ts';
import { withTx } from '../db/tx.ts';
import { conflict, forbidden, notFound, unprocessable } from '../errors.ts';

type User = AuthSession['user'];
export type GameUploadOrg = { id: string; role: OrgRole | null };

/** At most this many unused uploads are kept per person; a new one removes the oldest beyond it. */
export const MAX_UNUSED_GAME_UPLOADS = 5;
const DAY_MS = 86_400_000;

const refused = (reason: GamePartRefusal) =>
  unprocessable('game_upload_refused', gameRefusalSentence(reason), { reason });

const gone = () => notFound('upload not found');

async function dto(db: Queryable, row: Record<string, any>): Promise<GameUploadDto> {
  const parts = await rows<{ n: number; path: string; size: number }>(
    db,
    'SELECT n, path, size FROM game_upload_parts WHERE upload_id=$1 ORDER BY n',
    [row.id],
  );
  const updated = new Date(row.updated_at);
  return {
    id: row.id,
    createdAt: new Date(row.created_at).toISOString(),
    keptUntil: new Date(updated.getTime() + GAME_UPLOAD_LIMITS.keepDays * DAY_MS).toISOString(),
    parts: parts.map((p) => ({ n: p.n, path: p.path, size: p.size })),
    summary: GameUploadSummarySchema.parse(row.summary),
  };
}

const OWNED = 'SELECT * FROM game_uploads WHERE id=$1 AND user_id=$2 AND org_id=$3';

/** An upload an open plan draft is made from is kept, like one a project uses (APP-4 card 2). */
const NOT_DRAFTED = `NOT EXISTS (SELECT 1 FROM project_plan_drafts d WHERE d.state <> 'started'
  AND d.source->>'kind' = 'upload' AND d.source->>'uploadId' = game_uploads.id::text)`;

export const UPLOAD_USED_MESSAGE =
  'Your game is already being made into a project. Start a new one to add files.';

/**
 * The caller's upload with its summary, for starting a project from it. It counts as accepted when it is the caller's
 * and has at least one game; anything else is the same 404 a stranger gets.
 */
export async function loadOwnedUpload(
  db: Queryable,
  userId: string,
  orgId: string,
  uploadId: string,
  opts: { forUpdate?: boolean } = {},
): Promise<{ id: string; projectId: string | null; summary: GameUploadSummary }> {
  const row = await one(db, `${OWNED}${opts.forUpdate ? ' FOR UPDATE' : ''}`, [uploadId, userId, orgId]);
  const summary = row ? GameUploadSummarySchema.safeParse(row.summary) : null;
  if (!row || !summary?.success || summary.data.games.length === 0)
    throw notFound('Your game files are no longer here. Add your game again.', 'upload_not_found');
  return {
    id: row.id as string,
    projectId: (row.project_id as string | null) ?? null,
    summary: summary.data,
  };
}

function emptySummary(): GameUploadSummary {
  const s = summarizeGameScans([]);
  if (!s.ok) throw new Error('an empty upload cannot be refused');
  return s.summary;
}

/** A new, empty upload of the caller (the New project page is Owner/Admin only, like every way to start a project). */
export async function createGameUpload(ctx: Ctx, user: User, org: GameUploadOrg): Promise<GameUploadDto> {
  if (!canCreateProject({ orgRole: org.role }))
    throw forbidden('only the organization Owner and Admins can create projects');
  const now = ctx.clock.now();
  const id = randomUUID();
  return withTx(ctx.pool, async (tx) => {
    await exec(
      tx,
      `DELETE FROM game_uploads WHERE id IN (
         SELECT id FROM game_uploads WHERE user_id=$1 AND org_id=$2 AND project_id IS NULL AND ${NOT_DRAFTED}
         ORDER BY updated_at DESC OFFSET $3)`,
      [user.id, org.id, MAX_UNUSED_GAME_UPLOADS - 1],
    );
    const row = await one(
      tx,
      `INSERT INTO game_uploads (id, org_id, user_id, summary, bytes, created_at, updated_at)
       VALUES ($1,$2,$3,$4,0,$5,$5) RETURNING *`,
      [id, org.id, user.id, JSON.stringify(emptySummary()), now],
    );
    return dto(tx, row as Record<string, any>);
  });
}

/**
 * One file (a loose file of a page or folder, or a zip) into the caller's upload. The file is read in memory outside the
 * transaction; a refused file keeps nothing and answers 422 with its sentence.
 */
export async function addGameUploadFile(
  ctx: Ctx,
  user: User,
  org: GameUploadOrg,
  uploadId: string,
  rawPath: string,
  bytes: Buffer,
): Promise<GameUploadDto> {
  // Ownership first, so a stranger learns nothing (not even a refusal sentence) about an upload that is not theirs.
  if (!(await one(ctx.pool, OWNED, [uploadId, user.id, org.id]))) throw gone();
  const r = await scanGamePart({
    path: rawPath,
    bytes: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength),
  });
  if (!r.ok) throw refused(r.reason);
  return withTx(ctx.pool, async (tx) => {
    const up = await one(tx, `${OWNED} FOR UPDATE`, [uploadId, user.id, org.id]);
    if (!up) throw gone();
    // The files of a game that is being made into a project stay as they were checked.
    if (up.project_id) throw conflict('upload_used', UPLOAD_USED_MESSAGE);
    const stored = await rows<{ n: number; scan: unknown }>(
      tx,
      'SELECT n, scan FROM game_upload_parts WHERE upload_id=$1 ORDER BY n',
      [uploadId],
    );
    if (stored.length >= GAME_UPLOAD_LIMITS.maxFiles) throw refused('too_many_files');
    if (Number(up.bytes) + bytes.byteLength > GAME_UPLOAD_LIMITS.maxUploadBytes)
      throw refused('upload_too_large');
    const scans: GamePartScan[] = stored.map((s) => GamePartScanSchema.parse(s.scan));
    // The references kept for the whole upload stay within one budget, so what is stored, read back and checked on
    // every later file stays small whatever the files hold.
    const scan = keepGameScanWithin(r.scan, gameRefBudget(scans));
    const s = summarizeGameScans([...scans, scan]);
    if (!s.ok) throw refused(s.reason);
    const n = (stored.at(-1)?.n ?? 0) + 1;
    const now = ctx.clock.now();
    await exec(
      tx,
      `INSERT INTO game_upload_parts (upload_id, n, path, size, sha256, scan, data, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [
        uploadId,
        n,
        partPath(rawPath, scan),
        bytes.byteLength,
        createHashHex(bytes),
        storedJson(scan),
        scan.files.length > 0 ? bytes : null,
        now,
      ],
    );
    const row = await one(
      tx,
      'UPDATE game_uploads SET summary=$2, bytes=bytes+$3, updated_at=$4 WHERE id=$1 RETURNING *',
      [uploadId, storedJson(s.summary), bytes.byteLength, now],
    );
    return dto(tx, row as Record<string, any>);
  });
}

/** The stored name of a part: the checked path of its file, else the name as sent cut short (a string, never a path). */
function partPath(rawPath: string, scan: GamePartScan): string {
  if (scan.kind === 'file' && scan.files[0]) return scan.files[0].path;
  return [...safeGameName(rawPath)].slice(0, 240).join('');
}

/**
 * JSON for a jsonb column: names, titles and references come from the upload, and jsonb refuses NUL and unpaired
 * surrogates, so those become U+FFFD in every string (other characters are kept as they are).
 */
function storedJson(value: unknown): string {
  return JSON.stringify(value, (_key, v) =>
    typeof v === 'string'
      ? v
          .replaceAll(NUL, '�')
          .replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, '�')
      : v,
  );
}

const NUL = String.fromCharCode(0);

const createHashHex = (b: Buffer): string => createHash('sha256').update(b).digest('hex');

export async function getGameUpload(
  ctx: Ctx,
  user: User,
  org: GameUploadOrg,
  id: string,
): Promise<GameUploadDto> {
  const row = await one(ctx.pool, OWNED, [id, user.id, org.id]);
  if (!row) throw gone();
  return dto(ctx.pool, row);
}

export async function deleteGameUpload(ctx: Ctx, user: User, org: GameUploadOrg, id: string): Promise<void> {
  const n = await exec(ctx.pool, 'DELETE FROM game_uploads WHERE id=$1 AND user_id=$2 AND org_id=$3', [
    id,
    user.id,
    org.id,
  ]);
  if (n === 0) throw gone();
}

/** Removes uploads no project uses, 14 days after their last file (their parts go with them). Cheap and idempotent. */
export async function pruneGameUploads(ctx: Ctx): Promise<number> {
  const cutoff = new Date(ctx.clock.now().getTime() - GAME_UPLOAD_LIMITS.keepDays * DAY_MS);
  return exec(
    ctx.pool,
    `DELETE FROM game_uploads WHERE project_id IS NULL AND updated_at < $1 AND ${NOT_DRAFTED}`,
    [cutoff],
  );
}
