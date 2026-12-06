import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ownScriptPathProblem } from '@aom/shared';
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

async function readAtHead(dir: string, path: string): Promise<OwnScriptFile> {
  const ls = await execa('git', hardenedGitArgs(['ls-tree', '-z', 'HEAD', '--', path]), {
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
): Promise<OwnScriptFile> {
  const problem = ownScriptPathProblem(path, vault.folder);
  if (problem) throw new OwnScriptError('unsafe', problem);
  return vault.storage === 'git' ? readAtHead(dir, path) : readFromDir(dir, path);
}
