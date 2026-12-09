import { randomUUID } from 'node:crypto';
import { createWriteStream, existsSync, readFileSync } from 'node:fs';
import { mkdir, readdir, rename, rm, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as NodeWebStream } from 'node:stream/web';
import type { Ctx } from '../context.ts';
import { loadClipCatalog, mediaVideosDir } from './clips.ts';

/**
 * The catalog of the recorded help videos as the APP sees it. The app image carries no MP4s (they live in the media image
 * and, for the worker, in /opt/media-videos), only a small manifest generated at build from `media/videos/*.json`
 * (`scripts/build-library-manifest.mjs`, written to `dist/video-library.json`). A library post stores the marker
 * `lib:<slug>` as its artifact and the WORKER resolves it to the real file with `libraryFile`.
 *
 * Where the catalog comes from, first hit wins: `AOM_VIDEO_LIBRARY_MANIFEST` (a manifest file), the folder of help videos
 * (development, the worker), the manifest beside the bundle.
 */
export interface LibraryChapter {
  index: number;
  title: string;
  t0: number;
  t1: number;
}
export interface LibraryEntry {
  slug: string;
  title: string;
  duration: number;
  /** A WebVTT caption file exists next to the MP4. */
  vtt: boolean;
  chapters: LibraryChapter[];
}

interface ManifestFile {
  videos: Array<{
    slug: string;
    title: string;
    duration: number;
    vtt?: boolean;
    chapters: Array<{ t: number; title: string }>;
  }>;
}

function fromManifest(file: string): LibraryEntry[] {
  const m = JSON.parse(readFileSync(file, 'utf8')) as ManifestFile;
  return m.videos.map((v) => ({
    slug: v.slug,
    title: v.title,
    duration: v.duration,
    vtt: v.vtt ?? false,
    chapters: v.chapters.map((c, i) => ({
      index: i,
      title: c.title,
      t0: c.t,
      t1: v.chapters[i + 1]?.t ?? v.duration,
    })),
  }));
}

function bundledManifest(): string | null {
  const here = import.meta.dirname;
  return (
    [
      join(here, 'video-library.json'),
      resolve(here, '../dist/video-library.json'),
      resolve(here, '../../dist/video-library.json'),
    ].find(existsSync) ?? null
  );
}

/** The help videos known to this process; empty when there is neither a manifest nor a media folder. */
export function libraryCatalog(): LibraryEntry[] {
  const env = process.env.AOM_VIDEO_LIBRARY_MANIFEST;
  if (env && existsSync(env)) return fromManifest(env);
  try {
    return loadClipCatalog().map((e) => ({
      slug: e.slug,
      title: e.title,
      duration: e.duration,
      vtt: existsSync(e.mp4.replace(/\.mp4$/, '.vtt')),
      chapters: e.chapters,
    }));
  } catch {
    // no media folder here (the app image): the manifest generated at build
  }
  const b = bundledManifest();
  return b ? fromManifest(b) : [];
}

export const LIBRARY_MARKER = 'lib:';

/** The slug of a `lib:<slug>` marker, or null (not a marker, or not a safe slug). */
export function librarySlug(marker: unknown): string | null {
  if (typeof marker !== 'string' || !marker.startsWith(LIBRARY_MARKER)) return null;
  const slug = marker.slice(LIBRARY_MARKER.length);
  return /^[a-z0-9][a-z0-9-]*$/.test(slug) ? slug : null;
}

/** The file a `lib:<slug>` marker means on THIS machine (the worker has the media folder), or null. */
export function libraryFile(marker: string, ext: 'mp4' | 'vtt'): string | null {
  const slug = librarySlug(marker);
  if (!slug) return null;
  try {
    const f = join(mediaVideosDir(), `${slug}.${ext}`);
    return existsSync(f) ? f : null;
  } catch {
    return null;
  }
}

/** `<base>/videos/<slug>.<ext>` on the media service, keeping a path prefix of the base. */
export function libraryMediaUrl(base: string, slug: string, ext: 'mp4' | 'vtt'): string {
  const b = new URL(base);
  b.pathname = `${b.pathname.replace(/\/$/, '')}/videos/${slug}.${ext}`;
  b.search = '';
  b.hash = '';
  return b.toString();
}

/** The media service has no such help video (`missing`, a 404) or could not provide it (`unreachable`). */
export class LibraryFetchError extends Error {
  constructor(
    readonly slug: string,
    readonly file: string,
    readonly kind: 'missing' | 'unreachable',
    message: string,
  ) {
    super(message);
    this.name = 'LibraryFetchError';
  }
}

export interface OpenedLibraryFile {
  path: string;
  release(): Promise<void>;
}

const LIBRARY_TMP = '.library-tmp';
export const libraryTempDir = (videoDir: string): string => join(videoDir, LIBRARY_TMP);

export interface LibraryFetchOptions {
  fetch?: typeof fetch;
  /** Connect and response headers (default 10 s). */
  headersTimeoutMs?: number;
  /** No body chunk for this long aborts the download (default 60 s). */
  idleTimeoutMs?: number;
}

