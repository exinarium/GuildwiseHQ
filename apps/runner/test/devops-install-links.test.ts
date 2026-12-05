import { spawnSync } from 'node:child_process';
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { parseYamlDocumentsLimited } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import {
  classifySpec,
  linkTarget,
  runDependencyChange,
  scanWorkspace,
  stagedFiles,
} from '../src/devops/dependency-install.ts';
import { type Executor, realExecutor } from '../src/toolchain/exec.ts';
import { cleanupTmp, tmp } from './helpers.ts';

cleanupTmp();

const bwrapOk =
  process.platform === 'linux' &&
  spawnSync('bwrap', ['--ro-bind', '/', '/', '--dev', '/dev', 'true'], { encoding: 'utf8' }).status === 0;

const ws = (files: Record<string, string>, dir = tmp()) => {
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, f)), { recursive: true });
    writeFileSync(join(dir, f), text);
  }
  return dir;
};
const pkg = (deps: Record<string, string>) => JSON.stringify({ name: 'x', dependencies: deps });
const P = '{"name":"r"}';

/** A pnpm lockfile with one importer `server` that has `name` -> spec as specifier and version. */
const lock = (importer: string, name: string, spec: string, extra = '') =>
  `lockfileVersion: '9.0'\nimporters:\n  ${importer}:\n    dependencies:\n      ${name}:\n        specifier: ${spec}\n        version: ${spec}\n${extra}`;

describe('classifySpec and linkTarget', () => {
  it('names the rule of every refused spec', () => {
    const rule = (s: string) => {
      const c = classifySpec(s);
      return c.kind === 'refused' ? c.rule : c.kind;
    };
    expect(rule('^1.2.3')).toBe('registry');
    expect(rule('workspace:*')).toBe('registry');
    expect(rule('link:../shared')).toBe('link');
    expect(rule('link:/etc')).toBe('absolute link');
    expect(rule('link:~/x')).toBe('absolute link');
    expect(rule('file:../x')).toBe('file: spec');
    expect(rule('patch:x@1#p')).toBe('patch: spec');
    expect(rule('git+ssh://git@github.com/o/r.git')).toBe('git URL');
    expect(rule('github:o/r')).toBe('git URL');
    expect(rule('o/r')).toBe('git URL');
    expect(rule('https://evil.example/x.tgz')).toBe('non-registry URL');
    expect(rule('portal:../x')).toBe('not a registry package');
  });

  it('resolves a link against its folder and refuses one above the root', () => {
    expect(linkTarget('server', '../core/packages/p')).toBe('core/packages/p');
    expect(linkTarget('', 'a')).toBe('a');
    expect(linkTarget('core/apps/x', '../../packages/shared')).toBe('core/packages/shared');
    expect(linkTarget('server', '../../outside')).toBeNull();
    expect(linkTarget('', '..')).toBeNull();
  });
});

describe('relative links', () => {
  it('a link inside the worktree passes in package.json and in a pnpm lockfile', () => {
    const dir = ws({
      'package.json': P,
      'server/package.json': pkg({ s: 'link:../shared' }),
      'shared/package.json': P,
      'pnpm-lock.yaml': lock('server', 's', 'link:../shared'),
    });
    expect(scanWorkspace(dir)).toEqual([]);
  });

  it('a link into a submodule passes and the stage lists that package manifest', () => {
    const dir = ws({
      '.gitmodules': '[submodule "core"]\n\tpath = core\n',
      'core/.git': 'gitdir: ../.git/modules/core\n',
      'package.json': P,
      'pnpm-workspace.yaml': 'packages:\n  - server\n  - core/packages/*\n',
      'server/package.json': pkg({ p: 'workspace:*' }),
      'core/packages/p/package.json': P,
      'pnpm-lock.yaml': lock('server', 'p', 'link:../core/packages/p'),
    });
    expect(scanWorkspace(dir)).toEqual([]);
    expect(stagedFiles(dir)).toContain(join('core', 'packages', 'p', 'package.json'));
  });

  it('a link that leaves the worktree is refused, naming importer, dependency and rule', () => {
    const dir = ws({
      'package.json': P,
      'pnpm-lock.yaml': lock('server', 'z', 'link:../../outside'),
      'a/package.json': pkg({ y: 'link:../../outside' }),
    });
    const p = scanWorkspace(dir).join('\n');
    expect(p).toContain('pnpm-lock.yaml importer server dependencies "z": link escapes the worktree');
    expect(p).toContain(
      'a/package.json dependencies: an entry is not a registry package ("y": link escapes the worktree)',
    );
  });

  it.each([
    ['link:/home/runner/secret', 'absolute link'],
    ['file:../../other-card', 'file: spec'],
    ['patch:z@1#./p.patch', 'patch: spec'],
    ['git+ssh://git@github.com/o/private.git', 'git URL'],
  ])(
    '"%s" is refused in a lockfile importer and package.json, naming the rule, never the value',
    (spec, rule) => {
      const a = scanWorkspace(
        ws({ 'package.json': P, 'pnpm-lock.yaml': lock('.', 'zed', JSON.stringify(spec)) }),
      ).join('\n');
      expect(a).toContain(`importer . dependencies "zed": ${rule}`);
      expect(a).not.toContain(spec);
      const b = scanWorkspace(ws({ 'package.json': pkg({ zed: spec }) })).join('\n');
      expect(b).toContain(`("zed": ${rule})`);
      expect(b).not.toContain(spec);
    },
  );

  it('a nested lockfile and workspace file in a submodule do not refuse by themselves', () => {
    const dir = ws({
      'package.json': P,
      'core/package.json': P,
      'core/pnpm-workspace.yaml': 'packages:\n  - apps/*\n  - packages/*\n',
      'core/pnpm-lock.yaml': lock('apps/x', 's', 'link:../../packages/shared'),
    });
    expect(scanWorkspace(dir)).toEqual([]);
    // the same entry judged from its own folder: ../../../ leaves the root from core/apps/x
    const bad = ws({
      'package.json': P,
      'core/pnpm-lock.yaml': lock('apps/x', 's', 'link:../../../../outside'),
    });
    expect(scanWorkspace(bad).join()).toContain('core/pnpm-lock.yaml importer apps/x');
  });
});

