import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { findSecret, ownScriptPathProblem, type VaultScriptInfo } from '@aom/shared';
import { execa } from 'execa';
import { GIT_HARDEN_ENV, hardenedGitArgs } from '../git/harden.ts';

/**
 * The project's own deploy script, read from the project vault right before a deploy. From a git vault it is read as
 * committed at the clone's HEAD (`git ls-tree` and `git cat-file`), never from the working tree, so an edit nobody
 * committed is never run. From a local vault every segment of the path is lstat'ed: a symlink anywhere is refused. The
 * caller hashes the returned bytes and runs exactly those (written to the run folder), never the vault file itself.
 */

export const MAX_OWN_SCRIPT_BYTES = 256 * 1024;

export type OwnScriptErrorCode = 'missing' | 'unsafe' | 'too_big' | 'unreadable';

export class OwnScriptError extends Error {
  constructor(
    readonly code: OwnScriptErrorCode,
    message: string,
  ) {
    super(message);
  }
}

export interface OwnScriptFile {
  content: Buffer;
  sha256: string;
  executable: boolean;
}

export interface OwnScriptVault {
  storage: 'git' | 'local';
  folder: string;
}

const sha256 = (b: Buffer): string => createHash('sha256').update(b).digest('hex');

function checkContent(path: string, content: Buffer): void {
  if (content.length > MAX_OWN_SCRIPT_BYTES) throw new OwnScriptError('too_big', `${path} is too big`);
  if (content.subarray(0, 4096).includes(0)) throw new OwnScriptError('unsafe', `${path} is not a text file`);
}

const gitOpts = { env: { ...GIT_HARDEN_ENV }, extendEnv: true, reject: false, stdin: 'ignore' } as const;

async function readAtHead(dir: string, path: string, ref: string): Promise<OwnScriptFile> {
  const ls = await execa('git', hardenedGitArgs(['ls-tree', '-z', ref, '--', path]), {
    cwd: dir,
    ...gitOpts,
  });
  if (ls.exitCode !== 0) throw new OwnScriptError('unreadable', 'the vault clone has no readable HEAD');
  const rec = String(ls.stdout).split('\0').filter(Boolean)[0];
  if (!rec) throw new OwnScriptError('missing', `${path} is not in the vault`);
  const m = /^(\d{6}) (blob|commit|tree) ([0-9a-f]{40,64})\t(.+)$/s.exec(rec);
  if (!m || m[4] !== path) throw new OwnScriptError('missing', `${path} is not in the vault`);
  const [, mode, type, oid] = m as unknown as [string, string, string, string];
  if (type !== 'blob' || (mode !== '100644' && mode !== '100755'))
    throw new OwnScriptError('unsafe', `${path} is a link, a folder or a submodule`);
  const blob = await execa('git', hardenedGitArgs(['cat-file', 'blob', oid]), {
    cwd: dir,
    ...gitOpts,
    encoding: 'buffer',
    stripFinalNewline: false,
  });
  if (blob.exitCode !== 0) throw new OwnScriptError('unreadable', `could not read ${path}`);
  const content = Buffer.from(blob.stdout as Uint8Array);
  checkContent(path, content);
  return { content, sha256: sha256(content), executable: mode === '100755' };
}

function readFromDir(dir: string, path: string): OwnScriptFile {
  const parts = path.split('/');
  let abs = dir;
  for (const [i, part] of parts.entries()) {
    abs = join(abs, part);
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(abs);
    } catch {
      throw new OwnScriptError('missing', `${path} is not in the vault`);
    }
    if (st.isSymbolicLink()) throw new OwnScriptError('unsafe', `${path} goes through a symlink`);
    if (i < parts.length - 1 && !st.isDirectory())
      throw new OwnScriptError('missing', `${path} is not in the vault`);
    if (i === parts.length - 1) {
      if (!st.isFile()) throw new OwnScriptError('unsafe', `${path} is not a plain file`);
      if (st.size > MAX_OWN_SCRIPT_BYTES) throw new OwnScriptError('too_big', `${path} is too big`);
    }
  }
  const content = readFileSync(abs);
  checkContent(path, content);
  return { content, sha256: sha256(content), executable: (lstatSync(abs).mode & 0o100) !== 0 };
}

