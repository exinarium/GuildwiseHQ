import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execa } from 'execa';
import { GIT_HARDEN_ENV, hardenedGitArgs } from './harden.ts';

/** Hardened git in `cwd`, never throwing: the caller reads `exitCode`. Bytes go in through stdin only. */
export const git = (
  cwd: string,
  args: string[],
  opts: { input?: Uint8Array; env?: Record<string, string> } = {},
) =>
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
  return createHash(format).update(`blob ${bytes.byteLength}\0`).update(bytes).digest('hex');
}

/** The object format of the repository at `clone`. */
export async function objectFormat(clone: string): Promise<'sha1' | 'sha256'> {
  const fmt = String((await git(clone, ['rev-parse', '--show-object-format'])).stdout).trim();
  return fmt === 'sha256' ? 'sha256' : 'sha1';
}

const ENTRY = /^(\d+) (\w+) ([0-9a-f]+)\t(.*)$/s;

/**
 * One tree written through a temporary index, never through the worktree: `base`'s entries (when given), minus
 * `remove`, plus `put` (each blob written from stdin with the literal mode 100644). The tree is then listed and must be
 * exactly that set; `put` entries must be plain 100644 blobs with the expected ids. No path touches the disk.
 */
export async function writeCheckedTree(
  clone: string,
  p: {
    base?: string;
    remove?: readonly string[];
    put: readonly { path: string; bytes: Uint8Array }[];
    format: 'sha1' | 'sha256';
  },
  log?: (msg: string) => void,
): Promise<{ tree: string } | { fail: 'internal' }> {
  const tmp = mkdtempSync(join(tmpdir(), 'aom-game-'));
  try {
    const env = { GIT_INDEX_FILE: join(tmp, 'index') };
    const want = new Map<string, { mode: string; type: string; id: string }>();
    if (p.base) {
      const rt = await git(clone, ['read-tree', p.base], { env });
      if (rt.exitCode !== 0) return { fail: 'internal' };
      const ls = await git(clone, ['ls-tree', '-r', '-z', '--full-tree', p.base]);
      if (ls.exitCode !== 0) return { fail: 'internal' };
      for (const line of String(ls.stdout).split('\0').filter(Boolean)) {
        const m = ENTRY.exec(line);
        if (!m) return { fail: 'internal' };
        want.set(m[4] as string, { mode: m[1] as string, type: m[2] as string, id: m[3] as string });
      }
    }
    for (const path of p.remove ?? []) {
      const rm = await git(clone, ['update-index', '--force-remove', '--', path], { env });
      if (rm.exitCode !== 0) return { fail: 'internal' };
      want.delete(path);
    }
    let info = '';
    for (const e of p.put) {
      const h = await git(clone, ['hash-object', '-w', '--stdin', '--no-filters'], { input: e.bytes });
      const id = String(h.stdout).trim();
      if (h.exitCode !== 0 || id !== blobId(e.bytes, p.format)) {
        log?.('blob write failed');
        return { fail: 'internal' };
      }
      want.set(e.path, { mode: '100644', type: 'blob', id });
      info += `100644 ${id}\t${e.path}\0`;
    }
    if (info) {
      const idx = await git(clone, ['update-index', '--add', '-z', '--index-info'], {
        input: new TextEncoder().encode(info),
        env,
      });
      if (idx.exitCode !== 0) return { fail: 'internal' };
    }
    const wt = await git(clone, ['write-tree'], { env });
    const tree = String(wt.stdout).trim();
    if (wt.exitCode !== 0 || !tree) return { fail: 'internal' };
    // The tree holds exactly the expected entries, each with the expected mode, type and id.
    const ls = await git(clone, ['ls-tree', '-r', '-z', '--full-tree', tree]);
    const listed = String(ls.stdout).split('\0').filter(Boolean);
    const okTree =
      ls.exitCode === 0 &&
      listed.length === want.size &&
      listed.every((line) => {
        const m = ENTRY.exec(line);
        const w = m ? want.get(m[4] as string) : undefined;
        return !!m && !!w && m[1] === w.mode && m[2] === w.type && m[3] === w.id;
      });
    if (!okTree) {
      log?.('tree check failed');
      return { fail: 'internal' };
    }
    return { tree };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
