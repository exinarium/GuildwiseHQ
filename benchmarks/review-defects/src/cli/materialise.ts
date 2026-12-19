import path from 'node:path';
import { loadManifest } from '../manifest.ts';
import { materialiseCase, type Variant } from '../materialise.ts';

// Authoring helper: materialise <id> <dir> [--variant base|change|fix|mutant] [--oracle]
const [id, dir] = process.argv
  .slice(2)
  .filter((a) => !a.startsWith('--') && !['base', 'change', 'fix', 'mutant'].includes(a));
if (!id || !dir) {
  console.error('usage: materialise <id> <dir> [--variant base|change|fix|mutant] [--oracle]');
  process.exit(2);
}
const variantAt = process.argv.indexOf('--variant');
const variant = (variantAt > 0 ? process.argv[variantAt + 1] : 'change') as Variant;
const root = path.resolve(import.meta.dirname, '../..');
const manifest = loadManifest(root);
const entry = manifest.cases.find((c) => c.id === id);
if (!entry) {
  console.error(`no case ${id}`);
  process.exit(2);
}
await materialiseCase(root, manifest, entry, path.resolve(dir), {
  variant,
  withOracle: process.argv.includes('--oracle'),
});
console.log(path.resolve(dir));
