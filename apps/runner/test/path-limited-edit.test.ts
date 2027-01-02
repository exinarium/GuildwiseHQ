import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { type HarnessSandboxInput, harnessBwrapArgs } from '../src/sandbox/harness-sandbox.ts';
import { harnessWriteScope, pathLimitedEnforcement, scopedLauncherFor } from '../src/sandbox/path-limited.ts';
import { dirOfGlob, writeScopeFor } from '../src/sandbox/write-scope.ts';
import { homeTemp } from './bin-home.ts';

const git = (cwd: string, ...args: string[]) => spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });

/** A small repository: tracked docs, Markdown files at several depths, code, an ignored folder. */
function repo(): string {
  const d = realpathSync(homeTemp('pl-'));
  const wt = join(d, 'wt');
  mkdirSync(wt);
  git(wt, 'init', '-q');
  git(wt, 'config', 'user.email', 'a@b.c');
  git(wt, 'config', 'user.name', 'a');
  for (const [p, c] of [
    ['README.md', 'r'],
    ['package.json', '{}'],
    ['src/a.ts', 'x'],
    ['apps/x/NOTES.md', 'n'],
    ['docs/guide.md', 'g'],
    ['.gitignore', 'node_modules/\n'],
    ['node_modules/p/README.md', 'ignored'],
  ] as const) {
    mkdirSync(join(wt, p, '..'), { recursive: true });
    writeFileSync(join(wt, p), c);
  }
  git(wt, 'add', '-A');
  git(wt, 'commit', '-qm', 'init');
  return wt;
}

describe('writeScopeFor', () => {
  it('dir globs are folders (created), other globs give existing files only, ignored files never', () => {
    const wt = repo();
    const r = writeScopeFor(wt, ['docs/**', 'investigations/**', '**/*.md']);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.scope.dirs).toEqual([join(wt, 'docs'), join(wt, 'investigations')]);
    expect(existsSync(join(wt, 'investigations'))).toBe(true);
    // docs/guide.md is inside a folder already; the ignored README is not there
    expect(r.scope.files).toEqual([join(wt, 'README.md'), join(wt, 'apps/x/NOTES.md')].sort());
  });

  it('a missing literal file is not creatable; an existing one is bound', () => {
    const wt = repo();
    const r = writeScopeFor(wt, ['README.md', 'docs/report.md', 'NEW.md']);
    expect(r).toMatchObject({ ok: true, notCreatable: ['docs/report.md', 'NEW.md'] });
    if (r.ok) expect(r.scope.files).toEqual([join(wt, 'README.md')]);
  });

  it('never widens: symlinks, paths leaving the worktree and .git are left out; negations add nothing', () => {
    const wt = repo();
    const outside = realpathSync(homeTemp('pl-out-'));
    symlinkSync(outside, join(wt, 'out'));
    symlinkSync(join(wt, 'src/a.ts'), join(wt, 'link.md'));
    const r = writeScopeFor(wt, ['out/**', '../**', '.git/**', '!**', '**/*.md', '.git/config']);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.scope.dirs).toEqual([]);
    expect(r.scope.files).not.toContain(join(wt, 'link.md'));
    expect(r.scope.files.every((f) => f.startsWith(`${wt}/`) && !f.includes('/.git/'))).toBe(true);
  });

  it('refuses a scope with too many files', () => {
    const wt = repo();
    expect(writeScopeFor(wt, ['**/*.md'], { maxFiles: 1 })).toEqual({
      ok: false,
      reason: 'the write scope names more than 1 files',
    });
  });

  it('adds the conflicted files given', () => {
    const wt = repo();
    const r = writeScopeFor(wt, ['docs/**'], { conflicted: ['src/a.ts'] });
    if (r.ok) expect(r.scope.files).toEqual([join(wt, 'src/a.ts')]);
  });

  it('dirOfGlob', () => {
    expect(dirOfGlob('docs/**')).toBe('docs');
    expect(dirOfGlob('docs/inv/**/*')).toBe('docs/inv');
    expect(dirOfGlob('**/*.md')).toBeNull();
    expect(dirOfGlob('docs/*/**')).toBeNull();
  });
});