/** Reads `path` (vault-root-relative) from the vault at `dir`. Throws `OwnScriptError`. */
export async function readOwnScript(
  dir: string,
  vault: OwnScriptVault,
  path: string,
  /** git: the commit to read at (default: the clone's HEAD). */
  ref = 'HEAD',
): Promise<OwnScriptFile> {
  const problem = ownScriptPathProblem(path, vault.folder);
  if (problem) throw new OwnScriptError('unsafe', problem);
  if (!/^(HEAD|[0-9a-f]{7,64})$/.test(ref)) throw new OwnScriptError('unreadable', 'not a commit');
  return vault.storage === 'git' ? readAtHead(dir, path, ref) : readFromDir(dir, path);
}

export const MAX_VAULT_SCRIPTS = 300;

/** Whether `path` could be a deploy script: a `.sh`/`.bash` file or an executable one, outside hidden folders and the bundle. */
function scriptCandidate(path: string, executable: boolean, folder: string): boolean {
  if (!/\.(sh|bash)$/.test(path) && !executable) return false;
  return ownScriptPathProblem(path, folder) === null;
}

function describe(path: string, content: Buffer, executable: boolean): VaultScriptInfo {
  const text = content.subarray(0, 4096).includes(0) ? null : content.toString('utf8');
  return {
    path,
    size: content.length,
    sha256: sha256(content),
    executable,
    shebang: content.subarray(0, 2).toString('latin1') === '#!',
    secret: text === null ? 'binary content' : findSecret(text),
  };
}

async function listAtHead(dir: string, folder: string): Promise<VaultScriptInfo[]> {
  const ls = await execa('git', hardenedGitArgs(['ls-tree', '-r', '-z', '-l', 'HEAD']), {
    cwd: dir,
    ...gitOpts,
  });
  if (ls.exitCode !== 0) return [];
  const out: VaultScriptInfo[] = [];
  for (const rec of String(ls.stdout).split('\0')) {
    const m = /^(100644|100755) blob ([0-9a-f]{40,64}) +(\d+)\t(.+)$/s.exec(rec);
    if (!m) continue;
    const [, mode, oid, size, path] = m as unknown as [string, string, string, string, string];
    if (Number(size) > MAX_OWN_SCRIPT_BYTES || !scriptCandidate(path, mode === '100755', folder)) continue;
    const blob = await execa('git', hardenedGitArgs(['cat-file', 'blob', oid]), {
      cwd: dir,
      ...gitOpts,
      encoding: 'buffer',
      stripFinalNewline: false,
    });
    if (blob.exitCode !== 0) continue;
    out.push(describe(path, Buffer.from(blob.stdout as Uint8Array), mode === '100755'));
    if (out.length >= MAX_VAULT_SCRIPTS) break;
  }
  return out;
}

function listFromDir(dir: string, folder: string): VaultScriptInfo[] {
  const out: VaultScriptInfo[] = [];
  const walk = (rel: string): void => {
    if (out.length >= MAX_VAULT_SCRIPTS) return;
    let names: string[];
    try {
      names = readdirSync(rel ? join(dir, rel) : dir).sort();
    } catch {
      return;
    }
    for (const name of names) {
      if (name.startsWith('.')) continue;
      const path = rel ? `${rel}/${name}` : name;
      const st = lstatSync(join(dir, path));
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) walk(path);
      else if (st.isFile() && st.size <= MAX_OWN_SCRIPT_BYTES) {
        const executable = (st.mode & 0o100) !== 0;
        if (scriptCandidate(path, executable, folder))
          out.push(describe(path, readFileSync(join(dir, path)), executable));
      }
      if (out.length >= MAX_VAULT_SCRIPTS) return;
    }
  };
  walk('');
  return out;
}

/** The script files of the vault at `dir` (git: as committed at HEAD; local: no symlinks), for the setup's picker. */
export async function listVaultScripts(dir: string, vault: OwnScriptVault): Promise<VaultScriptInfo[]> {
  return vault.storage === 'git' ? listAtHead(dir, vault.folder) : listFromDir(dir, vault.folder);
}
