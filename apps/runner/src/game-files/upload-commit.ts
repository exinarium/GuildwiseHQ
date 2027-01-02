import { type CommitAs, checkGamePath, type GameFilesPrepare } from '@aom/shared';
import { fetchCheckedGameFiles } from '../bootstrap/upload-files.ts';
import { commitEnv, resolveCommitIdentity } from '../git/identity.ts';
import { git, objectFormat, writeCheckedTree } from '../git/temp-index.ts';

export type UploadCommitFail = 'upload_changed' | 'upload_gone' | 'parent_missing' | 'internal';

export const GAME_FILES_REF_PREFIX = 'refs/guildwise/game-files/';
export const gameFilesRef = (versionId: string): string => `${GAME_FILES_REF_PREFIX}${versionId}`;

export const UPLOAD_MESSAGES: Record<GameFilesPrepare['kind'], string> = {
  replace: 'Add a newer version of the game files',
  add: 'Add extra pictures and sounds to the game files',
};

const SHA = /^[0-9a-f]{40,64}$/;
const GAME = 'game/';

export interface BuildUploadCommitDeps {
  /** One stored part of the version's upload (throws `UploadGoneError` on 404/410). */
  downloadPart: (n: number) => Promise<Buffer>;
  commitAs?: CommitAs | null;
  log?: (msg: string) => void;
}

const isCommit = async (clone: string, sha: string): Promise<boolean> =>
  SHA.test(sha) && (await git(clone, ['cat-file', '-e', `${sha}^{commit}`])).exitCode === 0;

/**
 * The commit of a later game upload (docs/investigations/APP-19 §3.3): the previous upload's commit as its only
 * parent, minus the confirmed removed paths (only for a newer version of the whole game), plus the new and changed
 * files byte for byte under `game/`. Every part and file is fetched and checked BEFORE anything is written; the tree
 * goes through a temporary index and is checked before `commit-tree`. Fixed dates: a rebuild gives the same commit.
 * Kept at the internal ref `refs/guildwise/game-files/<version>` so the merge can read it from the clone.
 */
export async function buildUploadCommit(
  clone: string,
  p: GameFilesPrepare,
  deps: BuildUploadCommitDeps,
): Promise<{ ok: true; sha: string } | { ok: false; code: UploadCommitFail }> {
  const log = (m: string) => deps.log?.(`game files ${p.n}: ${m}`);
  const fail = (code: UploadCommitFail, check?: string) => {
    if (check) log(`check ${check} failed`);
    return { ok: false as const, code };
  };
  const ref = gameFilesRef(p.versionId);

  // 1. Re-use: the commit a previous shift built.
  if (p.commitSha && (await isCommit(clone, p.commitSha))) return { ok: true, sha: p.commitSha };
  const kept = String((await git(clone, ['rev-parse', '--verify', '-q', `${ref}^{commit}`])).stdout).trim();
  if (kept && SHA.test(kept)) return { ok: true, sha: kept };

  // 2. The parent: the previous upload's commit.
  if (!(await isCommit(clone, p.parentSha))) return fail('parent_missing');

  // 3. Check every path and every byte before writing anything.
  if (p.kind === 'add' && p.remove.length) return fail('internal', 'remove-for-add');
  for (const [i, f] of p.put.entries()) {
    const from = checkGamePath(f.from);
    if (!from.ok || from.path !== f.from) return fail('internal', `from-path ${i}`);
    if (!f.path.startsWith(GAME)) return fail('internal', `path ${i}`);
    const rel = checkGamePath(f.path.slice(GAME.length));
    if (!rel.ok || rel.path !== f.path.slice(GAME.length)) return fail('internal', `path ${i}`);
  }
  const putKeys = new Set(p.put.map((f) => f.path));
  if (putKeys.size !== p.put.length) return fail('internal', 'duplicate-path');
  for (const [i, path] of p.remove.entries()) {
    if (!path.startsWith(GAME) || putKeys.has(path)) return fail('internal', `remove ${i}`);
    const inParent = await git(clone, ['ls-tree', '-r', '--name-only', '-z', p.parentSha, '--', path]);
    if (inParent.exitCode !== 0 || !String(inParent.stdout).split('\0').includes(path))
      return fail('internal', `remove ${i}`);
  }
  const got = await fetchCheckedGameFiles(
    p.parts,
    p.put.map((f) => ({ part: f.part, path: f.from, size: f.size, sha256: f.sha256 })),
    deps.downloadPart,
    log,
  );
  if (!got.ok) return fail(got.code);

  // 4. One tree on the parent's, checked.
  const who = await resolveCommitIdentity(clone, deps.commitAs ?? null, null);
  if (!who) return fail('internal', 'identity');
  const format = await objectFormat(clone);
  const written = await writeCheckedTree(
    clone,
    {
      base: p.parentSha,
      remove: p.remove,
      put: p.put.map((f, i) => ({ path: f.path, bytes: got.bytes[i] as Uint8Array })),
      format,
    },
    log,
  );
  if ('fail' in written) return fail('internal');
  const parentTree = String((await git(clone, ['rev-parse', `${p.parentSha}^{tree}`])).stdout).trim();
  if (written.tree === parentTree) return fail('internal', 'nothing-new');

  // 5-6. The commit, with the confirm time as its dates, kept at the internal ref.
  const ct = await git(
    clone,
    ['commit-tree', written.tree, '-p', p.parentSha, '-m', UPLOAD_MESSAGES[p.kind]],
    {
      env: { ...commitEnv(who), GIT_AUTHOR_DATE: p.at, GIT_COMMITTER_DATE: p.at },
    },
  );
  const sha = String(ct.stdout).trim();
  if (ct.exitCode !== 0 || !SHA.test(sha)) return fail('internal', 'commit');
  const up = await git(clone, ['update-ref', ref, sha]);
  if (up.exitCode !== 0) return fail('internal', 'ref');
  return { ok: true, sha };
}
