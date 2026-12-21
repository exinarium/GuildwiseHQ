import { createHash } from 'node:crypto';
import { existsSync, lstatSync } from 'node:fs';
import { lstat, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  ATTACHMENT_KINDS,
  applyManagedSection,
  attachmentExtension,
  isSafeVaultPath,
  looksLikeSecret,
  type VaultMoveCommand,
  type VaultWriteCommand,
  type VaultWriteFileCommand,
} from '@aom/shared';
import { git, gitOk } from '../git/git.ts';
import { type VaultIdentity, vaultCommitEnv } from './sync.ts';

export class VaultWriteError extends Error {}

export interface VaultWriteResult {
  /** The file content changed (false: an identical write already happened, which is success). */
  written: boolean;
  committed: boolean;
}

/**
 * `vault.write` (docs/ARCHITECTURE.md section 16.4): writes one markdown file into the local vault clone and commits
 * it. Idempotent: `create` of identical content, `append` of a block that is already there and `replace` with
 * identical content are successes without a new commit. The caller pushes (sync) when `cmd.push`.
 */
export async function writeVaultFile(
  dir: string,
  cmd: VaultWriteCommand,
  identity: VaultIdentity,
  /** `commit: false`: a local vault folder, there is no repository to commit to. */
  opts: { commit?: boolean } = {},
): Promise<VaultWriteResult> {
  if (!isSafeVaultPath(cmd.path)) throw new VaultWriteError(`unsafe vault path: ${cmd.path}`);
  const file = join(dir, ...cmd.path.split('/'));
  refuseSymlinks(dir, cmd.path);
  const exists = existsSync(file);
  const current = exists ? await readFile(file, 'utf8') : '';
  let next: string;
  switch (cmd.mode) {
    case 'create':
      if (exists) {
        if (current === cmd.content) return { written: false, committed: false };
        throw new VaultWriteError(`${cmd.path} already exists with different content`);
      }
      next = cmd.content;
      break;
    case 'append':
      if (exists && current.includes(cmd.content)) return { written: false, committed: false };
      next = exists
        ? `${current}${current && !current.endsWith('\n') ? '\n' : ''}${cmd.content}`
        : `${cmd.header ?? ''}${cmd.content}`;
      break;
    case 'replace':
      if (exists && current === cmd.content) return { written: false, committed: false };
      next = cmd.content;
      break;
    case 'section': {
      // A site-managed block between markers; a stale or identical version changes nothing (idempotent).
      if (!cmd.section) throw new VaultWriteError('section mode needs a section id and version');
      const r = applyManagedSection(
        exists ? current : null,
        cmd.header ?? '',
        cmd.section.id,
        cmd.section.version,
        cmd.content,
      );
      if (!r.changed) return { written: false, committed: false };
      next = r.text;
      break;
    }
  }
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, next);
  if (opts.commit === false) return { written: true, committed: false };
  return commitVaultPath(dir, cmd.path, cmd.commitMessage);
}

/** Stages and commits one path of the vault clone; no change, no commit. */
async function commitVaultPath(dir: string, path: string, message: string): Promise<VaultWriteResult> {
  const env = await vaultCommitEnv(dir);
  await gitOk(dir, ['add', '--', path], { env });
  const staged = await git(dir, ['diff', '--cached', '--quiet', '--', path], { env });
  if (staged.exitCode === 0) return { written: true, committed: false };
  await gitOk(dir, ['-c', 'commit.gpgsign=false', 'commit', '-m', message, '--', path], { env });
  return { written: true, committed: true };
}

/** The vault path of a binary write after the checks every write makes: safe, no symlink on the way. */
function checkedBinaryTarget(dir: string, path: string): string {
  if (!isSafeVaultPath(path)) throw new VaultWriteError(`unsafe vault path: ${path}`);
  refuseSymlinks(dir, path);
  return join(dir, ...path.split('/'));
}

/** Whether the vault already holds exactly this file (nothing to fetch or write). */
export async function vaultFileHasHash(dir: string, path: string, sha256: string): Promise<boolean> {
  const file = checkedBinaryTarget(dir, path);
  if (!existsSync(file)) return false;
  return (
    createHash('sha256')
      .update(await readFile(file))
      .digest('hex') === sha256
  );
}

/**
 * `vault.read_file` (adoption of a file placed by hand): the bytes of one file of a `docs` folder. Refused: an unsafe
 * path or a symlink on the way, a path outside `docs/`, a `delivery/` or `trust/` folder, a type documents do not
 * accept, a secret-like name, anything but a regular file, and a file over `maxBytes`.
 */
