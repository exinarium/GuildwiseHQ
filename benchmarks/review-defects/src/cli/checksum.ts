import fs from 'node:fs';
import path from 'node:path';
import { computeChecksum } from '../checksum.ts';
import { MANIFEST_FILE, readManifestJson } from '../manifest.ts';

const root = path.resolve(import.meta.dirname, '../..');
const checksum = computeChecksum(root);
if (process.argv.includes('--write')) {
  const manifest = readManifestJson(root) as Record<string, unknown>;
  manifest.checksum = checksum;
  fs.writeFileSync(path.join(root, MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`);
}
console.log(checksum);
