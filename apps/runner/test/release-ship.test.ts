import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { CommandPayloadSchemas, type ReleaseShipPayload } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { setGitAfterHook } from '../src/git/git.ts';
import { deleteKeptReleaseRef, shipReleaseCommit } from '../src/git/release-ship.ts';
import { cleanupTmp, makeRepo, sh, tmp } from './helpers.ts';

cleanupTmp();

const rule = {
  name: 'runner',
  paths: ['apps/runner/**'],
  versionFile: 'apps/runner/src/version.ts',
  pattern: "RUNNER_VERSION = '(.*)'",
  level: 'patch' as const,
  approvedTo: '0.1.63',
};
const file = (v: string) => `export const RUNNER_VERSION = '${v}';\n`;
const CHANGELOG = `# Changelog

## [Unreleased]

Hand written intro.

### Added

- One.
- Two.

## [1.3.0] - 2026-10-20

Runner 0.1.62 (unchanged).

### Added

- Old.
`;

const payload = (over: Partial<ReleaseShipPayload> = {}): ReleaseShipPayload => ({
  shipId: '019e3f6a-7b1c-7a2d-8c3e-0123456789d1',
  projectId: '019e3f6a-7b1c-7a2d-8c3e-0123456789d2',
  repoId: '019e3f6a-7b1c-7a2d-8c3e-0123456789a1',
  remoteUrlNormalized: 'unused',
  projectName: 'Toy',
  workingBranch: 'develop',
  version: '1.4.0',
  tag: 'v1.4.0',
  date: '2026-11-01',
  lastTag: 'v1.3.0',
  components: [rule],
  commitAs: { name: 'Release Owner', email: 'owner@example.test' },
  ...over,
});

function commit(clone: string, path: string, text: string, message: string) {
  mkdirSync(dirname(join(clone, path)), { recursive: true });
  writeFileSync(join(clone, path), text);
  sh(clone, 'git', ['add', '-A']);
  sh(clone, 'git', ['commit', '-m', message]);
}

/** main with the release v1.3.0, then develop pushed with (by default) a change under apps/runner/. */
function setup(
  opts: {
    runnerChange?: boolean;
    dco?: boolean;
    handBump?: boolean;
    /** The version file at v1.3.0 (default: `file('0.1.62')`). */
    versionText?: string;
    /** Extra files committed on develop (a formatter config). */
    extra?: Record<string, string>;
  } = {},
) {
  const repo = makeRepo();
  commit(repo.clone, 'apps/runner/src/version.ts', opts.versionText ?? file('0.1.62'), 'feat: runner');
  commit(repo.clone, 'CHANGELOG.md', CHANGELOG.replace('Hand written intro.\n\n', ''), 'docs: changelog');
  sh(repo.clone, 'git', ['tag', '-a', 'v1.3.0', '-m', 'Guildwise HQ 1.3.0']);
  sh(repo.clone, 'git', ['push', 'origin', 'main', '--tags']);
  sh(repo.clone, 'git', ['checkout', '-b', 'develop']);
  if (opts.dco)
    commit(repo.clone, 'CONTRIBUTING.md', '## DCO\n\nSign off: Signed-off-by: you\n', 'docs: dco');
  if (opts.runnerChange ?? true) commit(repo.clone, 'apps/runner/src/other.ts', 'x', 'fix(runner): other');
  if (opts.handBump) commit(repo.clone, 'apps/runner/src/version.ts', file('0.1.63'), 'chore: bump');
  for (const [path, text] of Object.entries(opts.extra ?? {}))
    commit(repo.clone, path, text, `chore: ${path}`);
  commit(repo.clone, 'CHANGELOG.md', CHANGELOG, 'docs: unreleased');
  sh(repo.clone, 'git', ['push', '-u', 'origin', 'develop']);
  return { repo, integrationDir: tmp('aom-integration-') };
}

const originShow = (origin: string, path: string) => sh(origin, 'git', ['show', `develop:${path}`]);
const commitsOn = (origin: string) => Number(sh(origin, 'git', ['rev-list', '--count', 'develop']));
const refs = (dir: string) => sh(dir, 'git', ['for-each-ref', '--format=%(refname) %(objectname)']);