/**
 * The file of a `lib:<slug>` marker for the PUBLISH worker. AOM_MEDIA_URL unset: the local media folder exactly as
 * `libraryFile` (release is a no-op), or null. Set: downloaded from the media service into `<videoDir>/.library-tmp`, and
 * `release()` removes it. Throws LibraryFetchError (`missing`: 404; `unreachable`: anything else). Null for a non-marker
 * or a bad slug.
 */
export async function openLibraryFile(
  ctx: Pick<Ctx, 'config' | 'log'>,
  marker: unknown,
  ext: 'mp4' | 'vtt',
  opts: LibraryFetchOptions = {},
): Promise<OpenedLibraryFile | null> {
  const slug = librarySlug(marker);
  if (!slug) return null;
  const base = ctx.config.mediaUrl;
  if (!base) {
    const f = libraryFile(marker as string, ext);
    return f ? { path: f, release: async () => {} } : null;
  }
  const file = `${slug}.${ext}`;
  const url = libraryMediaUrl(base, slug, ext);
  const dir = libraryTempDir(ctx.config.videoDir);
  await mkdir(dir, { recursive: true });
  const target = join(dir, `${slug}-${randomUUID()}.${ext}`);
  const part = `${target}.part`;
  const unreachable = (cause: string) =>
    new LibraryFetchError(
      slug,
      file,
      'unreachable',
      `the media service (AOM_MEDIA_URL) could not provide the help video "${slug}" (${file}): ${cause}`,
    );
  const ctl = new AbortController();
  const headersTimer = setTimeout(
    () => ctl.abort(new Error('no answer in time')),
    opts.headersTimeoutMs ?? 10_000,
  );
  try {
    let res: Response;
    try {
      res = await (opts.fetch ?? fetch)(url, {
        signal: ctl.signal,
        headers: { accept: '*/*', 'accept-encoding': 'identity' },
      });
    } catch (err) {
      throw unreachable(causeOf(err, ctl.signal));
    } finally {
      clearTimeout(headersTimer);
    }
    if (res.status === 404) {
      await res.body?.cancel().catch(() => {});
      throw new LibraryFetchError(
        slug,
        file,
        'missing',
        `the media service has no help video "${slug}" (${file} answered 404 at AOM_MEDIA_URL)`,
      );
    }
    if (!res.ok || !res.body) {
      await res.body?.cancel().catch(() => {});
      throw unreachable(`HTTP ${res.status}`);
    }
    const expected = Number(res.headers.get('content-length') ?? Number.NaN);
    const idleMs = opts.idleTimeoutMs ?? 60_000;
    let idle: NodeJS.Timeout | undefined;
    const arm = () => {
      clearTimeout(idle);
      idle = setTimeout(() => ctl.abort(new Error('the download stalled')), idleMs);
    };
    let bytes = 0;
    const watchdog = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        bytes += chunk.length;
        arm();
        cb(null, chunk);
      },
    });
    arm();
    try {
      await pipeline(
        Readable.fromWeb(res.body as unknown as NodeWebStream),
        watchdog,
        createWriteStream(part),
        { signal: ctl.signal },
      );
    } catch (err) {
      throw unreachable(causeOf(err, ctl.signal));
    } finally {
      clearTimeout(idle);
    }
    if (Number.isFinite(expected) && bytes !== expected)
      throw unreachable(`the download was cut short (${bytes} of ${expected} bytes)`);
    await rename(part, target);
  } catch (err) {
    await rm(part, { force: true }).catch(() => {});
    if (err instanceof LibraryFetchError) {
      ctx.log.warn({ url, slug, kind: err.kind }, err.message);
      throw err;
    }
    await rm(target, { force: true }).catch(() => {});
    throw unreachable(err instanceof Error ? err.message : String(err));
  }
  return { path: target, release: () => rm(target, { force: true }).catch(() => {}) };
}

function causeOf(err: unknown, signal: AbortSignal): string {
  if (signal.aborted) {
    const r = signal.reason as unknown;
    return r instanceof Error ? r.message : 'aborted';
  }
  const e = err as { message?: string; cause?: { code?: string; message?: string } };
  return e?.cause?.code ?? e?.cause?.message ?? e?.message ?? String(err);
}

/** Removes leftovers in `<videoDir>/.library-tmp` older than `maxAgeMs` (a worker that died mid-download). */
export async function cleanupLibraryTemps(
  ctx: Pick<Ctx, 'config' | 'clock'>,
  maxAgeMs = 6 * 3_600_000,
): Promise<number> {
  const dir = libraryTempDir(ctx.config.videoDir);
  const cutoff = ctx.clock.now().getTime() - maxAgeMs;
  let removed = 0;
  for (const f of await readdir(dir).catch(() => [] as string[])) {
    const st = await stat(join(dir, f)).catch(() => null);
    if (st?.isFile() && st.mtimeMs < cutoff) {
      await rm(join(dir, f), { force: true });
      removed++;
    }
  }
  return removed;
}
