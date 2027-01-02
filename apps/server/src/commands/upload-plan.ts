/**
 * Starting a project from a web-game upload (docs/investigations/APP-17, APP-4 card 2). Ada plans only from the facts
 * code counted in the summary (`uploadPlanFacts`), never from the files; at Start the stored parts are checked against
 * their digests again and the accepted files with their digests are frozen into the bootstrap spec, so the runner can
 * check every file right before it is saved.
 */
import { createHash } from 'node:crypto';
import {
  BootstrapSpecSchema,
  type BootstrapUpload,
  filesForGame,
  GamePartScanSchema,
  type GameUploadSummary,
  gameFileSources,
  type PlanRunSource,
  type PlanSource,
  type ProjectPlan,
  uploadPlanFacts,
} from '@aom/shared';
import { exec, one, type Queryable, rows } from '../db/sql.ts';
import { badRequest, conflict, gone, notFound, unprocessable } from '../errors.ts';
import { loadOwnedUpload } from './game-uploads.ts';

type UploadSource = Extract<PlanSource, { kind: 'upload' }>;

export const UPLOAD_CHANGED_MESSAGE =
  'Your game files changed since they were checked. Nothing was created. Check your game again.';
export const AGE_BAND_NEEDED_MESSAGE = 'Pick the age the game is made for.';

const changed = () => conflict('upload_changed', UPLOAD_CHANGED_MESSAGE);

/** The source fits the upload's games: one game is one app; several need the choice; a game is planned once. */
function fitSource(summary: GameUploadSummary, s: UploadSource): void {
  const n = summary.games.length;
  if (s.shape === 'one_app') {
    if (s.game !== null) throw badRequest('invalid_source', 'one app has no game number');
    return;
  }
  if (n < 2) throw badRequest('invalid_source', 'there is only one game');
  if (s.game === null || s.game >= n) throw badRequest('invalid_source', 'choose one of the games');
}

/** Checked when a draft is made from an upload: it is the caller's, it has games and the choice fits them. */
export async function checkUploadSource(
  db: Queryable,
  userId: string,
  orgId: string,
  s: UploadSource,
): Promise<void> {
  const up = await loadOwnedUpload(db, userId, orgId, s.uploadId);
  fitSource(up.summary, s);
  const done = await one(
    db,
    `SELECT 1 FROM game_upload_projects WHERE upload_id=$1
       AND (game_index IS NULL OR $2::int IS NULL OR game_index=$2::int)`,
    [s.uploadId, s.game],
  );
  if (done) throw conflict('upload_game_started', 'A project was already started from this game.');
}

/** What goes to the computer for Ada: the code-made facts only. No file name beyond titles and start pages. */
export async function uploadRunSource(
  db: Queryable,
  userId: string,
  orgId: string,
  s: UploadSource,
): Promise<{ source: PlanRunSource; uploadRef: { uploadId: string; game: number | null } }> {
  const up = await loadOwnedUpload(db, userId, orgId, s.uploadId);
  fitSource(up.summary, s);
  return {
    source: {
      kind: 'upload',
      shape: s.shape,
      gameCount: Math.min(up.summary.games.length, 20),
      ...(s.text ? { text: s.text } : {}),
      facts: uploadPlanFacts(up.summary, s.game),
    },
    uploadRef: { uploadId: s.uploadId, game: s.game },
  };
}

/** A plan from an upload stays on that upload and game: the person cannot point it at other files. */
export function assertPlanOnSource(plan: ProjectPlan, source: unknown): void {
  const s = source as Partial<UploadSource> | null;
  const fromUpload = s?.kind === 'upload';
  if (!fromUpload && !plan.upload) return;
  if (!fromUpload || !plan.upload || plan.upload.uploadId !== s.uploadId || plan.upload.game !== s.game)
    throw badRequest('invalid_plan', 'the plan is not for this game');
}

const sha256 = (b: Buffer): string => createHash('sha256').update(b).digest('hex');

/**
 * At Start, inside the transaction: the upload is locked, still fits the source, and every stored part that holds a
 * file of the project still has the bytes it had when checked. Records which project the game became. Any change:
 * 409 `upload_changed` and nothing is created.
 */