const ship = (
  s: ReturnType<typeof setup>,
  over: Partial<ReleaseShipPayload> = {},
  extra: Partial<Parameters<typeof shipReleaseCommit>[0]> = {},
) =>
  shipReleaseCommit({
    payload: payload({ remoteUrlNormalized: s.repo.remoteNormalized, ...over }),
    repoPath: s.repo.clone,
    integrationDir: s.integrationDir,
    ...extra,
  });

/** The blob at origin's develop, byte-exact (`sh` trims). */
const originBlob = (origin: string, path: string) =>
  execFileSync('git', ['cat-file', 'blob', `develop:${path}`], { cwd: origin, encoding: 'utf8' });

describe('release.ship', () => {
  it('makes one release commit on the working branch: changelog, bumped runner, identity, sign-off', async () => {
    const s = setup({ dco: true });
    const before = commitsOn(s.repo.origin);
    const old = sh(s.repo.origin, 'git', ['rev-parse', 'develop']);
    const r = await ship(s);
    expect(r.ok).toBe(true);
    expect(r.step).toBe('push');
    expect(r.signedOff).toBe(true);
    expect(r.signOffReason).toBe('CONTRIBUTING.md');
    expect(commitsOn(s.repo.origin)).toBe(before + 1);
    const log = sh(s.repo.origin, 'git', ['log', '-1', '--format=%H%n%an <%ae>%n%B', 'develop']);
    expect(log).toContain(r.commit);
    expect(log).toContain('Release Owner <owner@example.test>');
    expect(log).toContain('chore(release): 1.4.0');
    expect(log).toContain('Signed-off-by: Release Owner <owner@example.test>');
    // a fast-forward: the old tip is an ancestor
    sh(s.repo.origin, 'git', ['merge-base', '--is-ancestor', old, 'develop']);
    const md = originShow(s.repo.origin, 'CHANGELOG.md');
    expect(md).toContain(
      '## [Unreleased]\n\n## [1.4.0] - 2026-11-01\n\nRunner 0.1.63. Hand written intro.\n\n### Added\n\n- One.\n- Two.',
    );
    expect(md).toContain('## [1.3.0] - 2026-10-20');
    expect(originShow(s.repo.origin, 'apps/runner/src/version.ts')).toContain("'0.1.63'");
    expect(r.components).toEqual([
      { name: 'runner', state: 'bump', from: '0.1.62', to: '0.1.63', changedCount: 1 },
    ]);
    expect(r.section).toContain('## [1.4.0] - 2026-11-01');
    // the kept ref is gone and nothing was tagged
    expect(refs(s.repo.clone)).not.toContain('refs/guildwise/release');
    expect(sh(s.repo.origin, 'git', ['tag', '--list'])).toBe('v1.3.0');
  });

  it('leaves the runner version alone and says "(unchanged)" when nothing under apps/runner changed', async () => {
    const s = setup({ runnerChange: false });
    const r = await ship(s);
    expect(r.ok).toBe(true);
    expect(originShow(s.repo.origin, 'apps/runner/src/version.ts')).toContain("'0.1.62'");
    expect(originShow(s.repo.origin, 'CHANGELOG.md')).toContain(
      'Runner 0.1.62 (unchanged). Hand written intro.',
    );
    expect(r.components[0]?.state).toBe('unchanged');
    expect(sh(s.repo.origin, 'git', ['show', '--stat', '--format=', 'develop']).split('\n').length).toBe(2);
  });

  it('does not bump a version that was raised by hand since the tag', async () => {
    const s = setup({ handBump: true });
    const r = await ship(s);
    expect(r.ok).toBe(true);
    expect(r.components[0]?.state).toBe('already_set');
    expect(originShow(s.repo.origin, 'CHANGELOG.md')).toContain('Runner 0.1.63. Hand written intro.');
    expect(sh(s.repo.origin, 'git', ['show', '--name-only', '--format=', 'develop'])).toBe('CHANGELOG.md');
  });

  it('adds no sign-off when the repository does not ask for one', async () => {
    const s = setup();
    const r = await ship(s);
    expect(r.ok).toBe(true);
    expect(r.signedOff).toBe(false);
    expect(sh(s.repo.origin, 'git', ['log', '-1', '--format=%B', 'develop'])).not.toContain('Signed-off-by');
  });

  it('sign-off setting on: exactly one trailer equal to the author identity, without any DCO file', async () => {
    const s = setup();
    const r = await ship(s, { postAs: { repos: [], signOff: [s.repo.remoteNormalized] } });
    expect(r.ok).toBe(true);
    expect(r.signedOff).toBe(true);
    const log = sh(s.repo.origin, 'git', ['log', '-1', '--format=%an <%ae>%n%B', 'develop']);
    const author = log.split('\n')[0];
    expect(author).toBe('Release Owner <owner@example.test>');
    const trailers = log.split('\n').filter((l) => l.startsWith('Signed-off-by:'));
    expect(trailers).toEqual([`Signed-off-by: ${author}`]);
  });

  it('sign-off setting off for the repository (project on, repository off: not in the plan) stays as today', async () => {
    const s = setup();
    const r = await ship(s, { postAs: { repos: [], signOff: ['example.test/other/repo'] } });
    expect(r.signedOff).toBe(false);
    expect(sh(s.repo.origin, 'git', ['log', '-1', '--format=%B', 'develop'])).not.toContain('Signed-off-by');
  });

  it('setting off keeps the detection: a DCO repository is still signed once', async () => {
    const s = setup({ dco: true });
    const r = await ship(s, { postAs: { repos: [], signOff: [] } });
    expect(r.signedOff).toBe(true);
    const body = sh(s.repo.origin, 'git', ['log', '-1', '--format=%B', 'develop']);
    expect(body.match(/Signed-off-by:/g)).toHaveLength(1);
  });

  it('is a no-op the second time: alreadyDone, still one release commit', async () => {
    const s = setup();
    const first = await ship(s);
    const count = commitsOn(s.repo.origin);
    const again = await ship(s);
    expect(again.ok).toBe(true);
    expect(again.alreadyDone).toBe(true);
    expect(again.commit).toBe(first.commit);
    expect(again.section).toContain('## [1.4.0]');
    expect(commitsOn(s.repo.origin)).toBe(count);
  });

  it("a rejected push fails with git's message at the push step; Retry pushes the same commit", async () => {
    const s = setup();
    const hook = join(s.repo.origin, 'hooks', 'pre-receive');
    writeFileSync(hook, '#!/bin/sh\necho "policy says no" >&2\nexit 1\n');
    chmodSync(hook, 0o755);
    const old = sh(s.repo.origin, 'git', ['rev-parse', 'develop']);
    const failed = await ship(s);
    expect(failed.ok).toBe(false);
    expect(failed.step).toBe('push');
    expect(failed.error).toContain('policy says no');
    expect(sh(s.repo.origin, 'git', ['rev-parse', 'develop'])).toBe(old);
    expect(refs(s.repo.clone)).toContain('refs/guildwise/release/1.4.0');
    rmSync(hook);
    const retried = await ship(s);
    expect(retried.ok).toBe(true);
    expect(retried.resumed).toBe(true);
    expect(retried.commit).toBe(failed.commit);
    expect(sh(s.repo.origin, 'git', ['rev-list', '--count', `${old}..develop`])).toBe('1');
    expect(refs(s.repo.clone)).not.toContain('refs/guildwise/release/1.4.0');
  });

  it('makes the commit again when the branch moved after a failed push', async () => {
    const s = setup();
    const hook = join(s.repo.origin, 'hooks', 'pre-receive');
    writeFileSync(hook, '#!/bin/sh\necho "no" >&2\nexit 1\n');
    chmodSync(hook, 0o755);
    const failed = await ship(s);
    expect(failed.ok).toBe(false);
    rmSync(hook);
    // someone pushes to develop meanwhile
    const other = tmp('aom-other-');
    sh(other, 'git', ['clone', '-b', 'develop', s.repo.origin, 'c']);
    commit(join(other, 'c'), 'late.txt', 'late', 'fix: late');
    sh(join(other, 'c'), 'git', ['push', 'origin', 'develop']);
    const retried = await ship(s);
    expect(retried.ok).toBe(true);
    expect(retried.resumed).toBeFalsy();
    expect(retried.commit).not.toBe(failed.commit);
    expect(retried.notices.join(' ')).toContain('moved');
    expect(originShow(s.repo.origin, 'late.txt')).toBe('late');
  });

  it('fails at the components step when the version file is missing', async () => {
    const s = setup();
    const r = await ship(s, { components: [{ ...rule, versionFile: 'apps/runner/src/nope.ts' }] });
    expect(r.ok).toBe(false);
    expect(r.step).toBe('components');
    expect(commitsOn(s.repo.origin)).toBe(
      Number(sh(s.repo.clone, 'git', ['rev-list', '--count', 'develop'])),
    );
    expect(originShow(s.repo.origin, 'CHANGELOG.md')).toContain('## [Unreleased]\n\nHand written intro.');
  });

  it('fails at the components step when the pattern is not found', async () => {
    const s = setup();
    const r = await ship(s, { components: [{ ...rule, pattern: 'NOT_THERE = (.*)' }] });
    expect(r.ok).toBe(false);
    expect(r.step).toBe('components');
  });

  it('refuses when the tag exists already', async () => {
    const s = setup();
    sh(s.repo.clone, 'git', ['tag', '-a', 'v1.4.0', '-m', 'x', 'main']);
    sh(s.repo.clone, 'git', ['push', 'origin', 'v1.4.0']);
    const r = await ship(s);
    expect(r.ok).toBe(false);
    expect(r.step).toBe('prepare');
    expect(r.error).toContain('v1.4.0 already exists');
  });

  it('is not refused by a tag that exists only in the clone (only origin decides)', async () => {
    const s = setup();
    // a forged release tag in the shared clone, never pushed
    sh(s.repo.clone, 'git', ['tag', 'v1.4.0', 'main']);
    const r = await ship(s);
    expect(r.error ?? '').not.toContain('already exists');
    expect(r.ok).toBe(true);
    expect(r.step).toBe('push');
  });

  it('names the repository, the tag and the reason when origin cannot list its tags', async () => {
    const s = setup();
    setGitAfterHook((args, _cwd, res) => {
      if (args.includes('ls-remote') && args.includes('--tags')) {
        res.exitCode = 128;
        res.stdout = '';
        res.stderr = 'fatal: unable to access origin: Could not resolve host';
      }
    });
    const r = await ship(s).finally(() => setGitAfterHook(null));
    expect(r.ok).toBe(false);
    expect(r.error).toContain('Could not resolve host');
    expect(r.error).toMatch(/origin of toy for refs\/tags\/v1\.4\.0: .+/);
  });

  it('fails at the changelog step without an Unreleased section', async () => {
    const s = setup();
    commit(s.repo.clone, 'CHANGELOG.md', '# Changelog\n\n## [1.3.0] - 2026-10-20\n', 'docs: no unreleased');
    sh(s.repo.clone, 'git', ['push', 'origin', 'develop']);
    const r = await ship(s);
    expect(r.ok).toBe(false);
    expect(r.step).toBe('changelog');
    expect(r.error).toContain('no ## [Unreleased]');
  });

  it('writes a new CHANGELOG.md from the notes when the repository has none', async () => {
    const repo = makeRepo();
    sh(repo.clone, 'git', ['checkout', '-b', 'develop']);
    commit(repo.clone, 'a.txt', 'a', 'feat: a');
    sh(repo.clone, 'git', ['push', '-u', 'origin', 'develop']);
    const integrationDir = tmp('aom-integration-');
    const base = payload({
      remoteUrlNormalized: repo.remoteNormalized,
      lastTag: null,
      components: [],
      version: '0.1.0',
      tag: 'v0.1.0',
    });
    const without = await shipReleaseCommit({ payload: base, repoPath: repo.clone, integrationDir });
    expect(without.ok).toBe(false);
    expect(without.step).toBe('changelog');
    const r = await shipReleaseCommit({
      payload: { ...base, notes: '- feat: a' },
      repoPath: repo.clone,
      integrationDir,
    });
    expect(r.ok).toBe(true);
    const md = originShow(repo.origin, 'CHANGELOG.md');
    expect(md).toContain('## [Unreleased]');
    expect(md).toContain('## [0.1.0] - 2026-11-01\n\n### Changed\n\n- feat: a');
  });
});

