import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import {
  configSignInFolders,
  rememberConfigFolders,
  signInBackfill,
} from '../src/adapters/account-folders.ts';
import { ALIAS_BLOCK_END, ALIAS_BLOCK_START } from '../src/adapters/claude-account-provision.ts';
import { ownerSignInDirs, resetOwnerSignInDirs, setOwnerSignInDirs } from '../src/devops/home-secrets.ts';
import {
  readSignInMemory,
  recordSignInFolders,
  SIGN_IN_MEMORY_WARNING,
  SignInMemory,
  signInMemoryFile,
  writeSignInMemory,
} from '../src/devops/sign-in-memory.ts';
import { makeConfig } from './helpers.ts';

/** The sign-in memory: folders that were account folders stay hidden after the account goes. */

const made: string[] = [];
const tmp = (p: string): string => {
  const d = mkdtempSync(join(tmpdir(), p));
  made.push(d);
  return d;
};
afterAll(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true });
});
afterEach(() => resetOwnerSignInDirs());

function memoryOf(o: { home?: string; open?: string[] } = {}) {
  const secrets = join(tmp('sim-data-'), 'secrets');
  const warnings: string[] = [];
  const m = new SignInMemory({
    file: signInMemoryFile(secrets),
    home: o.home ?? tmp('sim-home-'),
    openRoots: () => o.open ?? [],
    log: (w) => warnings.push(w),
  });
  return { m, file: signInMemoryFile(secrets), warnings };
}

describe('the file', () => {
  it('holds absolute folder paths and the tool only, written 0600, and survives a new instance (update)', () => {
    const acct = tmp('sim-acct-');
    writeFileSync(join(acct, 'auth.json'), '{"tokens":{"access_token":"SECRET-TOKEN-1"}}');
    const { m, file } = memoryOf();
    m.load([{ path: acct, tool: 'codex' }]);
    const text = readFileSync(file, 'utf8');
    expect(text).not.toContain('SECRET-TOKEN-1');
    const parsed = JSON.parse(text) as { version: number; folders: Array<Record<string, unknown>> };
    expect(parsed.version).toBe(1);
    for (const e of parsed.folders) {
      expect(Object.keys(e).sort()).toEqual(['path', 'tool']);
      expect(isAbsolute(e.path as string)).toBe(true);
    }
    expect(statSync(file).mode & 0o777).toBe(0o600);
    // a fresh instance (a new runner version) reads it and hides the folder
    const next = new SignInMemory({ file, home: tmp('sim-home-'), openRoots: () => [] });
    next.load([]);
    expect(next.targets([])).toContain(acct);
  });

  it('a newer version with extra fields is read, bad entries are skipped one by one', () => {
    const file = join(tmp('sim-'), 'sign-in-folders.json');
    writeFileSync(
      file,
      JSON.stringify({
        version: 2,
        extra: { x: 1 },
        folders: [
          { path: '/srv/a', tool: 'claude', added: 'x' },
          { path: 'relative/b', tool: 'codex' },
          { path: '/srv/../srv/c', tool: 'codex' },
          { path: '/srv/d', tool: 'newtool' },
          7,
        ],
      }),
    );
    expect(readSignInMemory(file)).toEqual({
      folders: [
        { path: '/srv/a', tool: 'claude' },
        { path: '/srv/d', tool: 'unknown' },
      ],
    });
  });

  it('a write merges with what another process wrote (the CLI and the runner keep each other entries)', () => {
    const file = join(tmp('sim-'), 'secrets', 'sign-in-folders.json');
    writeSignInMemory(file, [{ path: '/srv/one', tool: 'claude' }]);
    expect(recordSignInFolders(file, [{ path: '/srv/two', tool: 'gemini' }])).toBe(true);
    expect(recordSignInFolders(file, [{ path: '/srv/two', tool: 'gemini' }])).toBe(false);
    expect(readSignInMemory(file).folders.map((f) => f.path)).toEqual(['/srv/one', '/srv/two']);
    expect(existsSync(dirname(file))).toBe(true);
  });
});