describe('pathLimitedEnforcement: the whole table', () => {
  const up = () => ({ ok: true, reason: '' });
  const down = () => ({ ok: false, reason: 'bwrap not installed' });
  const VENDOR = /codex|gemini|opencode|claude/i;
  it.each([
    ['claude-code', 'linux', undefined, up, 'runner-box'],
    ['codex', 'linux', 'harness', up, 'runner-box'],
    ['gemini', 'linux', undefined, up, 'runner-box'],
    ['opencode', 'linux', undefined, up, 'runner-box'],
    ['codex', 'linux', 'native', up, 'refused'],
    // darwin without a working Seatbelt box (no sandbox-exec on this Linux host): refused whatever the bwrap probe says
    ['codex', 'darwin', 'native', up, 'refused'],
    ['claude-code', 'darwin', undefined, up, 'refused'],
    ['opencode', 'win32', undefined, up, 'refused'],
    ['gemini', 'linux', undefined, down, 'refused'],
    ['claude-code', 'linux', undefined, down, 'refused'],
    ['codex', 'linux', 'harness', down, 'refused'],
  ] as const)('%s on %s (%s)', (runtime, platform, codexSandbox, probe, kind) => {
    const e = pathLimitedEnforcement({
      runtime,
      platform,
      ...(codexSandbox ? { codexSandbox } : {}),
      probe,
    });
    expect(e.kind).toBe(kind);
    if (e.kind === 'refused') {
      expect(e.reason).toMatch(/^path-limited edit cannot be enforced on this computer: /);
      expect(e.reason).not.toMatch(VENDOR);
    }
  });

  const sbUp = () => ({ ok: true, reason: 'Seatbelt box (sandbox-exec) with a write scope' });
  const sbDown = () => ({ ok: false, reason: 'sandbox-exec is missing (macOS only)' });
  it.each([
    ['claude-code', undefined],
    ['codex', 'native'],
    ['codex', 'harness'],
    ['gemini', undefined],
    ['opencode', undefined],
  ] as const)(
    'darwin: %s (%s) gets the Seatbelt box when it starts, the refusal when not',
    (runtime, codexSandbox) => {
      const base = { runtime, platform: 'darwin' as const, ...(codexSandbox ? { codexSandbox } : {}) };
      // the bwrap probe is never asked on macOS
      const probe = () => {
        throw new Error('the bwrap probe must not run on macOS');
      };
      expect(pathLimitedEnforcement({ ...base, probe, seatbeltProbe: sbUp })).toEqual({ kind: 'seatbelt' });
      const down = pathLimitedEnforcement({ ...base, probe, seatbeltProbe: sbDown });
      expect(down.kind).toBe('refused');
      if (down.kind === 'refused') {
        expect(down.reason).toBe(
          "path-limited edit cannot be enforced on this computer: the Guildwise app's private space on macOS (Seatbelt) cannot start here (sandbox-exec is missing (macOS only))",
        );
        expect(down.reason).not.toMatch(VENDOR);
      }
      const thrown = pathLimitedEnforcement({
        ...base,
        probe,
        seatbeltProbe: () => {
          throw new Error('profile rejected');
        },
      });
      expect(thrown).toMatchObject({
        kind: 'refused',
        reason: expect.stringMatching(/Seatbelt.*profile rejected/),
      });
    },
  );

  it('linux never asks the Seatbelt probe; win32 keeps its refusal', () => {
    const seatbeltProbe = () => {
      throw new Error('must not run');
    };
    expect(
      pathLimitedEnforcement({ runtime: 'claude-code', platform: 'linux', probe: up, seatbeltProbe }),
    ).toEqual({
      kind: 'runner-box',
    });
    expect(
      pathLimitedEnforcement({ runtime: 'gemini', platform: 'win32', probe: up, seatbeltProbe: up }),
    ).toEqual({
      kind: 'refused',
      reason:
        "path-limited edit cannot be enforced on this computer: the Guildwise app's private space runs on Linux and WSL2 only, and it is not available on win32",
    });
    expect(scopedLauncherFor('darwin')).toBe('seatbelt');
    expect(scopedLauncherFor('linux')).toBe('bwrap');
  });

  it('harnessWriteScope on darwin with the Seatbelt box up returns the scope', () => {
    const wt = repo();
    const s = harnessWriteScope({
      pathLimited: true,
      runtime: 'claude-code',
      platform: 'darwin',
      probe: () => ({ ok: false, reason: 'no bwrap' }),
      seatbeltProbe: sbUp,
      cwd: wt,
      globs: ['docs/**'],
    });
    expect(s?.dirs).toEqual([join(wt, 'docs')]);
  });

  it('a probe that throws refuses (fail closed)', () => {
    const e = pathLimitedEnforcement({
      runtime: 'opencode',
      platform: 'linux',
      probe: () => {
        throw new Error('boom');
      },
    });
    expect(e).toMatchObject({ kind: 'refused', reason: expect.stringMatching(/boom/) });
  });

  it('harnessWriteScope: refused when the sandbox cannot be built, null when the session is not path-limited', () => {
    const wt = repo();
    const base = { runtime: 'opencode' as const, platform: 'linux' as const, cwd: wt, globs: ['docs/**'] };
    expect(() =>
      harnessWriteScope({ ...base, pathLimited: true, probe: () => ({ ok: false, reason: 'no bwrap' }) }),
    ).toThrow(/^runtime_role_refused: path-limited edit cannot be enforced on this computer: .*no bwrap/);
    expect(
      harnessWriteScope({ ...base, pathLimited: false, probe: () => ({ ok: false, reason: 'no bwrap' }) }),
    ).toBeNull();
    expect(() =>
      harnessWriteScope({
        ...base,
        pathLimited: true,
        globs: ['**/*.md'],
        probe: () => ({ ok: true, reason: '' }),
      }),
    ).not.toThrow();
  });
});

