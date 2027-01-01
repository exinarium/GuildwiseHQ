import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type BootstrapErrorCode,
  type BootstrapFacts,
  type BootstrapStepPayload,
  type BootstrapStepResult,
  type CommitAs,
  checkGameFile,
  checkGamePath,
} from '@aom/shared';
import { readGamePartFiles } from '@aom/shared/uploads/read';
import { execa } from 'execa';
import { GIT_HARDEN_ENV, hardenedGitArgs } from '../git/harden.ts';
import { commitEnv, resolveCommitIdentity } from '../git/identity.ts';

/** Thrown by `downloadGameUploadPart` when the server answers 404 or 410: the upload is no longer there. */
export class UploadGoneError extends Error {}

export interface UploadCommitDeps {
  downloadGameUploadPart?: (uploadId: string, n: number, jobId: string) => Promise<Buffer>;
  log?: (msg: string) => void;
}

export const UPLOAD_COMMIT_MESSAGE = 'Add the game files as uploaded';
const TRAILER = 'Bootstrap-Job';

const sha256 = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex');
const fail = (code: BootstrapErrorCode, facts: BootstrapFacts = {}): BootstrapStepResult => ({
  ok: false,
  code,
  facts,
});

const git = (cwd: string, args: string[], opts: { input?: Uint8Array; env?: Record<string, string> } = {}) =>
  execa('git', hardenedGitArgs(args), {
    cwd,
    reject: false,
    timeout: 120_000,
    encoding: 'utf8',
    ...(opts.input ? { input: opts.input } : { stdin: 'ignore' as const }),
    env: { ...process.env, ...GIT_HARDEN_ENV, ...(opts.env ?? {}) },
  });

/** The object id git gives a blob with these bytes. */
export function blobId(bytes: Uint8Array, format: 'sha1' | 'sha256' = 'sha1'): string {
  return createHash(format)
    .update(`blob ${bytes.byteLength}\0`)
    .update(bytes)
    .digest('hex');
}

const today = (): string => new Date().toISOString().slice(0, 10);

/**
 * The starter step of a project from a web-game upload (APP-4 4.3): the accepted files, byte for byte, under `game/`
 * plus a README, as the first commit of the working branch. Every part and every file is fetched and checked against
 * the digest recorded when it was accepted BEFORE anything is written to the repository; one changed byte and nothing
 * is written. No path from the upload touches the disk: blobs go in through stdin and a temporary index, the mode is
 * always the literal 100644, and git writes the worktree itself at checkout. The commit carries the job's trailer, so
 * the commit step only pushes it.
 */
