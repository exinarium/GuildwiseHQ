import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BenchSet } from './manifest.ts';
import { type BenchmarkCase, materialiseCase, setGit } from './set.ts';

/** One case staged as an already merged pull request #1 on a local git host. */
export interface StagedCase {
  caseId: string;
  /** The opaque folder of the case (no case id or category in it). */
  dir: string;
  /** The opaque name, also used as the remote slug. */
  opaque: string;
  /** The owner-style clone whose origin is the local host. */
  clone: string;
  /** The local bare "git host". */
  host: string;
  baseSha: string;
  headSha: string;
  mergeCommitSha: string;
  changedFiles: number;
}

/** The opaque name of a case's folder and remote slug: no case id, no category, no "benchmark". */
export function opaqueName(checksum: string, caseId: string): string {
  return createHash('sha256').update(`${checksum}:${caseId}`).digest('hex').slice(0, 12);
}

/** Where the staged cases of one set version live (inside the runner data dir, which agent sandboxes mask). */
export function stageRoot(dataRoot: string, checksum: string): string {
  return join(dataRoot, 'benchmarks', 'review', checksum.replace(/^sha256:/, '').slice(0, 16));
}

async function revParse(dir: string, rev: string): Promise<string> {
  return (await setGit(dir, ['rev-parse', rev])).trim();
}

async function stillValid(s: StagedCase): Promise<boolean> {
  try {
    if (!existsSync(s.clone)) return false;
    return (
      (await revParse(s.host, 'refs/pull/1/head')) === s.headSha &&
      (await revParse(s.host, 'refs/heads/main')) === s.mergeCommitSha
    );
  } catch {
    return false;
  }
}

/**
 * Builds (or reuses) the merged pull request of one case: B = the fixture ("Initial import"), H = the change with the
 * card text as its message, M = a --no-ff merge of H into main. The host holds main = M and refs/pull/1/head = H; the
 * clone's origin is the host. Nothing of the manifest, the oracles or the expected findings is copied.
 */
export async function stageCase(set: BenchSet, entry: BenchmarkCase, root: string): Promise<StagedCase> {
  mkdirSync(root, { recursive: true });
  const indexFile = join(root, 'staged.json');
  const index: Record<string, StagedCase> = existsSync(indexFile)
    ? (JSON.parse(readFileSync(indexFile, 'utf8')) as Record<string, StagedCase>)
    : {};
  const known = index[entry.id];
  if (known && (await stillValid(known))) return known;

  const opaque = opaqueName(set.checksum, entry.id);
  const dir = join(root, opaque);
  rmSync(dir, { recursive: true, force: true });
  const seed = join(dir, 'seed');
  await materialiseCase(set.root, set.manifest, entry, seed, { variant: 'change' });
  await setGit(seed, ['commit', '--amend', '-q', '-F', join(set.root, entry.card)]);
  const headSha = await revParse(seed, 'HEAD');
  const baseSha = await revParse(seed, 'HEAD~1');
  const changedFiles = (await setGit(seed, ['diff', '--name-only', baseSha, headSha]))
    .split('\n')
    .filter(Boolean).length;
  await setGit(seed, ['branch', 'pr']);
  await setGit(seed, ['reset', '-q', '--hard', baseSha]);
  await setGit(seed, ['merge', '--no-ff', '-q', '-m', 'Merge pull request #1', 'pr']);
  const mergeCommitSha = await revParse(seed, 'HEAD');
  const host = join(dir, 'host.git');
  mkdirSync(host);
  await setGit(host, ['init', '--bare', '-q']);
  await setGit(seed, ['push', '-q', host, 'main:refs/heads/main', 'pr:refs/pull/1/head']);
  const clone = join(dir, 'clone');
  await setGit(dir, ['clone', '-q', host, clone]);
  const staged: StagedCase = {
    caseId: entry.id,
    dir,
    opaque,
    clone,
    host,
    baseSha,
    headSha,
    mergeCommitSha,
    changedFiles,
  };
  index[entry.id] = staged;
  writeFileSync(indexFile, `${JSON.stringify(index, null, 2)}\n`);
  return staged;
}