describe('release ship recovery', () => {
  it('a re-run after a lost runner whose push went through: alreadyDone, no second commit or tag, kept ref gone', async () => {
    const s = setup();
    const first = await ship(s);
    expect(first.ok).toBe(true);
    const count = commitsOn(s.repo.origin);
    // the runner was lost after the push but before it removed the kept ref
    sh(s.repo.clone, 'git', ['update-ref', 'refs/guildwise/release/1.4.0', first.commit as string]);
    const again = await ship(s);
    expect(again.ok).toBe(true);
    expect(again.alreadyDone).toBe(true);
    expect(again.commit).toBe(first.commit);
    expect(commitsOn(s.repo.origin)).toBe(count);
    expect(sh(s.repo.origin, 'git', ['tag', '--list'])).toBe('v1.3.0');
    expect(refs(s.repo.clone)).not.toContain('refs/guildwise/release');
  });
});

describe('release.ref_cleanup', () => {
  it('deletes the kept ref of a dismissed release', async () => {
    const s = setup();
    const head = sh(s.repo.clone, 'git', ['rev-parse', 'HEAD']);
    sh(s.repo.clone, 'git', ['update-ref', 'refs/guildwise/release/1.4.0', head]);
    expect(refs(s.repo.clone)).toContain('refs/guildwise/release/1.4.0');
    expect(await deleteKeptReleaseRef(s.repo.clone, '1.4.0')).toEqual({ ok: true, deleted: true });
    expect(refs(s.repo.clone)).not.toContain('refs/guildwise/release');
  });

  it('is a success without a change when the ref is already gone', async () => {
    const s = setup();
    expect(await deleteKeptReleaseRef(s.repo.clone, '1.4.0')).toEqual({ ok: true, deleted: false });
  });

  it('touches only the kept ref of that version, never another ref', async () => {
    const s = setup();
    const head = sh(s.repo.clone, 'git', ['rev-parse', 'HEAD']);
    sh(s.repo.clone, 'git', ['update-ref', 'refs/guildwise/release/1.5.0', head]);
    const before = refs(s.repo.clone);
    for (const v of ['1.4.0/../../heads/develop', '../heads/develop', '1.4.0/x', '']) {
      const r = await deleteKeptReleaseRef(s.repo.clone, v);
      expect(r.ok).toBe(false);
      expect(r.deleted).toBe(false);
      expect(r.error).toContain('refusing unsafe ref');
    }
    expect(await deleteKeptReleaseRef(s.repo.clone, '1.4.0')).toEqual({ ok: true, deleted: false });
    expect(refs(s.repo.clone)).toBe(before);
    expect(refs(s.repo.clone)).toContain('refs/heads/develop');
  });

  it('the payload carries a release version only', () => {
    const base = {
      shipId: '019e3f6a-7b1c-7a2d-8c3e-0123456789d1',
      repoId: '019e3f6a-7b1c-7a2d-8c3e-0123456789a1',
      remoteUrlNormalized: 'github.com/acme/toy',
    };
    const schema = CommandPayloadSchemas['release.ref_cleanup'];
    expect(schema.safeParse({ ...base, version: '1.4.0' }).success).toBe(true);
    expect(schema.safeParse({ ...base, version: '1.4.0/../../heads/develop' }).success).toBe(false);
    expect(schema.safeParse({ ...base, version: 'develop' }).success).toBe(false);
  });
});