describe('lockfile contents', () => {
  it('nested peer suffixes on importer and snapshot versions are versions, not specs', () => {
    const v = '7.2.0(@babel/core@7.2.0(supports-color@5.5.0))(react@18.3.1)';
    const pnpm = `lockfileVersion: '9.0'\nimporters:\n  .:\n    dependencies:\n      babel-x:\n        specifier: ^7.2.0\n        version: ${v}\n      get-caller-file:\n        specifier: ^2.0.5\n        version: 2.0.5\npackages:\n  babel-x@7.2.0:\n    resolution: {integrity: sha512-x}\nsnapshots:\n  babel-x@${v}:\n    dependencies:\n      fast-json-patch: 3.1.1\n      '@actions/github': 6.0.0\n      '@babel/core': ${v}\n      alias: '@scope/real@1.0.0(x@1(y@2))'\n`;
    expect(scanWorkspace(ws({ 'package.json': P, 'pnpm-lock.yaml': pnpm }))).toEqual([]);
    const bad = pnpm.replace("'@scope/real@1.0.0(x@1(y@2))'", "'github:o/r(x@1)'");
    expect(scanWorkspace(ws({ 'package.json': P, 'pnpm-lock.yaml': bad })).join()).toContain('git URL');
  });

  it('package names ending in file, patch or github are not specs', () => {
    const pnpm = `lockfileVersion: '9.0'\nimporters:\n  .:\n    dependencies:\n      yargs:\n        specifier: ^17.0.0\n        version: 17.7.2\npackages:\n  get-caller-file@2.0.5:\n    resolution: {integrity: sha512-x}\n  fast-json-patch@3.1.1:\n    resolution: {integrity: sha512-y}\nsnapshots:\n  yargs@17.7.2:\n    dependencies:\n      get-caller-file: 2.0.5\n      fast-json-patch: 3.1.1\n      '@actions/github': 6.0.0\n      '@types/x': 1.0.0(peer@1.0.0)\n`;
    expect(scanWorkspace(ws({ 'package.json': P, 'pnpm-lock.yaml': pnpm }))).toEqual([]);
    const yarn =
      'get-caller-file@^2.0.5:\n  version "2.0.5"\n  get-caller-file: "npm:^2.0.5"\nsimple-git@3.27.0:\n  version "3.27.0"\n';
    expect(scanWorkspace(ws({ 'package.json': P, 'yarn.lock': yarn }))).toEqual([]);
    const bad = scanWorkspace(
      ws({ 'package.json': P, 'yarn.lock': 'a:\n\n"x@file:../y":\n  version "1"\n' }),
    ).join();
    expect(bad).toContain(
      'yarn.lock has a non-registry dependency (git, file, link or patch): line 3, file: spec',
    );
  });

  it('packages with a directory, git or foreign tarball resolution are refused; an allowed host passes', () => {
    const l = (res: string) => `lockfileVersion: '9.0'\npackages:\n  foo@1.0.0:\n    resolution: ${res}\n`;
    const scan = (res: string, hosts: string[] = []) =>
      scanWorkspace(ws({ 'package.json': P, 'pnpm-lock.yaml': l(res) }), hosts).join('\n');
    expect(scan('{directory: ../x, type: directory}')).toContain('packages "foo": file: spec');
    expect(scan('{type: git, repo: https://x/y.git, commit: abc}')).toContain('packages "foo": git URL');
    const tar = '{integrity: sha512-x, tarball: https://npm.evil.example/x.tgz}';
    expect(scan(tar)).toContain('not an allowed registry');
    expect(scan(tar, ['npm.evil.example'])).toBe('');
    expect(scan('{integrity: sha512-x}')).toBe('');
  });

  it('patched dependencies in a lockfile are refused; a broken one is not valid YAML', () => {
    expect(
      scanWorkspace(
        ws({ 'package.json': P, 'pnpm-lock.yaml': 'patchedDependencies:\n  a@1.0.0:\n    hash: x\n' }),
      ).join(),
    ).toContain('pnpm-lock.yaml patchedDependencies: patch: spec');
    expect(scanWorkspace(ws({ 'package.json': P, 'pnpm-lock.yaml': 'a: [\n' })).join()).toContain(
      'pnpm-lock.yaml is not valid YAML',
    );
  });

  it('a two-document lockfile (pnpm 12) is read in full', () => {
    expect(parseYamlDocumentsLimited('a: 1\n---\nb: 2\n')).toEqual([{ a: 1 }, { b: 2 }]);
    const two = `lockfileVersion: '9.0'\nimporters:\n  .:\n    configDependencies: {}\n---\n${lock('server', 'z', 'link:../../outside')}`;
    expect(scanWorkspace(ws({ 'package.json': P, 'pnpm-lock.yaml': two })).join()).toContain(
      'importer server dependencies "z": link escapes the worktree',
    );
  });
});

