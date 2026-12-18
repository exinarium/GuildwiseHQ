import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { computeChecksum, loadManifest, type Manifest } from './set.ts';

export interface BenchSet {
  /** Absolute path of the set root (the folder holding manifest.json). */
  root: string;
  manifest: Manifest;
  /** The checksum computed now; equals `manifest.checksum` (a mismatch refuses the load). */
  checksum: string;
  /** The text of each case's card.md, by case id (it becomes the head commit message). */
  cards: Map<string, string>;
  /** Warnings that do not stop a run (e.g. the version is not listed in VERSIONS.md). */
  warnings: string[];
}

export class SetChecksumError extends Error {
  override name = 'SetChecksumError';
}

/** Loads the set, checks its checksum and reads the card texts. Throws when the set was changed without a new version. */
export function loadSet(rootArg: string, opts: { caseIds?: string[] } = {}): BenchSet {
  const root = resolve(rootArg);
  const manifest = loadManifest(root);
  const checksum = computeChecksum(root);
  if (checksum !== manifest.checksum)
    throw new SetChecksumError(
      `the set was changed without a new version: manifest checksum ${manifest.checksum}, computed ${checksum}`,
    );
  const warnings: string[] = [];
  const versions = join(root, 'VERSIONS.md');
  if (!existsSync(versions) || !readFileSync(versions, 'utf8').includes(manifest.version))
    warnings.push(`VERSIONS.md has no row for version ${manifest.version}`);
  let cases = manifest.cases;
  if (opts.caseIds && opts.caseIds.length > 0) {
    const unknown = opts.caseIds.filter((id) => !manifest.cases.some((c) => c.id === id));
    if (unknown.length > 0) throw new Error(`unknown case id: ${unknown.join(', ')}`);
    cases = manifest.cases.filter((c) => opts.caseIds?.includes(c.id));
  }
  const cards = new Map(cases.map((c) => [c.id, readFileSync(join(root, c.card), 'utf8')]));
  return { root, manifest: { ...manifest, cases }, checksum, cards, warnings };
}