export async function readVaultDocFile(dir: string, path: string, maxBytes: number): Promise<Buffer> {
  const segs = path.split('/');
  if (!segs.slice(0, -1).includes('docs') || segs.some((s) => s === 'delivery' || s === 'trust'))
    throw new VaultWriteError(`only files of a docs folder can be read: ${path}`);
  const name = segs[segs.length - 1] ?? '';
  if (!ATTACHMENT_KINDS[attachmentExtension(name)] || looksLikeSecret(name))
    throw new VaultWriteError(`this file type cannot be read: ${path}`);
  const file = checkedBinaryTarget(dir, path);
  const st = await lstat(file).catch(() => null);
  if (!st?.isFile()) throw new VaultWriteError(`no such file in the vault: ${path}`);
  if (st.size > maxBytes) throw new VaultWriteError(`the file is larger than ${maxBytes} bytes: ${path}`);
  return readFile(file);
}

/**
 * `vault.write_file`: writes the bytes of an uploaded document into the vault clone and commits them. Same checks as
 * `vault.write` (safe path, no symlinks); identical bytes already there are success without a commit, different bytes
 * are replaced (a re-upload of the document).
 */
export async function writeVaultBinary(
  dir: string,
  cmd: Pick<VaultWriteFileCommand, 'path' | 'commitMessage'>,
  bytes: Buffer,
  opts: { commit?: boolean } = {},
): Promise<VaultWriteResult> {
  const file = checkedBinaryTarget(dir, cmd.path);
  if (existsSync(file) && (await readFile(file)).equals(bytes)) return { written: false, committed: false };
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, bytes);
  if (opts.commit === false) return { written: true, committed: false };
  return commitVaultPath(dir, cmd.path, cmd.commitMessage);
}

/**
 * Removes one uploaded file from the vault clone and commits the removal (unless `commit` is false, a local vault),
 * so a sync cannot bring it back. Same checks as a write. Returns false when the file was not there.
 */
export async function removeVaultBinary(
  dir: string,
  cmd: Pick<VaultWriteFileCommand, 'path' | 'commitMessage'>,
  opts: { commit?: boolean } = {},
): Promise<boolean> {
  const file = checkedBinaryTarget(dir, cmd.path);
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(file);
  } catch {
    return false;
  }
  if (!st.isFile()) throw new VaultWriteError('only files are removed');
  await rm(file);
  if (opts.commit === false) return true;
  const env = await vaultCommitEnv(dir);
  const tracked = await git(dir, ['ls-files', '--error-unmatch', '--', cmd.path], { env });
  if (tracked.exitCode !== 0) return true;
  await gitOk(dir, ['add', '-A', '--', cmd.path], { env });
  await gitOk(dir, ['-c', 'commit.gpgsign=false', 'commit', '-m', cmd.commitMessage, '--', cmd.path], {
    env,
  });
  return true;
}

/** The `docs` rule `vault.read_file` uses: a file of a `docs` folder, never under `delivery` or `trust`. */
function assertDocsPath(path: string): void {
  const segs = path.split('/');
  if (!segs.slice(0, -1).includes('docs') || segs.some((s) => s === 'delivery' || s === 'trust'))
    throw new VaultWriteError(`only files of a docs folder can be removed: ${path}`);
}

/**
 * `vault.remove` (the owner undid an approval): removes a withdrawn document and its stub from a `docs` folder in one
 * commit (none for a local vault). Every path is checked first (docs only, safe, no symlinks): one bad path refuses the
 * whole command. A missing file is already removed. Returns the paths that were there.
 */
export async function removeVaultDocFiles(
  dir: string,
  cmd: { paths: string[]; commitMessage: string },
  opts: { commit?: boolean } = {},
): Promise<{ removed: string[]; committed: boolean }> {
  for (const path of cmd.paths) {
    assertDocsPath(path);
    checkedBinaryTarget(dir, path);
  }
  const removed: string[] = [];
  for (const path of cmd.paths)
    if (await removeVaultBinary(dir, { path, commitMessage: cmd.commitMessage }, { commit: false }))
      removed.push(path);
  if (!removed.length || opts.commit === false) return { removed, committed: false };
  const env = await vaultCommitEnv(dir);
  const tracked: string[] = [];
  for (const path of removed)
    if ((await git(dir, ['ls-files', '--error-unmatch', '--', path], { env })).exitCode === 0)
      tracked.push(path);
  if (!tracked.length) return { removed, committed: false };
  await gitOk(dir, ['add', '-A', '--', ...tracked], { env });
  await gitOk(dir, ['-c', 'commit.gpgsign=false', 'commit', '-m', cmd.commitMessage, '--', ...tracked], {
    env,
  });
  return { removed, committed: true };
}

