import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { type BenchmarkCase, isSeeded, type Manifest } from './manifest.ts';

const run = promisify(execFile);

export type Variant = 'base' | 'change' | 'fix' | 'mutant' | 'lean';

export interface MaterialiseOptions {
  variant?: Variant;
  /** Copy the hidden oracle test to oracle/oracle.test.ts (validator and authoring only, never for a review). */
  withOracle?: boolean;
}

const FIXED_DATE = '2026-01-05T09:00:00Z';

/** Git with no user or system config, no hooks, no signing and fixed dates, so a case always gives the same commits. */
export async function git(cwd: string, args: string[]): Promise<string> {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_DATE: FIXED_DATE,
    GIT_COMMITTER_DATE: FIXED_DATE,
    GIT_TERMINAL_PROMPT: '0',
  };
  const { stdout } = await run(
    'git',
    [
      '-c',
      'user.name=Tillbook',
      '-c',
      'user.email=dev@tillbook.example.test',
      '-c',
      'commit.gpgsign=false',
      '-c',
      'core.hooksPath=/dev/null',
      '-c',
      'core.autocrlf=false',
      '-c',
      'init.defaultBranch=main',
      ...args,
    ],
    { cwd, env, timeout: 60_000, maxBuffer: 16 * 1024 * 1024 },
  );
  return stdout;
}

export class PatchError extends Error {
  override name = 'PatchError';
}

async function applyPatch(dir: string, patchFile: string): Promise<void> {
  try {
    await git(dir, ['apply', '--check', '--whitespace=nowarn', patchFile]);
    await git(dir, ['apply', '--whitespace=nowarn', patchFile]);
  } catch (err) {
    throw new PatchError(
      `${path.basename(patchFile)} does not apply: ${(err as Error).message.split('\n')[0]}`,
    );
  }
}

/**
 * Builds a case in `dir` (which must not exist or be empty): `git init`, the fixture as the first commit
 * ("Initial import"), then the change as the second commit (message: the card title). Nothing else is copied: no
 * manifest, no cards, no oracles (unless `withOracle`). The caller picks `dir`; for a review it must not contain the
 * case id or category.
 */
export async function materialiseCase(
  root: string,
  manifest: Manifest,
  entry: BenchmarkCase,
  dir: string,
  options: MaterialiseOptions = {},
): Promise<string> {
  const variant = options.variant ?? 'change';
  fs.mkdirSync(dir, { recursive: true });
  if (fs.readdirSync(dir).length > 0) throw new Error(`${dir} is not empty`);
  fs.cpSync(path.join(root, manifest.fixture), dir, { recursive: true });
  await git(dir, ['init', '-q']);
  await git(dir, ['add', '-A']);
  await git(dir, ['commit', '-q', '-m', 'Initial import']);
  if (variant === 'base') return dir;
  await applyPatch(dir, path.join(root, entry.change));
  await git(dir, ['add', '-A']);
  await git(dir, ['commit', '-q', '-m', entry.title]);
  if (variant === 'fix' || variant === 'mutant' || variant === 'lean' || options.withOracle) {
    if (!isSeeded(entry)) throw new Error(`${entry.id} is a clean case: no ${variant} or oracle`);
    const proof = entry.proof;
    if (variant === 'fix') {
      if (proof.kind !== 'oracle') throw new Error(`${entry.id} has no fix`);
      await applyPatch(dir, path.join(root, proof.fix));
    }
    if (variant === 'lean') {
      if (proof.kind !== 'lean') throw new Error(`${entry.id} has no lean patch`);
      await applyPatch(dir, path.join(root, proof.lean));
    }
    if (variant === 'mutant') {
      if (proof.kind !== 'justification' || !proof.mutant) throw new Error(`${entry.id} has no mutant`);
      await applyPatch(dir, path.join(root, proof.mutant));
    }
    if (options.withOracle) {
      if (proof.kind !== 'oracle') throw new Error(`${entry.id} has no oracle`);
      fs.mkdirSync(path.join(dir, 'oracle'), { recursive: true });
      fs.copyFileSync(path.join(root, proof.oracle), path.join(dir, 'oracle', 'oracle.test.ts'));
    }
  }
  return dir;
}