const ok0 = { exitCode: 0, stdout: '', stderr: '' };
const stagingReal = (install: Executor['run']): Executor => ({
  run: (cmd, args, opts) =>
    args.includes('--unshare-all') ? realExecutor.run(cmd, args, opts) : install(cmd, args, opts),
});
const base = (exec: Executor, dir: string) => ({
  dir,
  repo: 'github.com/o/r',
  change: { tool: 'npm' as const, action: 'install' as const, packages: [] },
  exec,
  scriptsAllowed: false,
  runnerRoot: tmp(),
  realHome: tmp(),
  cacheRoot: tmp(),
  tmpRoot: tmp(),
});

describe('a link that leaves the worktree through a symbolic link', () => {
  const outside = realpathSync(tmp());
  const files = {
    'package.json': P,
    'server/package.json': pkg({ s: 'workspace:*' }),
    'pnpm-lock.yaml': lock('server', 's', 'link:../shared'),
  };
  const run = async (checkLinks?: (d: string, r: string[]) => Promise<Set<string> | null>) => {
    const dir = ws(files);
    symlinkSync(outside, join(dir, 'shared'));
    let ran = false;
    const r = await runDependencyChange({
      ...base(
        stagingReal(async () => {
          ran = true;
          return ok0;
        }),
        dir,
      ),
      ...(checkLinks ? { checkLinks } : {}),
    });
    return { r, ran };
  };

  it.skipIf(!bwrapOk)('is refused by the real box, naming the entry', async () => {
    const { r, ran } = await run();
    expect(r).toMatchObject({
      ok: false,
      error: expect.stringContaining(
        'importer server dependencies "s": link escapes the worktree (through a symbolic link)',
      ),
    });
    expect(ran).toBe(false);
  });

  it.skipIf(!bwrapOk)('is refused through the injectable hook too', async () => {
    const { r, ran } = await run(async (_d, raws) => new Set(raws));
    expect(r).toMatchObject({ ok: false, error: expect.stringContaining('through a symbolic link') });
    expect(ran).toBe(false);
  });

  it.skipIf(!bwrapOk)('a relative symlink that stays inside the worktree passes the box check', async () => {
    const dir = ws({ ...files, 'real/package.json': P });
    symlinkSync('real', join(dir, 'shared'));
    const r = await runDependencyChange(
      base(
        stagingReal(async () => ok0),
        dir,
      ),
    );
    // the scan and the link check passed: whatever happens later (no package manager here), it is not the link refusal
    expect(JSON.stringify(r)).not.toContain('link escapes the worktree');
    expect(JSON.stringify(r)).not.toContain('could not be checked');
  });

  it.skipIf(!bwrapOk)('a plain relative link to a real folder passes the box check', async () => {
    const dir = ws({ ...files, 'shared/package.json': P });
    const r = await runDependencyChange(
      base(
        stagingReal(async () => ok0),
        dir,
      ),
    );
    expect(JSON.stringify(r)).not.toContain('link escapes the worktree');
    expect(JSON.stringify(r)).not.toContain('could not be checked');
  });

  it.skipIf(!bwrapOk)('a relative symlink that leaves the worktree is refused by the real box', async () => {
    const dir = ws(files);
    symlinkSync(relative(dir, outside), join(dir, 'shared'));
    let ran = false;
    const r = await runDependencyChange(
      base(
        stagingReal(async () => {
          ran = true;
          return ok0;
        }),
        dir,
      ),
    );
    expect(r).toMatchObject({
      ok: false,
      error: expect.stringContaining('link escapes the worktree (through a symbolic link)'),
    });
    expect(ran).toBe(false);
  });
});