describe('fail safe: a missing, empty, damaged or unreadable file', () => {
  const cases: Array<[string, (file: string) => void, boolean]> = [
    ['missing', () => undefined, false],
    ['empty', (f) => writeFileSync(f, ''), true],
    ['invalid JSON', (f) => writeFileSync(f, '{"folders": [ {"path": '), true],
    ['garbage bytes', (f) => writeFileSync(f, Buffer.from([0, 255, 1, 254, 7])), true],
    ['the wrong shape', (f) => writeFileSync(f, '[1,2,3]'), true],
  ];
  for (const [name, spoil, warns] of cases)
    it(`${name}: warns without a path, keeps the registered folders, writes a valid file`, () => {
      const live = tmp('sim-live-');
      const { m, file, warnings } = memoryOf();
      mkdirSync(dirname(file), { recursive: true });
      spoil(file);
      m.load([{ path: live, tool: 'claude' }]);
      expect(warnings).toEqual(warns ? [SIGN_IN_MEMORY_WARNING] : []);
      for (const w of warnings) expect(w).not.toContain('/');
      expect(readSignInMemory(file)).toEqual({ folders: [{ path: live, tool: 'claude' }] });
      if (warns && name !== 'empty') expect(existsSync(`${file}.damaged`)).toBe(true);
      // the live folder is always on the list through the provider, whatever the file says
      setOwnerSignInDirs(() => [live], m, 'k');
      expect(ownerSignInDirs()).toContain(live);
    });

  it.skipIf(process.getuid?.() === 0)('unreadable: warns and writes a valid file again', () => {
    const live = tmp('sim-live-');
    const { m, file, warnings } = memoryOf();
    writeSignInMemory(file, [{ path: '/srv/old', tool: 'codex' }]);
    chmodSync(file, 0o000);
    m.load([{ path: live, tool: 'gemini' }]);
    expect(warnings).toEqual([SIGN_IN_MEMORY_WARNING]);
    expect(readSignInMemory(file).folders).toContainEqual({ path: live, tool: 'gemini' });
  });
});

describe('what is hidden for a remembered folder', () => {
  it('a folder no longer live is hidden whole; a live one is left to the provider', () => {
    const { m } = memoryOf();
    m.load([
      { path: '/srv/gone', tool: 'codex' },
      { path: '/srv/live', tool: 'claude' },
    ]);
    expect(m.targets(['/srv/live'])).toEqual(['/srv/gone']);
  });

  it('the home folder, a parent of it, or a parent of an open root hides only the tool login files', () => {
    const home = tmp('sim-home-');
    const data = join(tmp('sim-parent-'), 'data');
    const parent = dirname(data);
    const { m } = memoryOf({ home, open: [data] });
    m.load([
      { path: home, tool: 'claude' },
      { path: parent, tool: 'codex' },
      { path: '/', tool: 'unknown' },
    ]);
    setOwnerSignInDirs(() => [], m, 'k');
    const dirs = ownerSignInDirs();
    expect(dirs).toContain(join(home, '.credentials.json'));
    expect(dirs).toContain(join(home, '.claude.json'));
    expect(dirs).toContain(join(parent, 'auth.json'));
    expect(dirs).toContain('/oauth_creds.json');
    expect(dirs).not.toContain(home);
    expect(dirs).not.toContain(parent);
    expect(dirs).not.toContain('/');
  });

  it('a folder gone from disk stays on the list, so it is hidden again the moment it comes back', () => {
    const acct = join(tmp('sim-'), 'acct');
    mkdirSync(acct);
    const { m } = memoryOf();
    m.load([{ path: acct, tool: 'gemini' }]);
    rmSync(acct, { recursive: true });
    expect(m.targets([])).toContain(acct);
    mkdirSync(acct);
    expect(m.targets([])).toContain(acct);
  });

  it('a folder another process recorded is picked up at the next call', () => {
    const { m, file } = memoryOf();
    m.load([]);
    recordSignInFolders(file, [{ path: '/srv/from-cli', tool: 'claude' }]);
    expect(m.targets([])).toContain('/srv/from-cli');
  });
});

describe('the one list (home-secrets)', () => {
  it('two pairings add to each other; a call without a key replaces only the default slot', () => {
    setOwnerSignInDirs(() => ['/srv/a'], undefined, '/data/one');
    setOwnerSignInDirs(() => ['/srv/b'], undefined, '/data/two');
    setOwnerSignInDirs(() => ['/srv/c']);
    setOwnerSignInDirs(() => []);
    expect(ownerSignInDirs().sort()).toEqual(['/srv/a', '/srv/b']);
  });

  it('a broken memory keeps the live folders; a broken provider keeps the remembered ones', () => {
    setOwnerSignInDirs(
      () => ['/srv/live'],
      {
        targets: () => {
          throw new Error('boom');
        },
      },
      'x',
    );
    setOwnerSignInDirs(
      () => {
        throw new Error('boom');
      },
      { targets: () => ['/srv/old'] },
      'y',
    );
    expect(ownerSignInDirs().sort()).toEqual(['/srv/live', '/srv/old']);
  });

  it('a remembered folder the session works in is left out, as for a live one', () => {
    setOwnerSignInDirs(() => [], { targets: () => ['/srv/old'] }, 'x');
    expect(ownerSignInDirs(['/srv/old/inner'])).toEqual([]);
  });
});

