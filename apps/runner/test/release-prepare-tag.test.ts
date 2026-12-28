import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ReleasePreparePayload } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { git } from '../src/git/git.ts';
import { type PrepareExec, prepareRelease } from '../src/signing/release-prepare.ts';
import { cleanupTmp, makeRepo, sh, type TestRepo, tmp } from './helpers.ts';

cleanupTmp();

/** The stub package step: writes manifest.json with the commit of the source it runs in (`WRONG` lies about it). */
const STUB = (lie: string) => `#!/usr/bin/env bash
set -e
cd "$(dirname "$0")/.."
OUT=""
while [ $# -gt 0 ]; do case "$1" in --out) OUT="$2"; shift 2;; *) shift;; esac; done
mkdir -p "$OUT"
SRC="${lie || '$(git rev-parse HEAD)'}"
printf '{"version":"1.2.3","source":{"commit":"%s"}}' "$SRC" > "$OUT/manifest.json"
`;

function addRunnerSource(x: TestRepo, lie = '') {
  mkdirSync(join(x.clone, 'scripts'), { recursive: true });
  mkdirSync(join(x.clone, 'apps', 'runner', 'src'), { recursive: true });
  writeFileSync(join(x.clone, 'scripts', 'package-runner.sh'), STUB(lie));
  chmodSync(join(x.clone, 'scripts', 'package-runner.sh'), 0o755);
  writeFileSync(
    join(x.clone, 'apps', 'runner', 'src', 'version.ts'),
    "export const RUNNER_VERSION = '1.2.3';\n",
  );
  sh(x.clone, 'git', ['add', '-A']);
  sh(x.clone, 'git', ['commit', '-m', 'runner source']);
  sh(x.clone, 'git', ['push', 'origin', 'main']);
  return sh(x.clone, 'git', ['rev-parse', 'HEAD']);
}

/** X (core, with the runner source at sha1) and D (cloud) holding X at `core`, pinned to sha1 and tagged v1.2.3. */
function fixture(lie = '') {
  const x = makeRepo();
  const sha1 = addRunnerSource(x, lie);
  const d = makeRepo();
  sh(d.clone, 'git', ['-c', 'protocol.file.allow=always', 'submodule', 'add', x.origin, 'core']);
  sh(d.clone, 'git', ['commit', '-m', 'add core']);
  sh(d.clone, 'git', ['push', 'origin', 'main']);
  sh(d.clone, 'git', ['tag', 'v1.2.3']);
  sh(d.clone, 'git', ['push', 'origin', 'v1.2.3']);
  const tagCommit = sh(d.clone, 'git', ['rev-parse', 'HEAD']);
  // then both repositories move on: neither HEAD is the tag any more
  writeFileSync(join(x.clone, 'later.txt'), 'later\n');
  sh(x.clone, 'git', ['add', '-A']);
  sh(x.clone, 'git', ['commit', '-m', 'later']);
  sh(x.clone, 'git', ['push', 'origin', 'main']);
  const sha2 = sh(x.clone, 'git', ['rev-parse', 'HEAD']);
  sh(d.clone, 'git', ['update-index', '--cacheinfo', `160000,${sha2},core`]);
  sh(d.clone, 'git', ['commit', '-m', 'pin core later']);
  sh(d.clone, 'git', ['push', 'origin', 'main']);
  return { x, d, sha1, sha2, tagCommit };
}

const payload = (over: Partial<ReleasePreparePayload>): ReleasePreparePayload =>
  ({
    releaseId: '11111111-1111-4111-8111-111111111111',
    targetId: '22222222-2222-4222-8222-222222222222',
    targetName: 'uat',
    projectName: 'Cloud',
    version: '1.2.3',
    repoId: '33333333-3333-4333-8333-333333333333',
    commit: 'a'.repeat(40),
    keyId: '0403EF6CE164E7D8',
    publicKey: `RW${'A'.repeat(54)}`,
    artefact: 'release/uat/manifest.json',
    ...over,
  }) as ReleasePreparePayload;

const run = (
  d: TestRepo,
  x: TestRepo,
  p: ReleasePreparePayload,
  exec?: PrepareExec,
): ReturnType<typeof prepareRelease> =>
  prepareRelease({
    payload: p,
    repoPath: d.clone,
    workRoot: join(tmp(), 'release-prep'),
    git: (cwd, args) => git(cwd, args, { timeoutMs: 60_000 }),
    findRepo: async (n) => (n === x.remoteNormalized ? { localPath: x.clone } : undefined),
    ...(exec ? { exec } : {}),
  });

describe('release.prepare at a tag', () => {
  it('packages the core submodule at the commit the tag pins, not the current one', async () => {
    const { x, d, sha1, sha2, tagCommit } = fixture();
    expect(sha1).not.toBe(sha2);
    const r = await run(d, x, payload({ tag: 'v1.2.3', tagCommit, commit: tagCommit }));
    const manifest = JSON.parse(readFileSync(r.artefactPath, 'utf8')) as { source: { commit: string } };
    expect(manifest.source.commit).toBe(sha1);
    expect(r.sourceCommit).toBe(sha1);
    expect(existsSync(join(r.artefactPath, '..', '..', '..', 'core', 'later.txt'))).toBe(false);
  });

  it('refuses a tag that was moved after the release', async () => {
    const { x, d } = fixture();
    const moved = sh(d.clone, 'git', ['rev-parse', 'HEAD']);
    await expect(run(d, x, payload({ tag: 'v1.2.3', tagCommit: moved, commit: moved }))).rejects.toThrow(
      /the tag v1\.2\.3 points at [0-9a-f]{40}, not the released commit .*moved/,
    );
  });

  it('fetches a tag this clone does not have yet', async () => {
    const { x, d, sha1, tagCommit } = fixture();
    sh(d.clone, 'git', ['tag', '-d', 'v1.2.3']);
    const r = await run(d, x, payload({ tag: 'v1.2.3', tagCommit, commit: tagCommit }));
    expect(r.sourceCommit).toBe(sha1);
  });

  it('refuses a manifest whose source commit differs from the checked-out runner source', async () => {
    const { x, d, tagCommit } = fixture('f'.repeat(40));
    await expect(run(d, x, payload({ tag: 'v1.2.3', tagCommit, commit: tagCommit }))).rejects.toThrow(
      /the package step reports source f{40}, but the source of the Guildwise app is at [0-9a-f]{40}/,
    );
  });

  it('a release with no tag keeps packaging its commit, and a repository without a runner is refused', async () => {
    const { x, d } = fixture();
    const head = sh(d.clone, 'git', ['rev-parse', 'HEAD']);
    const r = await run(d, x, payload({ commit: head }));
    expect(r.sourceCommit).toMatch(/^[0-9a-f]{40}$/);
    const plain = makeRepo();
    const c = sh(plain.clone, 'git', ['rev-parse', 'HEAD']);
    await expect(run(plain, x, payload({ commit: c }))).rejects.toThrow(/no scripts\/package-runner\.sh/);
  });
});