/**
 * A fake biome in the clone's node_modules/.bin: logs its arguments; with --write it adds a missing final newline to
 * every ./file argument; the verify run prints and exits as `<clone>/verify.sh` says (exit 0 when absent).
 */
function fakeBiome(clone: string) {
  const bin = join(clone, 'node_modules', '.bin', 'biome');
  mkdirSync(dirname(bin), { recursive: true });
  writeFileSync(
    bin,
    `#!/bin/sh
echo "$PWD|$*" >> "${join(clone, 'biome.log')}"
case " $* " in
  *" --write "*)
    for a in "$@"; do
      case "$a" in ./*) [ -n "$(tail -c1 "$a")" ] && printf '\\n' >> "$a" ;; esac
    done
    exit 0 ;;
esac
[ -f "${join(clone, 'verify.sh')}" ] && exec sh "${join(clone, 'verify.sh')}"
exit 0
`,
  );
  chmodSync(bin, 0o755);
  return { log: () => readFileSync(join(clone, 'biome.log'), 'utf8').trim().split('\n') };
}

const realExec = async (cmd: string, args: string[], o: { cwd: string }) => {
  try {
    const stdout = execFileSync(cmd, args, { cwd: o.cwd, encoding: 'utf8', stdio: 'pipe' });
    return { exitCode: 0, stdout, stderr: '', timedOut: false };
  } catch (err) {
    const e = err as { status?: number; stdout?: string; stderr?: string };
    return { exitCode: e.status ?? 1, stdout: e.stdout ?? '', stderr: e.stderr ?? '', timedOut: false };
  }
};

