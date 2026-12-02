import { readdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join, relative, resolve, sep } from 'node:path';
import {
  BROKEN_REPO_ERROR_MAX,
  type BrokenRepoReport,
  normalizeRemoteUrl,
  type RepoIdentityFact,
  type RepoReport,
} from '@aom/shared';
import { detectSignOff, type SignOffDetection } from './dco.ts';
import { currentBranch, git } from './git.ts';
import { repoLevelIdentity } from './identity.ts';
import { redactGitError } from './submodule-fill.ts';

const SKIP = new Set(['node_modules', '.git', 'dist', '.venv', 'vendor']);

async function isRepo(dir: string): Promise<boolean> {
  try {
    return (await stat(join(dir, '.git'))).isDirectory();
  } catch {
    return false;
  }
}

async function walk(dir: string, depth: number, out: string[]): Promise<void> {
  if (await isRepo(dir)) {
    out.push(dir);
    return;
  }
  if (depth >= 3) return;
  let entries: import('node:fs').Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (!e.isDirectory() || SKIP.has(e.name) || e.name.startsWith('.')) continue;
    await walk(join(dir, e.name), depth + 1, out);
  }
}

export interface ScannedRepo {
  localPath: string;
  /** Path relative to the repoRoot it was found under (forward slashes): the stable identifier, never absolute. */
  localKey: string;
  remoteUrl: string | null;
  headBranch: string | null;
  /** The identity commits get here without a project setting (repository, global or system config); null: none set. */
  identity: RepoIdentityFact | null;
  /** The clone asks for a DCO sign-off (detectSignOff: a DCO workflow and the like); only the project settings hint uses it. */
  signOffRequired?: { reason: string };
  /** git fails in this clone: its first error line (short, path-relative, redacted). null: healthy. */
  broken: string | null;
}

/** git's first error line for a report: the clone's own path and home shortened, `fatal:`/`error:` dropped, secrets redacted. */
export function brokenCloneError(raw: string, localPath: string, exitCode: number, home = homedir()): string {
  const first =
    raw
      .split('\n')
      .map((l) => l.trim())
      .find(Boolean) ?? `git exited with code ${exitCode}`;
  let rel = first.split(`${localPath}/`).join('');
  if (home && home !== '/') rel = rel.split(home).join('~');
  rel = rel.replace(/^(fatal|error):\s*/i, '');
  return redactGitError(rel).slice(0, BROKEN_REPO_ERROR_MAX);
}

/** `[remote "origin"] url` from a git config file, read as text (no git process); null when unreadable or absent. */
export async function originFromConfigFile(path: string): Promise<string | null> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch {
    return null;
  }
  let inOrigin = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    const section = /^\[\s*([A-Za-z0-9.-]+)(?:\s+"((?:[^"\\]|\\.)*)")?\s*\]/.exec(line);
    if (section) {
      inOrigin = section[1]?.toLowerCase() === 'remote' && section[2] === 'origin';
      continue;
    }
    if (!inOrigin) continue;
    const kv = /^url\s*=\s*(.*)$/i.exec(line);
    if (!kv) continue;
    const value = (kv[1] ?? '').trim().replace(/^"(.*)"$/, '$1');
    return value || null;
  }
  return null;
}

/**
 * Scans each root to depth 3 for `.git` directories; reports every repo, with or without an `origin` remote.
 * `exclude` drops folders that must never be offered (the runner's data dir, the user's credential folders).
 */
export async function scanAllRepos(
  roots: string[],
  exclude: (path: string) => boolean = () => false,
): Promise<ScannedRepo[]> {
  const found = new Map<string, string>(); // path -> key
  for (const root of roots) {
    const base = resolve(root);
    const dirs: string[] = [];
    await walk(base, 0, dirs);
    for (const d of dirs) {
      if (found.has(d) || exclude(d)) continue;
      found.set(d, relative(base, d).split(sep).join('/') || basename(base));
    }
  }
  const out: ScannedRepo[] = [];
  for (const localPath of [...found.keys()].sort()) {
    const localKey = found.get(localPath) as string;
    const r = await git(localPath, ['remote', 'get-url', 'origin']);
    if (r.exitCode !== 0) {
      // no origin gives exit 2; anything git cannot even start in (an empty .git/commondir) is a broken clone. The
      // wrapper's own policy refusals are temporary states, never reported as broken.
      const probe = await git(localPath, ['rev-parse', '--git-dir']);
      if (probe.exitCode !== 0 && !probe.stderr.startsWith('refusing to run git:')) {
        out.push({
          localPath,
          localKey,
          remoteUrl: await originFromConfigFile(join(localPath, '.git', 'config')),
          headBranch: null,
          identity: null,
          broken: brokenCloneError(probe.stderr || probe.stdout, localPath, probe.exitCode),
        });
        continue;
      }
    }
    const dco = await detectSignOff(localPath).catch(() => ({ required: false }) as SignOffDetection);
    out.push({
      localPath,
      localKey,
      broken: null,
      remoteUrl: r.exitCode === 0 && r.stdout.trim() ? r.stdout.trim() : null,
      headBranch: await currentBranch(localPath),
      identity: await repoLevelIdentity(localPath),
      ...(dco.required ? { signOffRequired: { reason: (dco.reason ?? 'DCO').slice(0, 200) } } : {}),
    });
  }
  return out;
}

/** The repositories that have an `origin` remote (what projects match against). */
export function withRemote(all: ScannedRepo[]): RepoReport[] {
  return all.flatMap((r) =>
    r.remoteUrl && !r.broken
      ? [
          {
            remoteUrl: r.remoteUrl,
            localPath: r.localPath,
            headBranch: r.headBranch,
            identity: r.identity,
            ...(r.signOffRequired ? { signOffRequired: r.signOffRequired } : {}),
          },
        ]
      : [],
  );
}

/** The clones where git fails, for the server (never part of `repos`: an old server would count them as holders). */
export function brokenRepos(all: ScannedRepo[]): BrokenRepoReport[] {
  return all.flatMap((r) =>
    r.broken
      ? [
          {
            remoteUrlNormalized: r.remoteUrl ? normalizeRemoteUrl(r.remoteUrl).slice(0, 500) : null,
            localPath: r.localPath,
            error: r.broken,
          },
        ]
      : [],
  );
}

/** Scans each root to depth 3 for `.git` directories; reports repos that have an `origin` remote. */
export async function scanRepos(roots: string[]): Promise<RepoReport[]> {
  return withRemote(await scanAllRepos(roots));
}
