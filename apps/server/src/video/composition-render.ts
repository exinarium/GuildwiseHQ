import { readFile, stat } from 'node:fs/promises';
import { BLOG_COVER_ASSET, type BlogCoverSize } from '@aom/shared';
import type { ComposedImages, CompositionInput } from '@aom/video';

/**
 * The browser side of a branded blog cover, shared by the in-process compose step (compose.ts) and the remote render
 * worker (composition-worker.ts). No database and no command imports: the remote worker loads this file.
 */

export type ComposeFn = (input: CompositionInput, outDir: string) => Promise<ComposedImages>;

/** `renderComposition` of @aom/video, loaded only when a composition runs (the publish image has no browser). */
export const defaultCompose: ComposeFn = async (input, outDir) => {
  const { renderComposition } = await import('@aom/video');
  return renderComposition(input, outDir);
};

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** A picture the worker made that cannot be used (wrong size, not a PNG, too large, plain background). */
export class InvalidOutput extends Error {}

/** Checks one PNG: signature, IHDR, exact size, at most the cover asset limit. Throws InvalidOutput. */
export async function checkPng(path: string, name: string, size: string): Promise<void> {
  const st = await stat(path).catch(() => null);
  if (!st) throw new InvalidOutput(`${name}: missing`);
  if (st.size > BLOG_COVER_ASSET.maxBytes) throw new InvalidOutput(`${name}: larger than 5 MB`);
  const head = (await readFile(path)).subarray(0, 24);
  if (head.length < 24 || !head.subarray(0, 8).equals(PNG_SIG) || head.toString('latin1', 12, 16) !== 'IHDR')
    throw new InvalidOutput(`${name}: not a PNG`);
  const [w, h] = size.split('x').map(Number);
  if (head.readUInt32BE(16) !== w || head.readUInt32BE(20) !== h)
    throw new InvalidOutput(`${name}: not ${size}`);
}

/**
 * Renders the three branded PNGs (one `renderComposition` call: one browser launch for all sizes) and checks them: the
 * background must have been used (renderComposition quietly falls back to the plain brand background when it cannot
 * read the file, which must never be recorded as this background's image), every file a PNG of its exact size and at
 * most BLOG_COVER_ASSET.maxBytes. Returns the file paths keyed by cover size.
 */
export async function renderComposedFiles(
  compose: ComposeFn,
  input: { headline: string; kicker: string; background: string },
  outDir: string,
): Promise<{ files: Record<BlogCoverSize, string>; blockedRequests: number }> {
  const out = await compose(input, outDir);
  if (out.background !== 'image') throw new InvalidOutput('the background picture could not be read');
  const files: Record<BlogCoverSize, string> = {
    '1200x630': out.files.hero,
    '1080x1080': out.files.square,
    '1280x720': out.files.video,
  };
  for (const [size, path] of Object.entries(files)) await checkPng(path, `composed-${size}.png`, size);
  return { files, blockedRequests: out.blockedRequests };
}

/** The bytes of the three composed files, keyed by cover size. */
export async function readComposedFiles(
  files: Record<BlogCoverSize, string>,
): Promise<Record<BlogCoverSize, Buffer>> {
  return {
    '1200x630': await readFile(files['1200x630']),
    '1080x1080': await readFile(files['1080x1080']),
    '1280x720': await readFile(files['1280x720']),
  };
}
