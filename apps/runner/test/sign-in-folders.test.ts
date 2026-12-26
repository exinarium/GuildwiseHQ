import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { homeSecretsOf } from '../src/adapters/claude-policy.ts';
import { codexFilesystem } from '../src/adapters/codex.ts';
import { devopsGuardConfig } from '../src/box/devops-launch.ts';
import { macDevopsHiddenReads, macHiddenReadPatterns, macHiddenReads } from '../src/box/macos-launch.ts';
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
  ownerSignInDirs,
  setOwnerSignInDirs,
} from '../src/devops/home-secrets.ts';
import { maskedPaths } from '../src/runs/sandbox.ts';
import { harnessMounts } from '../src/sandbox/harness-sandbox.ts';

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

describe('the macOS DevOps and CEO profiles deny the owner-chosen and moved sign-in folders', () => {
  const home = '/Users/o';
  const owner = ['/Users/o/work/claude-acct', '/Users/o/logins/codex', '/Users/o/logins/codex-b'];
  const env = { CLAUDE_CONFIG_DIR: '/Users/o/cc', CODEX_HOME: '/Users/o/cx' };
  const profile = (o: Partial<Parameters<typeof macDevopsProfile>[0]>, hiddenReads: string[]) =>
    macDevopsProfile({
      level: 'outer',
      home,
      readPaths: ['/Users/o/work', '/Users/o/logins'],
      writePaths: [],
      proxyPort: 1,
      hiddenReads,
      hiddenReadPatterns: macHiddenReadPatterns(home),
      ...o,
    });
  const lines = (text: string) => text.split('\n');
  const levels: Array<[string, Partial<Parameters<typeof macDevopsProfile>[0]>]> = [
    ['outer', { level: 'outer' }],
    ['inner', { level: 'inner' }],
    ['release prep', { level: 'outer', releasePrep: { gitPointers: ['/Users/o/work/.git'] } }],
    ['CEO read box', { level: 'outer', gitCredentials: false }],
  ];

  it.each(levels)(
    '%s: one deny after the last read allow holds every named and custom login folder',
    (_n, o) => {
      setOwnerSignInDirs(() => owner);
      try {
        const text = profile(o, macDevopsHiddenReads(home, env));
        const ls = lines(text);
        const lastAllow = ls.map((l) => l.startsWith('(allow file-read*')).lastIndexOf(true);
        const deny = ls.findIndex(
          (l) => l.startsWith('(deny file-read*') && l.includes('(subpath "/Users/o/work/claude-acct")'),
        );
        expect(lastAllow).toBeGreaterThanOrEqual(0);
        expect(deny).toBeGreaterThan(lastAllow);
        for (const p of [...owner, '/Users/o/cc', '/Users/o/cx'])
          expect(ls[deny]).toContain(`(subpath "${p}")`);
      } finally {
        setOwnerSignInDirs(() => []);
      }
    },
  );

  it('with no owner folder and no moved folder nothing else changes: the same lines, ~/.ssh still readable at the outer level', () => {
    setOwnerSignInDirs(() => []);
    const before = homeSecretPaths(home, { env: captureSignInEnv({ cwd: '/' }) });
    const reads = macDevopsHiddenReads(home, { cwd: '/' });
    expect([...reads].sort()).toEqual([...before].sort());
    for (const [, o] of levels) expect(profile(o, reads)).toBe(profile(o, before));
    const deny = lines(profile({ level: 'outer' }, reads)).filter((l) => l.startsWith('(deny file-read*'));
    expect(deny.join('\n')).not.toContain('"/Users/o/.ssh"');
    expect(deny.join('\n')).not.toContain('"/Users/o/.gitconfig"');
  });

  it('the scoped profile denies the same named and custom login folders', () => {
    setOwnerSignInDirs(() => owner);
    try {
      const text = macScopedProfile({
        mounts: [{ kind: 'bind', dest: '/runner/agents/a/home' }],
        fileDests: [],
        hiddenReads: macHiddenReads('/runner', home, env, []),
        hiddenReadPatterns: macHiddenReadPatterns(home),
        home,
        proxyPort: 1,
      });
      for (const p of [...owner, '/Users/o/cc', '/Users/o/cx']) expect(text).toContain(`(subpath "${p}")`);
    } finally {
      setOwnerSignInDirs(() => []);
    }
  });
});

