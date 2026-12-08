import { readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { THUMBNAIL_TITLE_MAX_WORDS, type VideoScript } from '@aom/shared';
import { type PngJob, type PngResult, renderPngs } from './browser.ts';
import { KICKER, thumbnailJob } from './jobs.ts';
import { COMPOSITION_SIZES, compositionHtml, readBackground } from './scenes.ts';

/** Largest generated thumbnail kept (Bluesky's blob limit; YouTube takes 2 MB). */
export const THUMB_MAX_BYTES = 1_000_000;
/** Time the composition may take before the template is used instead. */
export const THUMB_COMPOSE_TIMEOUT_MS = 30_000;
/** JPEG quality of the generated thumbnail. */
export const THUMB_JPEG_QUALITY = 85;

const STOP = new Set([
  'a',
  'an',
  'and',
  'as',
  'at',
  'by',
  'for',
  'from',
  'in',
  'into',
  'of',
  'on',
  'or',
  'the',
  'to',
  'with',
  'your',
  'our',
  'how',
]);

const words = (s: string) => s.replace(/\s+/gu, ' ').trim().split(' ').filter(Boolean);

/**
 * The title on the generated thumbnail, at most 5 whole words: the writer's short title, else the title when it is
 * short enough, else its first words without a trailing filler word. A word is never cut.
 */
export function thumbnailTitle(script: Pick<VideoScript, 'title' | 'thumbnailTitle'>): string {
  const brief = script.thumbnailTitle ? words(script.thumbnailTitle) : [];
  if (brief.length >= 1 && brief.length <= THUMBNAIL_TITLE_MAX_WORDS) return brief.join(' ');
  const all = words(script.title);
  if (all.length <= THUMBNAIL_TITLE_MAX_WORDS) return all.join(' ');
  const head = all.slice(0, THUMBNAIL_TITLE_MAX_WORDS);
  while (head.length > 1 && STOP.has((head.at(-1) as string).toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')))
    head.pop();
  return head.join(' ').replace(/[\s,;:.\-–—]+$/u, '');
}

/** Width and height of a baseline or progressive JPEG (SOF0/1/2), or null. */
export function jpegSize(b: Buffer): { width: number; height: number } | null {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return null;
  let i = 2;
  while (i + 9 < b.length) {
    if (b[i] !== 0xff) return null;
    const m = b[i + 1] as number;
    const len = b.readUInt16BE(i + 2);
    if (m >= 0xc0 && m <= 0xc2) return { height: b.readUInt16BE(i + 5), width: b.readUInt16BE(i + 7) };
    i += 2 + len;
  }
  return null;
}

export type ThumbnailSource = 'generated' | 'template';

/** Why a generated thumbnail is not usable, or null when it is. */
function refusal(r: PngResult | undefined, file: string): string | null {
  if (!r) return 'no picture';
  if (r.blockedRequests.length) return `${r.blockedRequests.length} requests refused`;
  let size: number;
  try {
    size = statSync(file).size;
  } catch {
    return 'no file';
  }
  if (!size) return 'empty file';
  if (size > THUMB_MAX_BYTES) return `too big (${size} bytes)`;
  const dim = jpegSize(readFileSync(file));
  const { width, height } = COMPOSITION_SIZES.video;
  if (!dim || dim.width !== width || dim.height !== height)
    return dim ? `wrong size ${dim.width}x${dim.height}` : 'not a JPEG';
  return null;
}

/**
 * The long video's thumbnail: the brand composition of `background` with the short title (thumb.jpg), or, when there
 * is no usable background or anything about the composition fails, the plain template exactly as before (thumb.png).
 * Never throws because of the generated part; a failing template fails the render as it does today.
 */
export async function renderThumbnail(
  script: VideoScript,
  outDir: string,
  opts: {
    background?: string | null;
    log?: (line: string) => void;
    renderPngs?: (jobs: PngJob[]) => Promise<PngResult[]>;
  } = {},
): Promise<{ file: string; source: ThumbnailSource }> {
  const log = opts.log ?? (() => {});
  const render = opts.renderPngs ?? renderPngs;
  const template = async (reason: string) => {
    log(`thumbnail: template (${reason})`);
    const file = join(outDir, 'thumb.png');
    await render([thumbnailJob(script, file)]);
    return { file, source: 'template' as const };
  };
  if (!opts.background) return template('no background');
  const bg = readBackground(opts.background);
  if (!bg) return template('the background is not a picture');
  const file = join(outDir, 'thumb.jpg');
  const { width, height } = COMPOSITION_SIZES.video;
  let reason: string | null;
  try {
    const [r] = await render([
      {
        html: compositionHtml('video', { headline: thumbnailTitle(script), kicker: KICKER[script.kind] }, bg),
        width,
        height,
        out: file,
        locked: true,
        format: 'jpeg',
        quality: THUMB_JPEG_QUALITY,
        timeoutMs: THUMB_COMPOSE_TIMEOUT_MS,
      },
    ]);
    reason = refusal(r, file);
  } catch (err) {
    reason = (err instanceof Error ? err.message : String(err)).slice(0, 200);
  }
  if (reason) {
    rmSync(file, { force: true });
    return template(reason);
  }
  log('thumbnail: generated');
  return { file, source: 'generated' };
}
