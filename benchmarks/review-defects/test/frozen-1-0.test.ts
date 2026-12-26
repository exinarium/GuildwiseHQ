import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { listFiles } from '../src/checksum.ts';
import { readManifestJson } from '../src/manifest.ts';

const root = path.resolve(import.meta.dirname, '..');

/** The 21 cases of set 1.0.0, which every later version keeps byte for byte. */
const SET_1_0_IDS = [
  'edge-01',
  'edge-02',
  'edge-03',
  'edge-04',
  'test-01',
  'test-02',
  'test-03',
  'test-04',
  'cross-01',
  'cross-02',
  'cross-03',
  'cross-04',
  'sec-01',
  'sec-02',
  'sec-03',
  'sec-04',
  'clean-01',
  'clean-02',
  'clean-03',
  'clean-04',
  'clean-05',
];

/** Pinned on set 1.0.1 (the 1.0 cases with the tightened keywords), before any 1.1 case was added. */
const SET_1_0_DIGEST = 'sha256:cbe0f28dda97603aaf42050593cfc51fa3e3adf439b8758ba0cf98adc027bded';

const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');

/** Keys sorted at every depth, so the digest does not depend on how manifest.json is laid out. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((k) => [k, canonical((value as Record<string, unknown>)[k])]),
  );
}

function set10Digest(): string {
  const files = [
    ...listFiles(root, 'fixture'),
    ...SET_1_0_IDS.flatMap((id) => [...listFiles(root, `cases/${id}`), ...listFiles(root, `oracles/${id}`)]),
  ].sort();
  const hash = createHash('sha256');
  for (const f of files) hash.update(`${f}\0${sha256(fs.readFileSync(path.join(root, f)))}\n`);
  const cases = (readManifestJson(root) as { cases: { id: string }[] }).cases;
  for (const id of SET_1_0_IDS) {
    const entry = cases.find((c) => c.id === id);
    hash.update(`entry\0${id}\0${entry ? JSON.stringify(canonical(entry)) : 'missing'}\n`);
  }
  return `sha256:${hash.digest('hex')}`;
}

describe('set 1.0 inside later versions', () => {
  it('keeps the fixture, the 1.0 case and oracle files and the 1.0 manifest entries unchanged', () => {
    expect(set10Digest()).toBe(SET_1_0_DIGEST);
  });

  it('the 1.0 entries carry no 1.1 fields', () => {
    const cases = (readManifestJson(root) as { cases: Record<string, unknown>[] }).cases;
    for (const id of SET_1_0_IDS) {
      const entry = cases.find((c) => c.id === id);
      expect(entry, id).toBeDefined();
      expect(entry).not.toHaveProperty('addedIn');
      expect(entry).not.toHaveProperty('kind');
      expect(entry).not.toHaveProperty('pr');
    }
  });
});