describe('owner-chosen account folders (GWP-574 rework)', () => {
  it('every deny list reads the registered account folders, minus a folder the session works in', () => {
    const home = fakeHome();
    const acct = join(home, 'chosen/codex-acct');
    const own = join(home, 'chosen/gemini-own');
    mkdirSync(acct, { recursive: true });
    mkdirSync(own, { recursive: true });
    setOwnerSignInDirs(() => [acct, own]);
    try {
      expect(ownerSignInDirs()).toEqual([acct, own]);
      expect(ownerSignInDirs([own])).toEqual([acct]);
      expect(ownerSignInDirs([join(own, 'inner')])).toEqual([acct]);
      expect(homeSecretsOf(home)).toContain(acct);
      expect(homeSecretsOf(home, undefined, [own])).not.toContain(own);
      expect(macHiddenReads(join(home, '.aom-runner'), home, {})).toContain(acct);
      const cfg = devopsGuardConfig({
        paths: { root: join(home, '.aom-runner'), worktrees: join(home, 'wt'), logs: join(home, 'logs') },
        realHome: home,
        guard: { sessionRef: 's' },
        kind: 'shift',
      });
      expect(cfg?.signInDirs).toContain(acct);
    } finally {
      setOwnerSignInDirs(() => []);
    }
  });

  it('a provider that throws adds nothing', () => {
    setOwnerSignInDirs(() => {
      throw new Error('boom');
    });
    try {
      expect(ownerSignInDirs()).toEqual([]);
    } finally {
      setOwnerSignInDirs(() => []);
    }
  });
});

describe('the DevOps guard on moved and chosen folders', () => {
  const home = fakeHome();
  const dir = join(home, 'moved/gemini/.gemini');
  mkdirSync(dir, { recursive: true });
  const cfg: GuardConfig = {
    sessionRef: 's',
    kind: 'shift',
    deleteRoots: deleteRootsFor(join(home, '.aom-runner'), '/tmp'),
    home,
    protectedBranches: [],
    approvedCommands: [],
    readOnlyScan: true,
    signInDirs: [dir],
  };
  for (const c of [
    `cat ${dir}/oauth_creds.json`,
    `ls ${dir}`,
    `find ${dir} -type f`,
    `tar czf /tmp/x.tgz ${dir}`,
    `cp -r ${dir} /tmp/y`,
    `git -C ${dir} status`,
    `docker run -v ${dir}:/x alpine ls /x`,
  ])
    it(`refuses: ${c.replace(home, '~')}`, () => {
      expect(classifyCommand(c, cfg, join(home, 'projects/x')).decision).toBe('refused');
    });
});

describe('folders bound from the home keep their secrets hidden', () => {
  it('harnessMounts masks a sign-in folder and a credential file inside a bound folder', () => {
    const home = fakeHome();
    writeFileSync(join(home, '.npmrc'), 'x');
    const cwd = join(home, 'projects/x');
    const mounts = harnessMounts({
      cwd,
      home: join(home, '.aom-runner/agents/a/home'),
      tmp: join(home, '.aom-runner/agents/a/tmp'),
      scratch: join(home, '.aom-runner/agents/a/scratch'),
      readOnlyCwd: false,
      writable: [],
      readonly: [home],
      readDirs: [],
      gitDirs: [],
      realHome: home,
    } as unknown as Parameters<typeof harnessMounts>[0]);
    const at = (dest: string) => mounts.find((m) => m.dest === dest);
    expect(at(join(home, '.codex'))?.kind).toBe('tmpfs');
    expect(at(join(home, '.gemini-gw-a'))?.kind).toBe('tmpfs');
    expect(at(join(home, '.claude-gw-a'))?.kind).toBe('tmpfs');
    expect(at(join(home, '.npmrc'))?.kind).toBe('ro-null');
    // masks come after the bind that opened the folder
    expect(mounts.findIndex((m) => m.dest === join(home, '.codex'))).toBeGreaterThan(
      mounts.findIndex((m) => m.dest === home),
    );
  });

  it('codexFilesystem denies them inside a folder the table opens, and leaves other paths alone', () => {
    const home = fakeHome();
    const fs = codexFilesystem({
      cwd: join(home, 'projects/x'),
      readOnlyCwd: false,
      sandbox: {
        home: join(home, '.aom-runner/agents/a/home'),
        scratch: join(home, '.aom-runner/agents/a/scratch'),
        tmp: join(home, '.aom-runner/agents/a/tmp'),
      },
      gitDirs: [],
      mayCommit: false,
      readDirs: [],
      addDirs: [home],
      toolchainReadPaths: [],
      aomReadPaths: [],
      codexReadPaths: [],
      realHome: home,
    });
    expect(fs[join(home, '.codex')]).toBe('deny');
    expect(fs[join(home, '.gemini-gw-a')]).toBe('deny');
    expect(fs[join(home, '.config/opencode')]).toBe('deny');
    expect(fs[home]).toBe('read');
    expect(fs[join(home, 'projects/x')]).toBeUndefined();
  });
});