describe('back-fill from the runner own records', () => {
  it('state-file keys, agent copy folder names and the Claude marked alias block', () => {
    const home = tmp('sim-home-');
    const root = tmp('sim-data-');
    const agents = join(root, 'agents');
    const custom = join(home, 'work', 'claude-b');
    writeFileSync(
      join(home, '.bashrc'),
      [
        "alias claude-gw-out='CLAUDE_CONFIG_DIR=/etc/outside claude'",
        ALIAS_BLOCK_START,
        "alias claude-gw-b='CLAUDE_CONFIG_DIR=~/work/claude-b claude'",
        "alias claude-gw-bad='CLAUDE_CONFIG_DIR=/etc claude'",
        ALIAS_BLOCK_END,
        '',
      ].join('\n'),
    );
    writeFileSync(join(root, 'codex-accounts-state.json'), JSON.stringify({ old: {}, 'Bad Key': {} }));
    mkdirSync(join(agents, 'a1', 'gemini-acct-old'), { recursive: true });
    const got = signInBackfill({ root, agents }, home);
    expect(got).toContainEqual({ path: custom, tool: 'claude' });
    expect(got).toContainEqual({ path: join(home, '.codex-gw-old'), tool: 'codex' });
    expect(got).toContainEqual({ path: join(home, '.gemini-gw-old', '.gemini'), tool: 'gemini' });
    expect(got.map((f) => f.path)).not.toContain('/etc');
    expect(got.map((f) => f.path)).not.toContain('/etc/outside');
    expect(got.some((f) => f.path.includes('Bad Key'))).toBe(false);
  });

  it('nothing to find: nothing added', () => {
    const root = tmp('sim-data-');
    expect(signInBackfill({ root, agents: join(root, 'agents') }, tmp('sim-home-'))).toEqual([]);
  });
});

describe('the folders the configuration names', () => {
  it('Claude config dirs (a token entry that keeps one too), default folders, Codex and Gemini named and main folders', () => {
    const home = '/home/u';
    const got = configSignInFolders(
      {
        runtimes: {
          'claude-code': {
            accounts: [
              { key: 'a', source: 'config_dir', configDir: '~/work/a' },
              { key: 'b', source: 'config_dir' },
              { key: 't', source: 'token', configDir: '/srv/t' },
              { key: 'u', source: 'token' },
            ],
          },
          codex: { loginDir: '/srv/codex-main', accounts: [{ key: 'c', loginDir: '/srv/codex-c' }] },
          gemini: { accounts: [{ key: 'g' }] },
        },
      } as never,
      home,
      {},
    );
    expect(got).toEqual([
      { path: '/home/u/work/a', tool: 'claude' },
      { path: '/home/u/.claude-gw-b', tool: 'claude' },
      { path: '/srv/t', tool: 'claude' },
      { path: '/srv/codex-main', tool: 'codex' },
      { path: '/srv/codex-c', tool: 'codex' },
      { path: '/home/u/.gemini', tool: 'gemini' },
      { path: '/home/u/.gemini-gw-g/.gemini', tool: 'gemini' },
    ]);
  });

  it('rememberConfigFolders records what config.json names into the secrets folder (the CLI before a removal)', () => {
    const root = tmp('sim-data-');
    const paths = { config: join(root, 'config.json'), secrets: join(root, 'secrets') };
    writeFileSync(
      paths.config,
      JSON.stringify(
        makeConfig('http://127.0.0.1:1', {
          runtimes: {
            'claude-code': { accounts: [{ key: 'x', source: 'config_dir', configDir: '/srv/claude-x' }] },
          },
        } as never),
      ),
    );
    rememberConfigFolders(paths, '/home/u', {});
    expect(readSignInMemory(signInMemoryFile(paths.secrets)).folders).toContainEqual({
      path: '/srv/claude-x',
      tool: 'claude',
    });
    // no configuration: nothing happens, nothing throws
    expect(() =>
      rememberConfigFolders({ config: join(root, 'none.json'), secrets: paths.secrets }),
    ).not.toThrow();
  });
});
