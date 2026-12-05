import type { RepoCiReadResult, ServerToRunnerOf } from '@aom/shared';
import { CI_READ_MAX_FILE_BYTES, CI_READ_MAX_FILES, CI_READ_MAX_TOTAL_BYTES, maskText } from '@aom/shared';
import { git } from './git.ts';

/**
 * `repo.ci.read`: read a repository's CI configuration files (for example `.github/workflows/*.yml`) at the tip of
 * `origin/<branch>`, for an import of CI checks on the server. Read-only: one `git fetch origin <branch>` (it only moves the
 * remote-tracking ref, like `repo.commit.probe`), then `ls-tree` and `cat-file` on the commit. It never checks out, never
 * writes a worktree and never runs a hook, a filter or any file content.
 */

export interface CiSourcesDeps {
  findRepo(remoteUrlNormalized: string): Promise<{ localPath: string } | undefined>;
}

type Skipped = NonNullable<RepoCiReadResult['skipped']>[number];
type Result = Omit<RepoCiReadResult, 'type' | 'id' | 'v' | 'ts'>;

const SAFE_BRANCH = /^(?!-)(?!.*\.\.)[^\s~^:?*[\\]+$/;
const firstLine = (s: string) => maskText((s.split('\n').find((l) => l.trim()) ?? '').trim()).slice(0, 300);

interface TreeEntry {
  mode: string;
  type: string;
  oid: string;
  path: string;
}

function parseLsTree(out: string): TreeEntry[] {
  const entries: TreeEntry[] = [];
  for (const rec of out.split('\0')) {
    const tab = rec.indexOf('\t');
    if (tab < 0) continue;
    const [mode, type, oid] = rec.slice(0, tab).split(' ');
    if (mode && type && oid) entries.push({ mode, type, oid, path: rec.slice(tab + 1) });
  }
  return entries;
}

export async function readCiSources(
  deps: CiSourcesDeps,
  msg: ServerToRunnerOf<'repo.ci.read'>,
): Promise<Result> {
  const fail = (error: NonNullable<Result['error']>, message: string): Result => ({
    requestId: msg.requestId,
    ok: false,
    error,
    message: message.slice(0, 500),
  });
  const repo = await deps.findRepo(msg.remoteUrlNormalized);
  if (!repo) return fail('no_clone', 'this workstation has no clone of the repository');
  if (!SAFE_BRANCH.test(msg.branch)) return fail('no_branch', `"${msg.branch}" is not a branch name`);
  const timeoutMs = Math.max(1000, Math.min(msg.deadlineMs - 1000, 20_000));
  const fetched = await git(repo.localPath, ['fetch', 'origin', msg.branch], { timeoutMs });
  if (fetched.exitCode !== 0)
    return fail('fetch_failed', `git fetch failed: ${firstLine(fetched.stderr) || 'no message'}`);
  const rev = await git(repo.localPath, [
    'rev-parse',
    '--verify',
    '--quiet',
    `refs/remotes/origin/${msg.branch}^{commit}`,
  ]);
  const sha = rev.stdout.trim();
  if (rev.exitCode !== 0 || !/^[0-9a-f]{40,64}$/.test(sha))
    return fail('no_branch', `the branch ${msg.branch} is not on origin`);

  const wanted: TreeEntry[] = [];
  const skipped: Skipped[] = [];
  const consider = (e: TreeEntry) => {
    if (e.mode === '120000') skipped.push({ path: e.path, reason: 'symlink' });
    else if (e.type === 'blob' && (e.mode === '100644' || e.mode === '100755')) wanted.push(e);
  };
  for (const d of msg.dirs) {
    const dir = d.path.replace(/\/+$/, '');
    const ls = await git(repo.localPath, ['ls-tree', '-z', sha, '--', `${dir}/`]);
    // a folder that is not there is simply no files
    if (ls.exitCode !== 0) continue;
    for (const e of parseLsTree(ls.stdout))
      if (d.extensions.some((x) => e.path.toLowerCase().endsWith(x))) consider(e);
  }
  for (const f of msg.files) {
    const ls = await git(repo.localPath, ['ls-tree', '-z', sha, '--', f]);
    if (ls.exitCode !== 0) continue;
    for (const e of parseLsTree(ls.stdout)) if (e.path === f) consider(e);
  }

  const files: Array<{ path: string; text: string }> = [];
  let total = 0;
  for (const e of wanted.sort((a, b) => (a.path < b.path ? -1 : 1))) {
    if (files.length >= CI_READ_MAX_FILES || total >= CI_READ_MAX_TOTAL_BYTES) {
      skipped.push({ path: e.path, reason: 'limit' });
      continue;
    }
    const size = await git(repo.localPath, ['cat-file', '-s', e.oid]);
    const bytes = Number.parseInt(size.stdout.trim(), 10);
    if (size.exitCode !== 0 || !Number.isFinite(bytes) || bytes > CI_READ_MAX_FILE_BYTES) {
      skipped.push({ path: e.path, reason: 'too_large' });
      continue;
    }
    if (total + bytes > CI_READ_MAX_TOTAL_BYTES) {
      skipped.push({ path: e.path, reason: 'limit' });
      continue;
    }
    // `cat-file blob` by object id: no filters, no textconv
    const blob = await git(repo.localPath, ['cat-file', 'blob', e.oid]);
    const text = blob.stdout;
    if (blob.exitCode !== 0 || text.includes('\0') || text.includes('�')) {
      skipped.push({ path: e.path, reason: 'binary' });
      continue;
    }
    total += bytes;
    files.push({ path: e.path, text: text.slice(0, CI_READ_MAX_FILE_BYTES) });
  }
  return { requestId: msg.requestId, ok: true, sha, files, skipped: skipped.slice(0, 100) };
}
