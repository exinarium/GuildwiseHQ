import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CI_READ_MAX_FILES } from '@aom/shared';
import { beforeAll, describe, expect, it } from 'vitest';
import { readCiSources } from '../src/git/ci-sources.ts';
import { cleanupTmp } from './helpers.ts';

cleanupTmp();

const sh = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Dev',
      GIT_AUTHOR_EMAIL: 'd@x.io',
      GIT_COMMITTER_NAME: 'Dev',
      GIT_COMMITTER_EMAIL: 'd@x.io',
    },
  }).trim();

let clone: string;
let emptyClone: string;
let tip: string;
const deps = () => ({
  findRepo: async (n: string) =>
    n === 'example.com/acme/toy'
      ? { localPath: clone }
      : n === 'example.com/acme/empty'
        ? { localPath: emptyClone }
        : undefined,
});
const ask = (over: Record<string, unknown> = {}) =>
  readCiSources(deps(), {
    type: 'repo.ci.read',
    requestId: '00000000-0000-4000-8000-000000000001',
    remoteUrlNormalized: 'example.com/acme/toy',
    branch: 'main',
    dirs: [{ path: '.github/workflows', extensions: ['.yml', '.yaml'] }],
    files: [],
    deadlineMs: 20_000,
    ...over,
  } as never);

beforeAll(() => {
  const root = mkdtempSync(join(tmpdir(), 'ci-sources-'));
  const origin = join(root, 'origin.git');
  mkdirSync(origin);
  sh(origin, 'init', '--bare', '-b', 'main');
  const seed = join(root, 'seed');
  mkdirSync(seed);
  sh(seed, 'init', '-b', 'main');
  writeFileSync(join(seed, 'README.md'), 'hi');
  sh(seed, 'add', '.');
  sh(seed, 'commit', '-m', 'first');
  sh(seed, 'remote', 'add', 'origin', origin);
  sh(seed, 'push', 'origin', 'main');
  clone = join(root, 'clone');
  sh(root, 'clone', origin, clone);
  emptyClone = join(root, 'empty');
  sh(root, 'clone', origin, emptyClone);
  // pushed after the clones were made: only the fetch finds the workflows
  const wf = join(seed, '.github', 'workflows');
  mkdirSync(wf, { recursive: true });
  writeFileSync(join(wf, 'ci.yml'), 'on: push\njobs:\n  a:\n    steps:\n      - run: echo hi\n');
  writeFileSync(join(wf, 'b.yaml'), 'on: push\n');
  writeFileSync(join(wf, 'notes.txt'), 'not a workflow');
  writeFileSync(join(wf, 'big.yml'), `# ${'x'.repeat(300_000)}\n`);
  writeFileSync(join(wf, 'bin.yml'), Buffer.from([0x6f, 0x6e, 0x00, 0xff, 0xfe]));
  symlinkSync('ci.yml', join(wf, 'link.yml'));
  mkdirSync(join(wf, 'nested'));
  writeFileSync(join(wf, 'nested', 'deep.yml'), 'on: push\n');
  sh(seed, 'add', '.');
  sh(seed, 'commit', '-m', 'workflows');
  sh(seed, 'push', 'origin', 'main');
  tip = sh(seed, 'rev-parse', 'HEAD');
  // a branch with more workflow files than one read takes
  sh(seed, 'checkout', '-q', '-b', 'many');
  for (let i = 0; i < 42; i++) writeFileSync(join(wf, `w${String(i).padStart(2, '0')}.yml`), 'on: push\n');
  sh(seed, 'add', '.');
  sh(seed, 'commit', '-m', 'many workflows');
  sh(seed, 'push', 'origin', 'many');
  // the working tree of the clone has a different, uncommitted file: it is never read
  mkdirSync(join(clone, '.github', 'workflows'), { recursive: true });
  writeFileSync(join(clone, '.github', 'workflows', 'local.yml'), 'on: push\n');
});

describe('readCiSources', () => {
  it('reads the workflow files at origin/<branch>, not the working tree', async () => {
    const r = await ask();
    expect(r.ok).toBe(true);
    expect(r.sha).toBe(tip);
    expect(r.files?.map((f) => f.path)).toEqual(['.github/workflows/b.yaml', '.github/workflows/ci.yml']);
    expect(r.files?.[1]?.text).toContain('run: echo hi');
    expect(r.skipped).toEqual(
      expect.arrayContaining([
        { path: '.github/workflows/link.yml', reason: 'symlink' },
        { path: '.github/workflows/big.yml', reason: 'too_large' },
        { path: '.github/workflows/bin.yml', reason: 'binary' },
      ]),
    );
    // not recursive, and other extensions are ignored
    expect(JSON.stringify(r)).not.toContain('deep.yml');
    expect(JSON.stringify(r)).not.toContain('notes.txt');
    expect(JSON.stringify(r)).not.toContain('local.yml');
  });

  it('stops at the file limit and lists the rest as limit', async () => {
    const r = await ask({ branch: 'many' });
    expect(r.ok).toBe(true);
    expect(r.files).toHaveLength(CI_READ_MAX_FILES);
    const limited = r.skipped?.filter((s) => s.reason === 'limit') ?? [];
    expect(limited.length).toBeGreaterThan(0);
    // every readable file is either read or listed, never dropped
    expect((r.files?.length ?? 0) + limited.length).toBe(42 + 2);
  });

  it('a missing folder is an empty list, not an error', async () => {
    const r = await ask({ dirs: [{ path: 'ci/none', extensions: ['.yml'] }] });
    expect(r).toMatchObject({ ok: true, files: [], skipped: [] });
  });

  it('exact files are read too', async () => {
    const r = await ask({ dirs: [], files: ['README.md', 'missing.yml'] });
    expect(r.files).toEqual([{ path: 'README.md', text: 'hi' }]);
  });

  it('refuses an unsafe branch, an unknown branch and a missing clone', async () => {
    expect(await ask({ branch: '--upload-pack=x' })).toMatchObject({ ok: false, error: 'no_branch' });
    expect(await ask({ branch: 'nope' })).toMatchObject({ ok: false });
    expect(await ask({ remoteUrlNormalized: 'example.com/acme/other' })).toMatchObject({
      ok: false,
      error: 'no_clone',
    });
  });

  it('a clone fetched for the first time also finds the new commit', async () => {
    const r = await ask({ remoteUrlNormalized: 'example.com/acme/empty' });
    expect(r.sha).toBe(tip);
  });
});
