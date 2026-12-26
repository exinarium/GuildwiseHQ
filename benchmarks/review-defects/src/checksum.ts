import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { readManifestJson } from './manifest.ts';

export const CHECKSUMMED_DIRS = ['fixture', 'cases', 'oracles'] as const;

const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');

/** Every file under `dir`, as POSIX paths relative to `root`, sorted. */
export function listFiles(root: string, dir: string): string[] {
  const out: string[] = [];
  const walk = (rel: string) => {
    const abs = path.join(root, rel);
    if (!fs.existsSync(abs)) return;
    for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
      const child = `${rel}/${entry.name}`;
      if (entry.isDirectory()) walk(child);
      else if (entry.isFile()) out.push(child);
    }
  };
  walk(dir);
  return out.sort();
}

/**
 * The content checksum of the set: the bytes of every file under fixture/, cases/ and oracles/, plus the manifest
 * without its checksum field in canonical JSON (so reformatting manifest.json does not change it).
 */
export function computeChecksum(root: string): string {
  const files = CHECKSUMMED_DIRS.flatMap((d) => listFiles(root, d)).sort();
  const hash = createHash('sha256');
  for (const file of files) hash.update(`${file}\0${sha256(fs.readFileSync(path.join(root, file)))}\n`);
  const { checksum: _ignored, ...rest } = readManifestJson(root) as Record<string, unknown>;
  hash.update(`manifest\0${sha256(JSON.stringify(rest))}\n`);
  return `sha256:${hash.digest('hex')}`;
}