export async function takeUploadAtStart(
  db: Queryable,
  userId: string,
  orgId: string,
  plan: ProjectPlan,
  source: UploadSource,
  ids: { projectId: string; jobId: string; now: Date },
): Promise<BootstrapUpload> {
  const pu = plan.upload;
  if (!pu) throw badRequest('invalid_plan', 'the plan is not for this game');
  if (pu.ageBand === null) throw unprocessable('age_band_needed', AGE_BAND_NEEDED_MESSAGE);
  const up = await loadOwnedUpload(db, userId, orgId, source.uploadId, { forUpdate: true });
  try {
    fitSource(up.summary, source);
  } catch {
    throw changed();
  }
  const done = await one(
    db,
    `SELECT 1 FROM game_upload_projects WHERE upload_id=$1
       AND (game_index IS NULL OR $2::int IS NULL OR game_index=$2::int)`,
    [source.uploadId, source.game],
  );
  if (done) throw conflict('upload_game_started', 'A project was already started from this game.');

  const files = filesForGame(up.summary, source.game);
  if (files.length === 0) throw changed();
  const stored = await rows<{ n: number; path: string; size: number; sha256: string; scan: unknown }>(
    db,
    'SELECT n, path, size, sha256, scan FROM game_upload_parts WHERE upload_id=$1 ORDER BY n',
    [source.uploadId],
  );
  const scans = stored.map((p) => {
    const scan = GamePartScanSchema.safeParse(p.scan);
    if (!scan.success) throw changed();
    return { n: p.n, scan: scan.data };
  });
  const from = gameFileSources(scans, files);
  if (from.some((n) => n === null)) throw changed();
  const used = new Set(from as number[]);
  const parts = stored.filter((p) => used.has(p.n));
  // The early wall: every part still holds the bytes it was checked with, read one part at a time.
  for (const p of parts) {
    const d = await one<{ data: Buffer | null }>(
      db,
      'SELECT data FROM game_upload_parts WHERE upload_id=$1 AND n=$2',
      [source.uploadId, p.n],
    );
    if (!d?.data || d.data.byteLength !== p.size || sha256(d.data) !== p.sha256) throw changed();
  }
  await exec(
    db,
    `INSERT INTO game_upload_projects (upload_id, game_index, project_id, job_id, created_at)
     VALUES ($1,$2,$3,$4,$5)`,
    [source.uploadId, source.game, ids.projectId, ids.jobId, ids.now],
  );
  await exec(db, 'UPDATE game_uploads SET project_id=COALESCE(project_id, $2) WHERE id=$1', [
    source.uploadId,
    ids.projectId,
  ]);
  return {
    uploadId: source.uploadId,
    game: source.game,
    ageBand: pu.ageBand,
    parts: parts.map((p) => ({ n: p.n, path: p.path, size: p.size, sha256: p.sha256 })),
    files: files.map((f, i) => ({ part: from[i] as number, path: f.path, size: f.size, sha256: f.sha256 })),
  };
}

/** The next game of a "one project per game" upload that has no project yet, for the setting-up page. */
export async function nextUploadGame(
  db: Queryable,
  userId: string,
  orgId: string,
  uploadId: string,
): Promise<{ uploadId: string; game: number; title: string } | null> {
  let up: Awaited<ReturnType<typeof loadOwnedUpload>>;
  try {
    up = await loadOwnedUpload(db, userId, orgId, uploadId);
  } catch {
    return null;
  }
  const done = await rows<{ game_index: number | null }>(
    db,
    'SELECT game_index FROM game_upload_projects WHERE upload_id=$1',
    [uploadId],
  );
  if (done.some((r) => r.game_index === null)) return null;
  const taken = new Set(done.map((r) => r.game_index));
  const i = up.summary.games.findIndex((_, k) => !taken.has(k));
  if (i < 0) return null;
  const g = up.summary.games[i];
  const name = g?.title ?? g?.page.split('/').at(-1) ?? `game ${i + 1}`;
  return { uploadId, game: i, title: name };
}

/**
 * One stored part of the upload a bootstrap job puts in place, for the computer that runs the job's starter step.
 * Anything else (another computer, another job or upload, a step that is not running, a part the job does not use)
 * is 404; an upload or part whose bytes are gone is 410 `upload_gone`.
 */
export async function readUploadPartForJob(
  db: Queryable,
  workstationId: string,
  jobId: string,
  uploadId: string,
  n: number,
): Promise<Buffer> {
  const missing = () => notFound('not found');
  const job = await one(db, 'SELECT spec, workstation_id FROM bootstrap_jobs WHERE id=$1', [jobId]);
  if (!job || job.workstation_id !== workstationId) throw missing();
  const spec = BootstrapSpecSchema.safeParse(job.spec);
  const u = spec.success ? spec.data.upload : undefined;
  if (!u || u.uploadId !== uploadId || !u.parts.some((p) => p.n === n)) throw missing();
  const step = await one(db, `SELECT state FROM bootstrap_steps WHERE job_id=$1 AND step='starter'`, [jobId]);
  if (step?.state !== 'running') throw missing();
  const part = await one<{ data: Buffer | null }>(
    db,
    'SELECT data FROM game_upload_parts WHERE upload_id=$1 AND n=$2',
    [uploadId, n],
  );
  if (!part?.data) throw gone('upload_gone', 'Your game files are no longer here.');
  return part.data;
}
