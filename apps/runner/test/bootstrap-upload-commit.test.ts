import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BootstrapStepPayload, BootstrapUpload } from '@aom/shared';
import { readGameUpload, scanGamePart } from '@aom/shared/uploads/read';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { EXAMPLE_GAME, PNG } from '../../../packages/shared/test/helpers/game-fixtures.ts';
import { makeZip } from '../../../packages/shared/test/helpers/zip.ts';
import { type BootstrapDeps, BootstrapExecutor } from '../src/bootstrap/index.ts';
import { blobId, UploadGoneError } from '../src/bootstrap/upload-commit.ts';

const JOB = '7c4f3d3e-2f55-4d0b-9e7e-2f4a8c1b9d11';
const PROJECT = '7c4f3d3e-2f55-4d0b-9e7e-2f4a8c1b9d12';
const UPLOAD = '7c4f3d3e-2f55-4d0b-9e7e-2f4a8c1b9d13';
const enc = (s: string) => new TextEncoder().encode(s);
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
const sh = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  });

let root: string;
let origin: string;
let clone: string;

/** A zip part (nested folders, an exec-bit entry and a symlink) plus two loose-file parts. */
function partsOf(): { path: string; bytes: Uint8Array }[] {
  const zip = makeZip([
    ...EXAMPLE_GAME.filter((f) => f.path !== 'images/pig.png').map((f) => ({ name: f.path, data: f.bytes })),
    { name: 'levels/one/map.json', data: '{"w":3}', externalAttrs: (0o100755 << 16) >>> 0 },
    { name: 'link.png', data: 'images/cow.png', externalAttrs: (0o120777 << 16) >>> 0 },
  ]);
  return [
    { path: 'game.zip', bytes: zip },
    { path: 'images/pig.png', bytes: PNG() },
    { path: 'extra.css', bytes: enc('p { color: red }') },
  ];
}

/** The spec the server freezes at Start, built the same way from the reader's scans. */
async function specOf(parts: { path: string; bytes: Uint8Array }[]): Promise<BootstrapUpload> {
  const { summary } = await readGameUpload(parts);
  if (!summary) throw new Error('refused');
  const scans = await Promise.all(parts.map((p) => scanGamePart(p)));
  const files = summary.files.map((f) => {
    const i = scans.findIndex(
      (s) => s.ok && s.scan.files.some((x) => x.path === f.path && x.sha256 === f.sha256),
    );
    return { part: i + 1, path: f.path, size: f.size, sha256: f.sha256 };
  });
  return {
    uploadId: UPLOAD,
    game: null,
    ageBand: '6_8',
    parts: parts.map((p, i) => ({ n: i + 1, path: p.path, size: p.bytes.byteLength, sha256: sha(p.bytes) })),
    files,
  };
}

function payload(upload: BootstrapUpload, over: Partial<BootstrapStepPayload> = {}): BootstrapStepPayload {
  return {
    jobId: JOB,
    step: 'starter',
    attempt: 1,
    projectId: PROJECT,
    projectKey: 'GAME',
    projectName: 'Game',
    repository: { kind: 'local', name: 'game' },
    workingBranch: 'main',
    commitAs: { name: 'Pat', email: 'pat@example.com' },
    repoName: 'game',
    upload,
    ...over,
  } as BootstrapStepPayload;
}

function deps(served: { path: string; bytes: Uint8Array }[], over: Partial<BootstrapDeps> = {}) {
  const download = vi.fn(async (_u: string, n: number) =>
    Buffer.from(served[n - 1]?.bytes ?? new Uint8Array()),
  );
  const log = vi.fn();
  const d: BootstrapDeps = {
    repoRoot: () => root,
    createRepo: vi.fn(async () => ({ ok: true, remoteUrl: origin })),
    createLocalRepo: vi.fn(async () => ({ ok: true, remoteUrl: origin })),
    cloneRepo: vi.fn(async () => ({ ok: true })),
    ensureTools: vi.fn(async () => []),
    createStarter: vi.fn(async () => {
      throw new Error('no starter runs for a game');
    }),
    cloneOf: async () => clone,
    identify: () => [],
    downloadGameUploadPart: download,
    log,
    ...over,
  };
  return { d, download, log };
}