export async function commitUpload(
  clone: string,
  p: BootstrapStepPayload,
  deps: UploadCommitDeps,
): Promise<BootstrapStepResult> {
  const u = p.upload;
  if (!u) return fail('internal');
  const branch = p.workingBranch;
  const marker = `${TRAILER}: ${p.jobId}`;
  const log = (m: string) => deps.log?.(`bootstrap starter (game): ${m}`);

  // 1. A re-run finds its own commit; anything else already there is not ours.
  const tip = await git(clone, ['log', '-1', '--format=%H%n%B', `refs/heads/${branch}`, '--']);
  if (tip.exitCode === 0) {
    const [sha = '', ...body] = String(tip.stdout).split('\n');
    if (body.join('\n').includes(marker)) return { ok: true, facts: { sha, fileCount: u.files.length } };
    return fail('repo_not_empty');
  }
  if (readdirSync(clone).some((f) => f !== '.git')) return fail('folder_exists');
  if (!deps.downloadGameUploadPart) return fail('internal');

  // 2. Fetch and check everything before writing anything.
  const fileCount = u.files.length;
  const changed = (check: string, index: number) => {
    log(`check ${check} failed at ${index}`);
    return fail('upload_changed', { fileCount });
  };
  const seen = new Set<string>();
  for (const [i, f] of u.files.entries()) {
    const c = checkGamePath(f.path);
    const key = f.path.normalize('NFC').toLowerCase();
    if (!c.ok || c.path !== f.path || seen.has(key)) return changed('path', i);
    seen.add(key);
  }
  const bytesOf: (Uint8Array | undefined)[] = Array.from({ length: u.files.length }, () => undefined);
  for (const [pi, part] of u.parts.entries()) {
    let data: Buffer;
    try {
      data = await deps.downloadGameUploadPart(u.uploadId, part.n, p.jobId);
    } catch (err) {
      if (err instanceof UploadGoneError) return fail('upload_gone', { fileCount });
      throw err;
    }
    if (data.byteLength !== part.size) return changed('part-size', pi);
    if (sha256(data) !== part.sha256) return changed('part-sha256', pi);
    const read = await readGamePartFiles({ path: part.path, bytes: new Uint8Array(data) });
    if (!read.ok) return changed('part-read', pi);
    const byPath = new Map(read.files.map((x) => [x.path, x.bytes]));
    for (const [i, f] of u.files.entries()) {
      if (f.part !== part.n) continue;
      const b = byPath.get(f.path);
      if (!b) return changed('present', i);
      if (b.byteLength !== f.size) return changed('size', i);
      if (sha256(b) !== f.sha256) return changed('sha256', i);
      if (!checkGameFile(f.path, b).ok) return changed('kind', i);
      bytesOf[i] = b;
    }
  }
  if (bytesOf.some((b) => b === undefined)) return changed('present', bytesOf.indexOf(undefined));

  // 3-9. Blobs, a temporary index, one tree, one commit.
  const fmt = String((await git(clone, ['rev-parse', '--show-object-format'])).stdout).trim();
  const format: 'sha1' | 'sha256' = fmt === 'sha256' ? 'sha256' : 'sha1';
  const who = await resolveCommitIdentity(clone, (p.commitAs ?? null) as CommitAs | null, null);
  if (!who) return fail('no_identity', { fileCount });
  const tmp = mkdtempSync(join(tmpdir(), 'aom-game-'));
  try {
    const env = { GIT_INDEX_FILE: join(tmp, 'index') };
    const readme = new TextEncoder().encode(`The game files as uploaded on ${today()}.\n`);
    const entries: { path: string; bytes: Uint8Array }[] = [
      { path: 'README.md', bytes: readme },
      ...u.files.map((f, i) => ({ path: `game/${f.path}`, bytes: bytesOf[i] as Uint8Array })),
    ];
    const want = new Map<string, string>();
    let info = '';
    for (const e of entries) {
      const h = await git(clone, ['hash-object', '-w', '--stdin', '--no-filters'], { input: e.bytes });
      const id = String(h.stdout).trim();
      if (h.exitCode !== 0 || id !== blobId(e.bytes, format)) {
        log('blob write failed');
        return fail('internal', { fileCount });
      }
      want.set(e.path, id);
      info += `100644 ${id}\t${e.path}\0`;
    }
    const idx = await git(clone, ['update-index', '--add', '-z', '--index-info'], {
      input: new TextEncoder().encode(info),
      env,
    });
    if (idx.exitCode !== 0) return fail('internal', { fileCount });
    const wt = await git(clone, ['write-tree'], { env });
    const tree = String(wt.stdout).trim();
    if (wt.exitCode !== 0 || !tree) return fail('internal', { fileCount });
    // The tree holds exactly the README and the checked files, each a plain 100644 blob with the expected bytes.
    const ls = await git(clone, ['ls-tree', '-r', '-z', '--full-tree', tree]);
    const listed = String(ls.stdout).split('\0').filter(Boolean);
    const okTree =
      ls.exitCode === 0 &&
      listed.length === want.size &&
      listed.every((line) => {
        const m = /^(\d+) (\w+) ([0-9a-f]+)\t(.*)$/s.exec(line);
        return !!m && m[1] === '100644' && m[2] === 'blob' && want.get(m[4] as string) === m[3];
      });
    if (!okTree) {
      log('tree check failed');
      return fail('internal', { fileCount });
    }
    const ct = await git(clone, ['commit-tree', tree, '-m', `${UPLOAD_COMMIT_MESSAGE}\n\n${marker}`], {
      env: commitEnv(who),
    });
    const commit = String(ct.stdout).trim();
    if (ct.exitCode !== 0 || !/^[0-9a-f]{40,64}$/.test(commit)) return fail('internal', { fileCount });
    const ref = await git(clone, ['update-ref', `refs/heads/${branch}`, commit, '']);
    if (ref.exitCode !== 0) return fail('repo_not_empty', { fileCount });
    const head = await git(clone, ['symbolic-ref', 'HEAD', `refs/heads/${branch}`]);
    if (head.exitCode !== 0) return fail('create_refused', { fileCount });
    const co = await git(clone, ['checkout', '-f', branch]);
    if (co.exitCode !== 0) return fail('internal', { fileCount });
    return { ok: true, facts: { sha: commit, fileCount } };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