describe('release.ship byte-exact files', () => {
  it('keeps the final newline of the version file: only the version differs; the CHANGELOG ends with one newline', async () => {
    const s = setup();
    const r = await ship(s);
    expect(r.ok).toBe(true);
    expect(originBlob(s.repo.origin, 'apps/runner/src/version.ts')).toBe(file('0.1.63'));
    const md = originBlob(s.repo.origin, 'CHANGELOG.md');
    expect(md.endsWith('- Old.\n')).toBe(true);
    expect(md.endsWith('\n\n')).toBe(false);
    expect(r.notices).toContain(
      'Format check skipped: the repository has no biome or prettier configuration.',
    );
  });

  it('keeps CRLF and adds no newline to a version file without one (no formatter)', async () => {
    const s = setup({ versionText: "// head\r\nexport const RUNNER_VERSION = '0.1.62';\r\n" });
    const r = await ship(s);
    expect(r.ok).toBe(true);
    expect(originBlob(s.repo.origin, 'apps/runner/src/version.ts')).toBe(
      "// head\r\nexport const RUNNER_VERSION = '0.1.63';\r\n",
    );
    const t = setup({ versionText: "export const RUNNER_VERSION = '0.1.62';" });
    expect((await ship(t)).ok).toBe(true);
    expect(originBlob(t.repo.origin, 'apps/runner/src/version.ts')).toBe(
      "export const RUNNER_VERSION = '0.1.63';",
    );
  });
});

