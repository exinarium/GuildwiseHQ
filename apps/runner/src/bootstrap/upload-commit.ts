import { readdirSync } from 'node:fs';
import {
  type BootstrapErrorCode,
  type BootstrapFacts,
  type BootstrapStepPayload,
  type BootstrapStepResult,
  type CommitAs,
  checkGamePath,
} from '@aom/shared';
import { commitEnv, resolveCommitIdentity } from '../git/identity.ts';
import { git, objectFormat, writeCheckedTree } from '../git/temp-index.ts';
import { fetchCheckedGameFiles, UploadGoneError } from './upload-files.ts';

export { blobId } from '../git/temp-index.ts';
export { UploadGoneError };

export interface UploadCommitDeps {
  downloadGameUploadPart?: (uploadId: string, n: number, jobId: string) => Promise<Buffer>;
  log?: (msg: string) => void;
}

export const UPLOAD_COMMIT_MESSAGE = 'Add the game files as uploaded';
const TRAILER = 'Bootstrap-Job';

const fail = (code: BootstrapErrorCode, facts: BootstrapFacts = {}): BootstrapStepResult => ({
  ok: false,
  code,
  facts,
});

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
  const download = deps.downloadGameUploadPart;
  const got = await fetchCheckedGameFiles(u.parts, u.files, (n) => download(u.uploadId, n, p.jobId), log);
  if (!got.ok) return fail(got.code, { fileCount });
  const bytesOf = got.bytes;

  // 3-9. Blobs, a temporary index, one tree, one commit.
  const format = await objectFormat(clone);
  const who = await resolveCommitIdentity(clone, (p.commitAs ?? null) as CommitAs | null, null);
  if (!who) return fail('no_identity', { fileCount });
  const readme = new TextEncoder().encode(`The game files as uploaded on ${today()}.\n`);
  const entries: { path: string; bytes: Uint8Array }[] = [
    { path: 'README.md', bytes: readme },
    ...u.files.map((f, i) => ({ path: `game/${f.path}`, bytes: bytesOf[i] as Uint8Array })),
  ];
  const written = await writeCheckedTree(clone, { put: entries, format }, log);
  if ('fail' in written) return fail('internal', { fileCount });
  const tree = written.tree;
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
}
