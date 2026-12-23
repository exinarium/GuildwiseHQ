import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { homeSecretsOf } from '../src/adapters/claude-policy.ts';
import { macHiddenReadPatterns, macHiddenReads } from '../src/box/macos-launch.ts';
import { macDevopsProfile, macScopedProfile } from '../src/box/macos-profile.ts';
import { classifyCommand, deleteRootsFor, type GuardConfig } from '../src/devops/guard.ts';
import {
  captureSignInEnv,
  HOME_SECRET_ENTRIES,
  homeSecretGlobs,
  homeSecretPaths,
  isHomeSecretPath,
  isSupportedGlobEntry,
  movedSignInDirs,
} from '../src/devops/home-secrets.ts';
import { maskedPaths } from '../src/runs/sandbox.ts';

/** GWP-574: the sign-in folders of the other AI tools are on the one list; globs, moved folders and links are covered. */

const made: string[] = [];
afterAll(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

/** A fake home: every sign-in folder holds a marker file (no real credentials). */
function fakeHome(): string {
  const home = mkdtempSync(join(tmpdir(), 'signin-'));
  made.push(home);
  for (const d of [
    '.gemini',
    '.gemini-gw-a',
    '.codex',
    '.codex-gw-a',
    '.claude-gw-a',
    '.config/opencode',
    '.local/share/opencode',
    'projects/x',
  ]) {
    mkdirSync(join(home, d), { recursive: true });
    writeFileSync(join(home, d, 'marker'), 'x');
  }
  return home;
}

describe('the list', () => {
  it('holds the sign-in folders of every other AI tool', () => {
    for (const e of [
      '.gemini',
      '.gemini-gw-*',
      '.codex',
      '.codex-gw-*',
      '.claude-gw-*',
      '.config/opencode',
      '.local/share/opencode',
    ])
      expect(HOME_SECRET_ENTRIES).toContain(e);
  });

  it('keeps every glob in the form the resolver expands (one * in the last segment)', () => {
    for (const e of HOME_SECRET_ENTRIES) expect(isSupportedGlobEntry(e)).toBe(true);
    expect(isSupportedGlobEntry('a/*/b')).toBe(false);
    expect(isSupportedGlobEntry('a/**')).toBe(false);
  });
});

describe('homeSecretPaths', () => {
  it('expands the glob entries to the folders that exist and lists the fixed ones', () => {
    const home = fakeHome();
    const p = homeSecretPaths(home);
    for (const d of ['.gemini', '.gemini-gw-a', '.codex', '.codex-gw-a', '.claude-gw-a', '.config/opencode'])
      expect(p).toContain(join(home, d));
    expect(p).not.toContain(join(home, 'projects/x'));
    expect(p.some((x) => x.includes('*'))).toBe(false);
  });

  it('adds the realpath of a symlinked folder, and the extra account folders', () => {
    const home = fakeHome();
    const real = join(home, 'elsewhere');
    mkdirSync(real);
    symlinkSync(real, join(home, '.codex-gw-link'));
    const p = homeSecretPaths(home, { extra: ['/opt/acct'] });
    expect(p).toContain(join(home, '.codex-gw-link'));
    expect(p.some((x) => x.endsWith('/elsewhere'))).toBe(true);
    expect(p).toContain('/opt/acct');
  });

  it('claude policy helper uses the same resolver', () => {
    const home = fakeHome();
    expect(homeSecretsOf(home)).toContain(join(home, '.codex-gw-a'));
  });
});

describe('movedSignInDirs', () => {
  const env = (over: Record<string, string>) => captureSignInEnv({ ...over }, '/cwd');

  it('resolves each variable; GEMINI_CLI_HOME names the root, the secret is <root>/.gemini', () => {
    const d = movedSignInDirs(
      '/home/u',
      env({
        CODEX_HOME: '/data/codex',
        GEMINI_CLI_HOME: '/data/g',
        XDG_CONFIG_HOME: '/data/c',
        XDG_DATA_HOME: '/data/d',
        CLAUDE_CONFIG_DIR: '/data/claude',
      }),
    );
    expect(d).toEqual([
      '/data/codex',
      '/data/g/.gemini',
      '/data/c/opencode',
      '/data/d/opencode',
      '/data/claude',
    ]);
  });

  it('expands ~ and resolves a relative value against the runner folder', () => {
    const d = movedSignInDirs('/home/u', env({ CODEX_HOME: '~/cx', XDG_DATA_HOME: 'rel' }));
    expect(d).toContain('/home/u/cx');
    expect(d).toContain('/cwd/rel/opencode');
  });

  it('an unset variable adds nothing (the default location is on the fixed list)', () => {
    expect(movedSignInDirs('/home/u', env({}))).toEqual([]);
  });

  it('a value that is the home folder, a parent of it or / lists only the login files', () => {
    const d = movedSignInDirs(
      '/home/u',
      env({ CODEX_HOME: '/home/u', CLAUDE_CONFIG_DIR: '/', GEMINI_CLI_HOME: '/home/u' }),
    );
    expect(d).not.toContain('/home/u');
    expect(d).not.toContain('/');
    expect(d).toContain('/home/u/auth.json');
    expect(d).toContain('/.credentials.json');
    // GEMINI_CLI_HOME=$HOME is the normal case: the secret is its .gemini, never the home folder
    expect(d).toContain('/home/u/.gemini');
  });
});

describe('isHomeSecretPath and the globs', () => {
  it('matches a folder made after the list was resolved, and what is inside', () => {
    const home = '/home/u';
    expect(isHomeSecretPath(`${home}/.codex-gw-new/auth.json`, home)).toBe(true);
    expect(isHomeSecretPath(`${home}/.gemini-gw-x`, home)).toBe(true);
    expect(isHomeSecretPath(`${home}/.codex`, home)).toBe(true);
    expect(isHomeSecretPath(`${home}/.codex-notes/a`, home)).toBe(false);
    expect(isHomeSecretPath(`${home}/projects/x`, home)).toBe(false);
  });

  it('gives a Claude rule pair and a Seatbelt regex per glob', () => {
    const g = homeSecretGlobs('/Users/a b').find((x) => x.rules[0]?.endsWith('.codex-gw-*'));
    expect(g?.rules).toEqual(['/Users/a b/.codex-gw-*', '/Users/a b/.codex-gw-*/**']);
    expect(new RegExp(g?.sbpl as string).test('/Users/a b/.codex-gw-k/auth.json')).toBe(true);
    expect(new RegExp(g?.sbpl as string).test('/Users/a b/.codex/auth.json')).toBe(false);
  });
});

describe('the DevOps guard', () => {
  const home = fakeHome();
  const ROOT = join(home, '.aom-runner');
  const cfg = (over: Partial<GuardConfig> = {}): GuardConfig => ({
    sessionRef: 's',
    kind: 'shift',
    deleteRoots: deleteRootsFor(ROOT, '/tmp'),
    home,
    protectedBranches: [],
    approvedCommands: [],
    readOnlyScan: true,
    ...over,
  });
  const run = (command: string, c = cfg()) => classifyCommand(command, c, join(home, 'projects/x'));
  const moved = join(home, 'moved/codex');
  mkdirSync(moved, { recursive: true });
  symlinkSync(join(home, '.gemini'), join(home, 'projects/link'));

  const folders = [
    '.gemini',
    '.gemini-gw-a',
    '.codex',
    '.codex-gw-a',
    '.codex-gw-created-later',
    '.claude-gw-a',
    '.config/opencode',
    '.local/share/opencode',
  ];
  for (const f of folders) {
    const p = join(home, f);
    for (const c of [
      `cat ${p}/marker`,
      `ls ${p}`,
      `tar czf /tmp/x.tgz ${p}`,
      `cp -r ${p} /tmp/y`,
      `git -C ${p} status`,
    ])
      it(`refuses: ${c.replace(home, '~')}`, () => {
        expect(run(c).decision).toBe('refused');
      });
  }

  it('refuses find, git and a docker mount of a sign-in folder', () => {
    expect(run(`find ${join(home, '.codex')} -type f`).decision).toBe('refused');
    expect(run(`docker run -v ${join(home, '.gemini')}:/x alpine ls /x`).decision).toBe('refused');
  });

  it('refuses a folder moved by the runner variables (through signInDirs), and an owner-chosen account folder', () => {
    expect(run(`cat ${moved}/auth.json`, cfg({ signInDirs: [moved] })).decision).toBe('refused');
    expect(run(`cat ${moved}/auth.json`).decision).toBe('allowed');
    expect(run('cat /srv/acct/auth.json', cfg({ signInDirs: ['/srv/acct'] })).decision).toBe('refused');
  });

  it('refuses a link into a sign-in folder', () => {
    expect(run(`cat ${join(home, 'projects/link')}/marker`).decision).toBe('refused');
  });

  it('ignores the hook environment and still allows unrelated home paths', () => {
    const prev = process.env.CODEX_HOME;
    process.env.CODEX_HOME = join(home, 'projects/x');
    try {
      expect(run(`cat ${join(home, 'projects/x')}/marker`).decision).toBe('allowed');
    } finally {
      if (prev === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = prev;
    }
    expect(run(`ls ${join(home, 'projects/x')}`).decision).toBe('allowed');
  });
});

describe('the other sandboxes read the same list', () => {
  it('the runs sandbox masks every sign-in folder, a folder made by a glob and an account folder', () => {
    const home = fakeHome();
    const acct = join(home, 'chosen/claude-acct');
    mkdirSync(acct, { recursive: true });
    const masked = maskedPaths({
      runnerRoot: join(home, '.aom-runner'),
      realHome: home,
      uid: 0,
      systemMasks: [],
      signInDirs: [acct],
    });
    for (const d of ['.gemini', '.gemini-gw-a', '.codex-gw-a', '.claude-gw-a', '.local/share/opencode'])
      expect(masked).toContain(join(home, d));
    expect(masked).toContain(acct);
    expect(masked).not.toContain(join(home, 'projects/x'));
  });

  it('the macOS DevOps profile denies the list, keeps ~/.ssh readable at the outer level', () => {
    const home = '/Users/o';
    const base = {
      home,
      readPaths: [],
      writePaths: [],
      proxyPort: 1,
      hiddenReads: [`${home}/.ssh`, `${home}/.codex`, `${home}/.config/opencode`, '/Users/o/custom-codex'],
      hiddenReadPatterns: macHiddenReadPatterns(home),
    };
    const outer = macDevopsProfile({ ...base, level: 'outer' });
    expect(outer).toContain('(subpath "/Users/o/.codex")');
    expect(outer).toContain('(subpath "/Users/o/custom-codex")');
    expect(outer).toContain('claude-gw-');
    const deny = outer.split('\n').filter((l) => l.startsWith('(deny file-read*'));
    expect(deny.join('\n')).not.toContain('"/Users/o/.ssh"');
    expect(macDevopsProfile({ ...base, level: 'inner' })).toContain('(subpath "/Users/o/.ssh")');
  });

  it('the macOS scoped profile text denies the account folders, moved folders and the globs', () => {
    const reads = macHiddenReads(
      '/runner',
      '/Users/o',
      { CODEX_HOME: '/Users/o/cx', GEMINI_CLI_HOME: '/Users/o/g', XDG_DATA_HOME: '/Users/o/xd' },
      ['/Users/o/accounts/claude-work'],
    );
    const text = macScopedProfile({
      mounts: [{ kind: 'bind', dest: '/runner/agents/a/home' }],
      fileDests: [],
      hiddenReads: reads,
      hiddenReadPatterns: macHiddenReadPatterns('/Users/o'),
      home: '/Users/o',
      proxyPort: 1,
    });
    for (const p of [
      '/Users/o/cx',
      '/Users/o/g/.gemini',
      '/Users/o/xd/opencode',
      '/Users/o/accounts/claude-work',
    ])
      expect(text).toContain(`(subpath "${p}")`);
    for (const g of ['claude', 'gemini', 'codex']) expect(text).toContain(`${g}-gw-[^/]+`);
  });
});