const objectCount = () => sh(clone, 'count-objects', '-v').match(/^count: (\d+)/m)?.[1];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'boot-game-'));
  origin = join(root, 'origin.git');
  clone = join(root, 'game');
  sh(root, 'init', '--bare', '-b', 'main', origin);
  sh(root, 'clone', origin, clone);
});

describe('putting the files of a game upload in place (first version)', () => {
  it('commits exactly the accepted files under game/ plus the README, byte for byte, every entry 100644', async () => {
    const parts = partsOf();
    const upload = await specOf(parts);
    const { d } = deps(parts);
    const ex = new BootstrapExecutor(d);
    const r = await ex.run(payload(upload));
    expect(r).toMatchObject({ ok: true, facts: { fileCount: upload.files.length } });
    const commit = r.ok ? (r.facts.sha as string) : '';
    const tree = sh(clone, 'ls-tree', '-r', '--full-tree', 'main').trim().split('\n');
    const byPath = new Map(
      tree.map((l) => {
        const [meta, path] = l.split('\t');
        return [path as string, (meta as string).split(' ')];
      }),
    );
    expect([...byPath.keys()].sort()).toEqual(
      ['README.md', ...upload.files.map((f) => `game/${f.path}`)].sort(),
    );
    for (const [, [mode, type]] of byPath) expect([mode, type]).toEqual(['100644', 'blob']);
    // the exec-bit entry is a plain file; the symlink was left out by the reader
    expect(byPath.get('game/levels/one/map.json')?.[0]).toBe('100644');
    expect(byPath.has('game/link.png')).toBe(false);
    // byte-identical blobs
    const originals = new Map([
      ...EXAMPLE_GAME.map((f) => [f.path, f.bytes] as const),
      ['extra.css', enc('p { color: red }')],
    ]);
    for (const [path, bytes] of originals) expect(byPath.get(`game/${path}`)?.[2], path).toBe(blobId(bytes));
    // one commit, no parent, with the trailer; the worktree is checked out by git
    expect(sh(clone, 'rev-list', '--parents', '-n', '1', commit).trim().split(' ')).toHaveLength(1);
    expect(sh(clone, 'log', '-1', '--format=%B', commit)).toContain(`Bootstrap-Job: ${JOB}`);
    expect(readdirSync(clone).sort()).toEqual(['.git', 'README.md', 'game']);
    // a re-run answers done with the same sha
    expect(await ex.run(payload(upload))).toMatchObject({ ok: true, facts: { sha: commit } });
    // the commit step only pushes it
    const pushed = await ex.run(payload(upload, { step: 'commit' }));
    expect(pushed).toMatchObject({ ok: true, facts: { sha: commit } });
    expect(sh(origin, 'rev-parse', 'refs/heads/main').trim()).toBe(commit);
  });

  it('refuses one changed byte in a loose part: nothing is written, nothing is pushed', async () => {
    const parts = partsOf();
    const upload = await specOf(parts);
    const served = parts.map((p) => ({ ...p, bytes: new Uint8Array(p.bytes) }));
    const loose = (served[2] as { bytes: Uint8Array }).bytes;
    loose[0] = (loose[0] ?? 0) ^ 1;
    const before = objectCount();
    const { d, log } = deps(served);
    const r = await new BootstrapExecutor(d).run(payload(upload));
    expect(r).toMatchObject({ ok: false, code: 'upload_changed' });
    expect(() => sh(clone, 'rev-parse', '--verify', 'refs/heads/main')).toThrow();
    expect(objectCount()).toBe(before);
    expect(log.mock.calls.flat().join('\n')).toMatch(/part-sha256 failed at 2/);
    expect(log.mock.calls.flat().join('\n')).not.toContain('extra.css');
    expect(sh(origin, 'for-each-ref').trim()).toBe('');
  });

  it('refuses a zip entry changed on the way even when the part digest matches: the per-file digest fails', async () => {
    const parts = partsOf();
    const upload = await specOf(parts);
    const changed = makeZip([
      ...EXAMPLE_GAME.filter((f) => f.path !== 'images/pig.png').map((f) => ({
        name: f.path,
        data: f.path === 'game.js' ? enc(`${new TextDecoder().decode(f.bytes)} `) : f.bytes,
      })),
      { name: 'levels/one/map.json', data: '{"w":3}' },
    ]);
    const served = [{ path: 'game.zip', bytes: changed }, parts[1], parts[2]] as typeof parts;
    const spec = {
      ...upload,
      parts: upload.parts.map((p) =>
        p.n === 1 ? { ...p, size: changed.byteLength, sha256: sha(changed) } : p,
      ),
    };
    const before = objectCount();
    const { d, log } = deps(served);
    const r = await new BootstrapExecutor(d).run(payload(spec));
    expect(r).toMatchObject({ ok: false, code: 'upload_changed' });
    expect(log.mock.calls.flat().join('\n')).toMatch(/check (size|sha256) failed/);
    expect(() => sh(clone, 'rev-parse', '--verify', 'refs/heads/main')).toThrow();
    expect(objectCount()).toBe(before);
  });

  it('refuses a size mismatch and a file the spec names that the part does not hold', async () => {
    const parts = partsOf();
    const upload = await specOf(parts);
    const bigger = {
      ...upload,
      parts: upload.parts.map((p) => (p.n === 3 ? { ...p, size: p.size + 1 } : p)),
    };
    expect(await new BootstrapExecutor(deps(parts).d).run(payload(bigger))).toMatchObject({
      ok: false,
      code: 'upload_changed',
    });
    const extra = {
      ...upload,
      files: [...upload.files, { part: 1, path: 'ghost.png', size: 1, sha256: 'a'.repeat(64) }],
    };
    expect(await new BootstrapExecutor(deps(parts).d).run(payload(extra))).toMatchObject({
      ok: false,
      code: 'upload_changed',
    });
    expect(() => sh(clone, 'rev-parse', '--verify', 'refs/heads/main')).toThrow();
  });

  it('answers upload_gone when the server no longer has the files', async () => {
    const parts = partsOf();
    const upload = await specOf(parts);
    const { d } = deps(parts, {
      downloadGameUploadPart: async () => {
        throw new UploadGoneError('gone');
      },
    });
    expect(await new BootstrapExecutor(d).run(payload(upload))).toMatchObject({
      ok: false,
      code: 'upload_gone',
    });
  });

  it('keeps a game in a private GitHub only: the repository is asked for as private, then the same commit is pushed', async () => {
    const parts = partsOf();
    const upload = await specOf(parts);
    const { d } = deps(parts);
    const ex = new BootstrapExecutor(d);
    const github = {
      repository: { kind: 'github', owner: 'pat', name: 'game' },
    } as Partial<BootstrapStepPayload>;
    expect(await ex.run(payload(upload, { ...github, step: 'repository' }))).toMatchObject({ ok: true });
    expect(d.createRepo).toHaveBeenCalledTimes(1);
    expect(d.createRepo).toHaveBeenCalledWith(expect.objectContaining({ visibility: 'private' }));
    expect(JSON.stringify(vi.mocked(d.createRepo).mock.calls)).not.toContain('public');
    const made = await ex.run(payload(upload, github));
    const commit = made.ok ? made.facts.sha : undefined;
    expect(await ex.run(payload(upload, { ...github, step: 'commit' }))).toMatchObject({
      ok: true,
      facts: { sha: commit },
    });
    expect(sh(origin, 'rev-parse', 'refs/heads/main').trim()).toBe(commit);
  });

  it('refuses a folder that already holds files or a branch without the job trailer', async () => {
    const parts = partsOf();
    const upload = await specOf(parts);
    sh(clone, 'commit', '--allow-empty', '-m', 'someone else', '--author', 'X <x@example.com>');
    const r = await new BootstrapExecutor(deps(parts).d).run(payload(upload));
    expect(r).toMatchObject({ ok: false, code: 'repo_not_empty' });
  });
});
