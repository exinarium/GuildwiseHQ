import { createHash } from 'node:crypto';
import { checkGameFile } from '@aom/shared';
import { readGamePartFiles } from '@aom/shared/uploads/read';

/** Thrown by a part download when the server answers 404 or 410: the upload is no longer there. */
export class UploadGoneError extends Error {}

export interface StoredPart {
  n: number;
  path: string;
  size: number;
  sha256: string;
}
/** One accepted file: the part it is in, its path in the upload, and the digest recorded when it was accepted. */
export interface PartFile {
  part: number;
  path: string;
  size: number;
  sha256: string;
}

const sha256 = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex');

/**
 * Every part downloaded and checked (size, sha256, the same reader as the scan), then every file in it (present,
 * size, sha256, kind), BEFORE anything is written anywhere. The bytes come back in file order. `changed` names the
 * check and the index only (never a path or content).
 */
export async function fetchCheckedGameFiles(
  parts: readonly StoredPart[],
  files: readonly PartFile[],
  download: (n: number) => Promise<Buffer>,
  log?: (msg: string) => void,
): Promise<{ ok: true; bytes: Uint8Array[] } | { ok: false; code: 'upload_changed' | 'upload_gone' }> {
  const changed = (check: string, index: number) => {
    log?.(`check ${check} failed at ${index}`);
    return { ok: false as const, code: 'upload_changed' as const };
  };
  const bytesOf: (Uint8Array | undefined)[] = Array.from({ length: files.length }, () => undefined);
  for (const [pi, part] of parts.entries()) {
    let data: Buffer;
    try {
      data = await download(part.n);
    } catch (err) {
      if (err instanceof UploadGoneError) return { ok: false, code: 'upload_gone' };
      throw err;
    }
    if (data.byteLength !== part.size) return changed('part-size', pi);
    if (sha256(data) !== part.sha256) return changed('part-sha256', pi);
    const read = await readGamePartFiles({ path: part.path, bytes: new Uint8Array(data) });
    if (!read.ok) return changed('part-read', pi);
    const byPath = new Map(read.files.map((x) => [x.path, x.bytes]));
    for (const [i, f] of files.entries()) {
      if (f.part !== part.n) continue;
      const b = byPath.get(f.path);
      if (!b) return changed('present', i);
      if (b.byteLength !== f.size) return changed('size', i);
      if (sha256(b) !== f.sha256) return changed('sha256', i);
      if (!checkGameFile(f.path, b).ok) return changed('kind', i);
      bytesOf[i] = b;
    }
  }
  if (bytesOf.some((b) => b === undefined)) return changed('present', bytesOf.indexOf(undefined));
  return { ok: true, bytes: bytesOf as Uint8Array[] };
}
