import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, open, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { DesktopFile } from '@aom/shared';

export type DownloadResult =
  | { ok: true; path: string }
  | { ok: false; reason: 'unreachable' | 'size' | 'sha256' };

/** The response body as chunks (fetch's `body`, or a test stream). */
export type FetchStream = (url: string) => Promise<{ status: number; chunks: AsyncIterable<Uint8Array> }>;

export async function sha256OfFile(path: string): Promise<string> {
  const h = createHash('sha256');
  for await (const chunk of createReadStream(path)) h.update(chunk as Buffer);
  return h.digest('hex');
}

/**
 * Streams the update into `<dir>/<version>/<name>.part` (folder 0700, the part file created exclusively), hashing as it
 * writes; renamed to its name only when the size and sha256 equal the signed manifest's. Anything else deletes it.
 */
export async function downloadUpdate(
  url: string,
  file: DesktopFile,
  dir: string,
  version: string,
  fetchFn: FetchStream,
): Promise<DownloadResult> {
  const folder = join(dir, version);
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const part = join(folder, `${file.name}.part`);
  const done = join(folder, file.name);
  await rm(part, { force: true });
  const h = createHash('sha256');
  let size = 0;
  const fd = await open(part, 'wx', 0o600);
  let ok = false;
  try {
    const r = await fetchFn(url).catch(() => null);
    if (!r || r.status !== 200) return { ok: false, reason: 'unreachable' };
    for await (const chunk of r.chunks) {
      size += chunk.length;
      if (size > file.size) return { ok: false, reason: 'size' };
      h.update(chunk);
      await fd.write(chunk);
    }
    if (size !== file.size) return { ok: false, reason: 'size' };
    if (h.digest('hex') !== file.sha256) return { ok: false, reason: 'sha256' };
    ok = true;
  } catch {
    return { ok: false, reason: 'unreachable' };
  } finally {
    await fd.close();
    if (!ok) await rm(part, { force: true });
  }
  await rename(part, done);
  return { ok: true, path: done };
}