/** The checks every vault write makes on its target: a plain path inside the vault, no symlink on the way. */
export function checkVaultTarget(root: string, path: string): void {
  if (!isSafeVaultPath(path)) throw new VaultWriteError(`unsafe vault path: ${path}`);
  refuseSymlinks(root, path);
}

/** Refuses a path that runs through a symlink (a vault committed with `docs -> /etc` must not redirect a write). */
function refuseSymlinks(root: string, path: string): void {
  let cur = root;
  for (const part of path.split('/')) {
    cur = join(cur, part);
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(cur);
    } catch {
      return; // the rest does not exist yet: it will be created as plain directories
    }
    if (st.isSymbolicLink()) throw new VaultWriteError(`refusing to write through a symlink: ${path}`);
  }
}

export interface VaultMoveResult {
  /** Something was moved or merged now (false: it was moved before, or there was nothing to move). */
  moved: boolean;
  committed: boolean;
  /** Files that exist at both places with different content: they stay where they are for the manager to sort out. */
  conflicts: string[];
}

/** Moves every entry of `src` into `dst` without overwriting: identical files are dropped from `src`, differing ones are reported. */
async function mergeInto(src: string, dst: string, rel: string, conflicts: string[]): Promise<boolean> {
  let changed = false;
  for (const name of await readdir(src)) {
    const from = join(src, name);
    const to = join(dst, name);
    const here = rel ? `${rel}/${name}` : name;
    const st = await stat(from);
    if (!existsSync(to)) {
      await mkdir(dirname(to), { recursive: true });
      await rename(from, to);
      changed = true;
    } else if (st.isDirectory()) {
      if (await mergeInto(from, to, here, conflicts)) changed = true;
    } else if ((await readFile(from)).equals(await readFile(to))) {
      await rm(from);
      changed = true;
    } else conflicts.push(here);
  }
  const left = await readdir(src);
  if (left.length === 0) await rm(src, { recursive: true });
  return changed;
}

/**
 * `vault.move`: renames a folder of the vault clone and commits it as one change, so the history follows the files.
 * Idempotent and safe if interrupted: a folder that is gone from `from` and present at `to` only needs its commit (a
 * crash between the rename and the commit is finished by running it again); a folder present at both places is merged
 * without overwriting. The caller pushes (sync) when `cmd.push`.
 */
export async function moveVaultFolder(
  dir: string,
  cmd: VaultMoveCommand,
  identity: VaultIdentity,
): Promise<VaultMoveResult> {
  const { from, to } = cmd;
  if (!isSafeVaultPath(from) || !isSafeVaultPath(to))
    throw new VaultWriteError(`unsafe vault path: ${from} -> ${to}`);
  if (from === to || to.startsWith(`${from}/`) || from.startsWith(`${to}/`))
    throw new VaultWriteError(`cannot move ${from} to ${to}: one is inside the other`);
  refuseSymlinks(dir, from);
  refuseSymlinks(dir, to);
  const src = join(dir, ...from.split('/'));
  const dst = join(dir, ...to.split('/'));
  const conflicts: string[] = [];
  let moved = false;
  if (existsSync(src)) {
    if (!(await stat(src)).isDirectory()) throw new VaultWriteError(`${from} is not a folder`);
    if (!existsSync(dst)) {
      await mkdir(dirname(dst), { recursive: true });
      await rename(src, dst);
      moved = true;
    } else moved = await mergeInto(src, dst, '', conflicts);
  }
  const env = await vaultCommitEnv(dir);
  // Stage both sides (the deletions of `from` and the files of `to`), then commit what changed, if anything. A side that
  // is neither on disk nor tracked has nothing to stage (git refuses such a pathspec).
  const known: string[] = [];
  for (const p of [from, to]) {
    const tracked = (await git(dir, ['ls-files', '--', p], { env })).stdout.trim() !== '';
    if (existsSync(join(dir, ...p.split('/'))) || tracked) known.push(p);
  }
  if (known.length === 0) return { moved, committed: false, conflicts };
  await gitOk(dir, ['add', '-A', '--', ...known], { env });
  const staged = await git(dir, ['diff', '--cached', '--quiet', '--', ...known], { env });
  if (staged.exitCode === 0) return { moved, committed: false, conflicts };
  await gitOk(dir, ['-c', 'commit.gpgsign=false', 'commit', '-m', cmd.commitMessage, '--', ...known], {
    env,
  });
  return { moved: true, committed: true, conflicts };
}