describe('release.ship format check', () => {
  it('runs the formatter on exactly the written files; a fixable problem is fixed in the release commit', async () => {
    const s = setup({
      versionText: "export const RUNNER_VERSION = '0.1.62';",
      extra: { 'biome.json': '{}\n' },
    });
    const fake = fakeBiome(s.repo.clone);
    const r = await ship(s, {}, { exec: realExec, toolPathDirs: [] });
    expect(r.ok).toBe(true);
    expect(originBlob(s.repo.origin, 'apps/runner/src/version.ts')).toBe(file('0.1.63'));
    const calls = fake.log();
    expect(calls).toHaveLength(2);
    for (const c of calls) {
      expect(c).toContain(`${s.integrationDir}`);
      expect(c.endsWith(' ./apps/runner/src/version.ts ./CHANGELOG.md')).toBe(true);
    }
    const notice = r.notices.find((n) => n.startsWith('Format check:'));
    expect(notice).toContain('biome ran on apps/runner/src/version.ts, CHANGELOG.md');
    expect(notice).toContain('biome check --write');
    expect(notice).toContain('it fixed apps/runner/src/version.ts');
  });

  it('an unfixable problem fails at commit naming the file and quoting the output; nothing pushed; Retry works', async () => {
    const s = setup({ extra: { 'biome.json': '{}\n' } });
    fakeBiome(s.repo.clone);
    writeFileSync(
      join(s.repo.clone, 'verify.sh'),
      'echo "apps/runner/src/version.ts:1:1 lint/x  boom"\nexit 1\n',
    );
    const before = commitsOn(s.repo.origin);
    const failed = await ship(s, {}, { exec: realExec });
    expect(failed.ok).toBe(false);
    expect(failed.step).toBe('commit');
    expect(failed.error).toContain('the biome check failed on apps/runner/src/version.ts');
    expect(failed.error).toContain('boom');
    expect(failed.error).toContain('nothing was committed or pushed');
    expect(commitsOn(s.repo.origin)).toBe(before);
    expect(refs(s.repo.clone)).not.toContain('refs/guildwise/release/1.4.0');
    expect(sh(s.repo.origin, 'git', ['tag', '--list'])).toBe('v1.3.0');
    rmSync(join(s.repo.clone, 'verify.sh'));
    const retried = await ship(s, {}, { exec: realExec });
    expect(retried.ok).toBe(true);
    expect(commitsOn(s.repo.origin)).toBe(before + 1);
  });

  it('skips when the formatter is configured but not installed, and says where it looked', async () => {
    const s = setup({ extra: { 'biome.json': '{}\n' } });
    const r = await ship(s, {}, { exec: realExec, toolPathDirs: [] });
    expect(r.ok).toBe(true);
    expect(r.notices.join('\n')).toContain(
      'Format check skipped: biome.json is in the repository but no biome program',
    );
    expect(originBlob(s.repo.origin, 'apps/runner/src/version.ts')).toBe(file('0.1.63'));
  });
});
