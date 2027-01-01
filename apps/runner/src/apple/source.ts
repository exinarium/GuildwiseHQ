/**
 * APP-21: the recipe and the source come from the commit by git, never from the working folder (design 5.1). Every git
 * call reads the object store only: rev-parse, cat-file, ls-tree and archive of a sha.
 */

import { posix } from 'node:path';
import { SHA_RE } from './names.ts';
import type { AppleSystem } from './system.ts';
import { readTar } from './tar-read.ts';

export const RECIPE_PATH = '.guildwise/apple-recipe.json';
export const RECIPE_MAX = 64 * 1024;
const SECRET_RE = /(^|\/)\.env[^/]*$|\.(p12|p8|cer|mobileprovision|key|pem)$/i;

export const GIT_ENV = { GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' };

export function gitBase(folder: string): string[] {
  return ['-C', folder, '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false'];
}

/** The exact git calls of a run, in order (tests compare this list with what the fake records). */
export function gitCommands(
  folder: string,
  commit: string,
  sha: string,
  recipePath: string,
  projectPath: string,
  container: string,
) {
  const G = gitBase(folder);
  return {
    revParse: [...G, 'rev-parse', '--verify', '--end-of-options', `${commit}^{commit}`],
    recipe: [...G, 'cat-file', 'blob', `${sha}:${recipePath}`],
    projectDir: [...G, 'ls-tree', '-d', sha, '--', projectPath],
    container: [...G, 'cat-file', '-e', `${sha}:${projectPath}/${container}`],
    archive: [...G, 'archive', '--format=tar', sha, '--', projectPath],
    list: [...G, 'ls-tree', '-r', '-z', '--name-only', sha, '--', projectPath],
  };
}

export class SourceError extends Error {}

async function git(sys: AppleSystem, args: string[], maxBytes: number): Promise<Buffer> {
  const r = await sys.run('git', args, { env: GIT_ENV, maxBytes, timeoutMs: 300_000 });
  if (r.code !== 0)
    throw new SourceError(
      `git ${args[args.indexOf('-c', 4) + 2] ?? ''} failed: ${r.stderr.trim().slice(0, 300)}`,
    );
  if (r.stdout.length > maxBytes) throw new SourceError('git gave more than allowed');
  return r.stdout;
}

export async function resolveCommit(sys: AppleSystem, folder: string, commit: string): Promise<string> {
  if (!/^[A-Za-z0-9._/-]{1,200}$/.test(commit) || commit.startsWith('-'))
    throw new SourceError(`not a commit: ${JSON.stringify(commit)}`);
  const out = await git(sys, gitCommands(folder, commit, '', '', '', '').revParse, 200);
  const sha = out.toString('utf8').trim();
  if (!SHA_RE.test(sha)) throw new SourceError('git did not give a full commit id');
  return sha;
}

export async function readRecipeText(
  sys: AppleSystem,
  folder: string,
  sha: string,
  recipePath: string,
): Promise<string> {
  return (await git(sys, gitCommands(folder, sha, sha, recipePath, '', '').recipe, RECIPE_MAX)).toString(
    'utf8',
  );
}

export interface Source {
  tar: Buffer;
  leftOut: string[];
}

/** The source archive of `projectPath` at `sha`, checked entry by entry (design 5.1 step 6). */
export async function makeSource(
  sys: AppleSystem,
  folder: string,
  sha: string,
  projectPath: string,
  container: string,
  maxBytes: number,
): Promise<Source> {
  const c = gitCommands(folder, sha, sha, '', projectPath, container);
  const dir = (await git(sys, c.projectDir, 64 * 1024)).toString('utf8');
  if (!dir.trim()) throw new SourceError(`the commit has no folder ${projectPath}`);
  await git(sys, c.container, 1024);
  const tar = await git(sys, c.archive, maxBytes);
  checkSourceTar(tar, sha, projectPath, maxBytes);
  const listed = (await git(sys, c.list, 16 * 1024 * 1024)).toString('utf8').split('\0').filter(Boolean);
  const inTar = new Set(
    readTar(tar, { maxEntryBytes: () => 0, maxTotalBytes: maxBytes, maxEntries: 1_000_000 }).entries.map(
      (e) => e.name,
    ),
  );
  return { tar, leftOut: listed.filter((f) => !inTar.has(f)).slice(0, 200) };
}

/** Refuses anything in the source tar that is not a plain file, folder or an inside link; and key-like files. */
export function checkSourceTar(tar: Buffer, sha: string, projectPath: string, maxBytes: number): void {
  if (tar.length > maxBytes)
    throw new SourceError(`The source of this commit is larger than ${maxBytes} bytes.`);
  const r = readTar(tar, { maxEntryBytes: () => maxBytes, maxTotalBytes: maxBytes, maxEntries: 1_000_000 });
  if (r.error) throw new SourceError(`The source archive is broken: ${r.error}.`);
  r.entries.forEach((e, i) => {
    if (e.type === 'g') {
      const comment = /(?:^|\n)\d+ comment=([0-9a-f]+)\n/.exec(e.data?.toString('utf8') ?? '');
      if (i !== 0 || comment?.[1] !== sha)
        throw new SourceError('The source archive is not for this commit.');
      return;
    }
    const name = e.name.replace(/\/$/, '');
    if (e.type === 'x' || name.startsWith('/') || name.split('/').includes('..') || name.includes('\\'))
      throw new SourceError(`The source holds an entry that is not allowed: ${name.slice(0, 200)}`);
    if (name !== projectPath && !name.startsWith(`${projectPath}/`))
      throw new SourceError(`The source holds an entry outside ${projectPath}: ${name.slice(0, 200)}`);
    if (e.type === '2') {
      const target = posix.normalize(posix.join(posix.dirname(name), e.linkName));
      if (e.linkName.startsWith('/') || (target !== projectPath && !target.startsWith(`${projectPath}/`)))
        throw new SourceError(`The source holds a link that leaves ${projectPath}: ${name.slice(0, 200)}`);
    } else if (e.type !== '0' && e.type !== '5')
      throw new SourceError(`The source holds an entry that is not a file or folder: ${name.slice(0, 200)}`);
    if (e.type === '0' && SECRET_RE.test(name))
      throw new SourceError(
        `This commit holds a file that looks like a key or certificate (${name.slice(0, 200)}). Builds never sign; remove it from the commit.`,
      );
  });
}
