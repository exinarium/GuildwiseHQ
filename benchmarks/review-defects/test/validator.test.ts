import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadManifest } from '../src/manifest.ts';
import { validateSet } from '../src/validate.ts';

const root = path.resolve(import.meta.dirname, '..');
const manifest = loadManifest(root);

describe('the delivered benchmark set', () => {
  it('passes the global checks (schema, minimums, checksum, version, cards, words, hosts, base)', async () => {
    expect(await validateSet(root, { caseIds: [] })).toEqual([]);
  });

  it('has a checksum and a version', () => {
    expect(manifest.checksum).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(manifest.version).toMatch(/^\d+\.\d+\.\d+$/);
  });

  for (const c of manifest.cases) {
    it(`case ${c.id} is valid`, async () => {
      expect(await validateSet(root, { caseIds: [c.id], skipGlobal: true })).toEqual([]);
    });
  }
});
