import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { probeCommit, readPins } from '../src/delivery/commit-probe.ts';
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

let host: string;
let pinned: string;
let withPin: string;
let withoutModules: string;
let plain: string;

const ask = (sha: string, submodules: boolean) =>
  probeCommit(
    { findRepo: async (n: string) => (n === 'example.com/acme/host' ? { localPath: host } : undefined) },
    {
      type: 'repo.commit.probe',
      requestId: '00000000-0000-4000-8000-000000000002',
      remoteUrlNormalized: 'example.com/acme/host',
      branch: null,
      sha,
      submodules,
      deadlineMs: 20_000,
    } as never,
  );

beforeAll(() => {
  const root = mkdtempSync(join(tmpdir(), 'probe-pins-'));
  host = join(root, 'host');
  mkdirSync(host);
  sh(host, 'init', '-b', 'main');
  sh(host, 'remote', 'add', 'origin', 'https://example.com/acme/host.git');
  writeFileSync(join(host, 'a.txt'), 'one');
  sh(host, 'add', '.');
  sh(host, 'commit', '-m', 'first');
  plain = sh(host, 'rev-parse', 'HEAD');
  pinned = 'c'.repeat(40);
  // a gitlink written straight into the index, with a relative url in .gitmodules (resolved against origin)
  writeFileSync(join(host, '.gitmodules'), '[submodule "core"]\n\tpath = core\n\turl = ../core.git\n');
  sh(host, 'add', '.gitmodules');
  sh(host, 'update-index', '--add', '--cacheinfo', `160000,${pinned},core`);
  // a second gitlink that .gitmodules does not declare: left out
  sh(host, 'update-index', '--add', '--cacheinfo', `160000,${'d'.repeat(40)},stray`);
  sh(host, 'commit', '-m', 'pin core');
  withPin = sh(host, 'rev-parse', 'HEAD');
  sh(host, 'rm', '-q', '--cached', '.gitmodules');
  sh(host, 'commit', '-m', 'drop .gitmodules');
  withoutModules = sh(host, 'rev-parse', 'HEAD');
});

describe('repo.commit.probe with submodules', () => {
  it('answers the commit each declared submodule pins, with its normalized url', async () => {
    const r = await ask(withPin, true);
    expect(r.ok).toBe(true);
    expect(r.sha).toBe(withPin);
    expect(r.submodules).toEqual([
      { path: 'core', remoteUrlNormalized: 'example.com/acme/core', commit: pinned },
    ]);
  });

  it('a commit without submodules, or without .gitmodules, answers an empty list', async () => {
    expect((await ask(plain, true)).submodules).toEqual([]);
    expect((await ask(withoutModules, true)).submodules).toEqual([]);
  });

  it('without the flag the answer has no submodules (version 1 unchanged)', async () => {
    const r = await ask(withPin, false);
    expect(r.ok).toBe(true);
    expect(r.submodules).toBeUndefined();
  });

  it('a tree that cannot be read is no answer, never an empty list', async () => {
    expect(await readPins(host, 'e'.repeat(40))).toBeNull();
  });
});