function boxInput(wt: string, over: Partial<HarnessSandboxInput> = {}): HarnessSandboxInput {
  const root = join(wt, '..');
  for (const d of ['home', 'scratch', 'tmp', 'proxy']) mkdirSync(join(root, d), { recursive: true });
  return {
    cwd: wt,
    readOnlyCwd: false,
    home: join(root, 'home'),
    scratch: join(root, 'scratch'),
    tmp: join(root, 'tmp'),
    writable: [],
    readonly: [],
    readDirs: [],
    gitDirs: [],
    mayCommit: false,
    proxySocket: join(root, 'proxy', 'p.sock'),
    bridgePort: 1,
    hiddenFromShell: [],
    ...over,
  };
}

describe('harness sandbox with a write scope', () => {
  it('without a scope the argv is unchanged; with one the worktree is read-only and the scope binds after it', () => {
    const wt = repo();
    const plain = harnessBwrapArgs(boxInput(wt));
    expect(plain.join(' ')).toContain(`--bind ${wt} ${wt}`);
    expect(harnessBwrapArgs(boxInput(wt, { writeScope: undefined }))).toEqual(plain);
    const args = harnessBwrapArgs(
      boxInput(wt, { writeScope: { dirs: [join(wt, 'docs')], files: [join(wt, 'README.md')] } }),
    );
    const s = args.join(' ');
    expect(s).toContain(`--ro-bind ${wt} ${wt}`);
    expect(s).not.toContain(`--bind ${wt} ${wt} `);
    const ro = s.indexOf(`--ro-bind ${wt} ${wt}`);
    expect(s.indexOf(`--bind ${wt}/docs ${wt}/docs`)).toBeGreaterThan(ro);
    expect(s.indexOf(`--bind ${wt}/README.md ${wt}/README.md`)).toBeGreaterThan(ro);
  });

  const bwrapOk =
    process.platform === 'linux' &&
    spawnSync('bwrap', ['--unshare-user', '--ro-bind', '/', '/', '--', '/bin/true']).status === 0;

  it.runIf(bwrapOk)('real bubblewrap: writes inside the scope succeed, everything else fails', () => {
    const wt = repo();
    const elsewhere = realpathSync(homeTemp('pl-other-'));
    const r = writeScopeFor(wt, ['docs/**', '**/*.md']);
    if (!r.ok) throw new Error(r.reason);
    symlinkSync(join(wt, 'src'), join(wt, 'docs', 'to-src'));
    const args = harnessBwrapArgs(boxInput(wt, { writeScope: r.scope, readonly: [elsewhere] }));
    const script = [
      'echo new > docs/new.md',
      'echo changed > README.md',
      'echo changed > apps/x/NOTES.md',
      'echo x > src/new.ts || true',
      'echo bad > package.json || true',
      'echo x > apps/x/NEW.md || true',
      'echo x > docs/to-src/evil.ts || true',
      'ln docs/new.md src/hard.ts || true',
      'mv docs/new.md src/moved.md || true',
      `echo x > ${elsewhere}/x || true`,
      'echo x > .git/hooks/pre-commit || true',
    ].join('; ');
    const out = spawnSync('bwrap', [...args, '--chdir', wt, '--', '/bin/sh', '-c', script], {
      encoding: 'utf8',
    });
    expect(out.status, out.stderr).toBe(0);
    // inside the scope
    expect(readFileSync(join(wt, 'docs/new.md'), 'utf8')).toBe('new\n');
    expect(readFileSync(join(wt, 'README.md'), 'utf8')).toBe('changed\n');
    expect(readFileSync(join(wt, 'apps/x/NOTES.md'), 'utf8')).toBe('changed\n');
    // outside: nothing created or changed
    for (const p of [
      'src/new.ts',
      'apps/x/NEW.md',
      'src/evil.ts',
      'src/hard.ts',
      'src/moved.md',
      '.git/hooks/pre-commit',
    ])
      expect(existsSync(join(wt, p)), p).toBe(false);
    expect(readFileSync(join(wt, 'package.json'), 'utf8')).toBe('{}');
    expect(existsSync(join(elsewhere, 'x'))).toBe(false);
  });
});
