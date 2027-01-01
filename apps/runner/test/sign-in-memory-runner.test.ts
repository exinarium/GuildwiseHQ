import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { homeSecretsOf, RUNNER_PRIVATE } from '../src/adapters/claude-policy.ts';
import { devopsGuardConfig } from '../src/box/devops-launch.ts';
import { macDevopsHiddenReads, macHiddenReads } from '../src/box/macos-launch.ts';
import { secretPathOf } from '../src/devops/guard.ts';
import { ownerSignInDirs, resetOwnerSignInDirs } from '../src/devops/home-secrets.ts';
import { readSignInMemory, SIGN_IN_MEMORY_WARNING, signInMemoryFile } from '../src/devops/sign-in-memory.ts';
import type { Logger } from '../src/log.ts';
import { forbiddenReadPath } from '../src/read-repos.ts';
import { Runner } from '../src/runner.ts';
import { maskedPaths, sandboxCommand } from '../src/runs/sandbox.ts';
import { homeTemp } from './bin-home.ts';
import { makeConfig } from './helpers.ts';

const bwrapOk =
  process.platform === 'linux' &&
  spawnSync('bwrap', ['--ro-bind', '/', '/', '--dev', '/dev', 'true'], { encoding: 'utf8' }).status === 0;

/**
 * A Claude Code, Codex or Gemini CLI account with a folder of its own is removed and the runner restarts with the same data
 * dir: the folder (it may still hold a working sign-in) stays on every deny list a shift gets.
 */

const made: string[] = [];
const tmp = (p: string): string => {
  const d = mkdtempSync(join(tmpdir(), p));
  made.push(d);
  return d;
};
afterAll(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

const runners: Runner[] = [];
afterEach(async () => {
  for (const r of runners.splice(0)) await r.stop().catch(() => undefined);
  resetOwnerSignInDirs();
});

type Tool = 'claude' | 'codex' | 'gemini';

/** The runtimes section with one account `x` of `tool` in `folder` (the account root), or without it. */
function runtimesWith(tool: Tool, folder: string | undefined) {
  return {
    mock: { enabled: true },
    'claude-code': {
      accounts: tool === 'claude' && folder ? [{ key: 'x', source: 'config_dir', configDir: folder }] : [],
    },
    codex: { accounts: tool === 'codex' && folder ? [{ key: 'x', loginDir: folder }] : [] },
    gemini: { accounts: tool === 'gemini' && folder ? [{ key: 'x', loginDir: folder }] : [] },
  };
}

function start(dataDir: string, runtimes: unknown, log?: Logger): Runner {
  const config = makeConfig('http://127.0.0.1:1', { runtimes } as never);
  writeFileSync(join(dataDir, 'config.json'), JSON.stringify(config));
  const r = new Runner({ config, dataDir, startupSweepMs: -1, ...(log ? { log } : {}) });
  runners.push(r);
  return r;
}

/** The login folder of the account (Gemini keeps it in `.gemini` under the account root) and a sign-in file in it. */
const loginOf = (tool: Tool, root: string): { dir: string; file: string } => {
  if (tool === 'claude') return { dir: root, file: join(root, '.credentials.json') };
  if (tool === 'codex') return { dir: root, file: join(root, 'auth.json') };
  return { dir: join(root, '.gemini'), file: join(root, '.gemini', 'oauth_creds.json') };
};

function expectHidden(dir: string, file: string, dataDir: string, home: string): void {
  expect(ownerSignInDirs()).toContain(dir);
  expect(homeSecretsOf(home)).toContain(dir);
  expect(maskedPaths({ runnerRoot: dataDir, realHome: home, systemMasks: [] })).toContain(dir);
  const cfg = devopsGuardConfig({
    paths: { root: dataDir, worktrees: join(dataDir, 'worktrees'), logs: join(dataDir, 'logs') },
    realHome: home,
    guard: { sessionRef: 's' },
    kind: 'shift',
  });
  expect(cfg?.signInDirs).toContain(dir);
  expect(secretPathOf(file, cfg as NonNullable<typeof cfg>, false)).not.toBeNull();
  expect(macHiddenReads(dataDir, home, {})).toContain(dir);
  expect(macDevopsHiddenReads(home, { cwd: '/' })).toContain(dir);
  expect(forbiddenReadPath(dir, dataDir, home)).toBe(true);
}

describe('a removed account folder stays hidden after a restart', () => {
  for (const tool of ['claude', 'codex', 'gemini'] as const)
    it(`${tool}: removed, restarted, still denied in the sandbox, the DevOps guard and the macOS lists`, async () => {
      const home = tmp('sim-home-');
      const dataDir = tmp('sim-data-');
      const root = join(tmp('sim-acct-'), 'acct');
      const { dir, file } = loginOf(tool, root);
      mkdirSync(dir, { recursive: true });
      writeFileSync(file, '{"token":"STILL-WORKS"}');
      const first = start(dataDir, runtimesWith(tool, root));
      expect(ownerSignInDirs()).toContain(dir);
      await first.stop().catch(() => undefined);
      resetOwnerSignInDirs();
      // restart with the account removed from the configuration, same data dir
      start(dataDir, runtimesWith(tool, undefined));
      expectHidden(dir, file, dataDir, home);
      const text = readFileSync(signInMemoryFile(join(dataDir, 'secrets')), 'utf8');
      expect(text).not.toContain('STILL-WORKS');
    });

  it('a Claude account switched to a token keeps its folder hidden', () => {
    const dataDir = tmp('sim-data-');
    const folder = join(tmp('sim-acct-'), 'claude-t');
    mkdirSync(folder, { recursive: true });
    start(dataDir, {
      mock: { enabled: true },
      'claude-code': { accounts: [{ key: 't', source: 'token', configDir: folder }] },
    });
    expect(ownerSignInDirs()).toContain(folder);
  });

  it('a folder registered again is live again (whole folder) and a re-created one is masked at the next shift', async () => {
    const home = tmp('sim-home-');
    const dataDir = tmp('sim-data-');
    const root = join(tmp('sim-acct-'), 'acct');
    mkdirSync(root, { recursive: true });
    const first = start(dataDir, runtimesWith('codex', root));
    await first.stop().catch(() => undefined);
    resetOwnerSignInDirs();
    start(dataDir, runtimesWith('codex', undefined));
    rmSync(root, { recursive: true });
    expect(ownerSignInDirs()).toContain(root);
    mkdirSync(root);
    expect(maskedPaths({ runnerRoot: dataDir, realHome: home, systemMasks: [] })).toContain(root);
  });
});

describe('start-up with no saved list', () => {
  it('back-fills the folders the runner own records name (accounts removed before this version)', () => {
    const dataDir = tmp('sim-data-');
    writeFileSync(join(dataDir, 'codex-accounts-state.json'), JSON.stringify({ old: {} }));
    mkdirSync(join(dataDir, 'agents', 'a1', 'gemini-acct-gone'), { recursive: true });
    start(dataDir, { mock: { enabled: true } });
    const saved = readSignInMemory(signInMemoryFile(join(dataDir, 'secrets'))).folders.map((f) => f.path);
    expect(ownerSignInDirs().some((p) => p.endsWith('/.codex-gw-old'))).toBe(true);
    expect(saved.some((p) => p.endsWith('/.codex-gw-old'))).toBe(true);
    expect(saved.some((p) => p.endsWith('/.gemini-gw-gone/.gemini'))).toBe(true);
  });
});

describe('the saved list itself is out of reach of every shift', () => {
  it('it lives in the secrets folder: denied to the Claude sandbox, the runs sandbox, the DevOps guard and macOS', () => {
    const home = tmp('sim-home-');
    const dataDir = tmp('sim-data-');
    start(dataDir, { mock: { enabled: true } });
    const file = signInMemoryFile(join(dataDir, 'secrets'));
    expect(file).toBe(join(dataDir, 'secrets', 'sign-in-folders.json'));
    expect(RUNNER_PRIVATE).toContain('secrets');
    expect(maskedPaths({ runnerRoot: dataDir, realHome: home, systemMasks: [] })).toContain(dataDir);
    expect(macHiddenReads(dataDir, home, {})).toContain(dataDir);
    const cfg = devopsGuardConfig({
      paths: { root: dataDir, worktrees: join(dataDir, 'worktrees'), logs: join(dataDir, 'logs') },
      realHome: home,
      guard: { sessionRef: 's' },
      kind: 'shift',
    });
    expect(cfg?.secretRoots).toContain(join(dataDir, 'secrets'));
    expect(secretPathOf(file, cfg as NonNullable<typeof cfg>, false)).not.toBeNull();
    // the store is never on the sign-in list itself (bwrap could not mount over a file in a masked folder)
    expect(ownerSignInDirs()).not.toContain(file);
  });
});

describe('a runner update reads the list the previous version wrote', () => {
  it('a version-1 file, and one from a newer version with extra fields, keep their folders hidden in a fresh runner', () => {
    const home = tmp('sim-home-');
    for (const version of [1, 2]) {
      const dataDir = tmp('sim-data-');
      const dir = join(tmp('sim-acct-'), 'claude-old');
      mkdirSync(dir, { recursive: true });
      mkdirSync(join(dataDir, 'secrets'), { recursive: true });
      writeFileSync(
        signInMemoryFile(join(dataDir, 'secrets')),
        JSON.stringify({ version, written: 'later', folders: [{ path: dir, tool: 'claude', extra: 1 }] }),
      );
      start(dataDir, { mock: { enabled: true } });
      expect(ownerSignInDirs(), `version ${version}`).toContain(dir);
      expect(maskedPaths({ runnerRoot: dataDir, realHome: home, systemMasks: [] })).toContain(dir);
      resetOwnerSignInDirs();
    }
  });
});

describe('the runner starts with a missing, empty, damaged or unreadable list', () => {
  const asRoot = typeof process.getuid === 'function' && process.getuid() === 0;
  const cases: Array<[string, ((file: string) => void) | undefined, boolean]> = [
    ['missing', undefined, false],
    ['empty', (f) => writeFileSync(f, ''), true],
    ['invalid JSON', (f) => writeFileSync(f, '{"version":1,"folders":['), true],
    ['garbage bytes', (f) => writeFileSync(f, Buffer.from([0xff, 0xfe, 0x00, 0x13, 0x88])), true],
    ['unreadable', (f) => (writeFileSync(f, '{}'), chmodSync(f, 0o000)), true],
  ];
  for (const [name, spoil, warns] of cases)
    it.skipIf(name === 'unreadable' && asRoot)(
      `${name}: starts, ${warns ? 'warns, ' : ''}hides the registered folders and writes a valid file`,
      () => {
        const dataDir = tmp('sim-data-');
        const file = signInMemoryFile(join(dataDir, 'secrets'));
        mkdirSync(join(dataDir, 'secrets'), { recursive: true });
        spoil?.(file);
        const root = join(tmp('sim-acct-'), 'acct');
        mkdirSync(root, { recursive: true });
        const warnings: string[] = [];
        const log: Logger = { info() {}, error() {}, warn: (m) => warnings.push(m) };
        start(dataDir, runtimesWith('codex', root), log);
        expect(ownerSignInDirs()).toContain(root);
        expect(warnings.includes(SIGN_IN_MEMORY_WARNING)).toBe(warns);
        // the warning never names a folder
        for (const w of warnings) expect(w).not.toContain(root);
        if (name === 'unreadable') chmodSync(file, 0o600);
        const r = readSignInMemory(file);
        expect(r.problem).toBeUndefined();
        expect(r.folders.map((f) => f.path)).toContain(root);
        expect(JSON.parse(readFileSync(file, 'utf8')).version).toBe(1);
      },
    );
});

describe('a remembered home folder or too-broad path is never hidden whole', () => {
  it('only the tool login files under it join the list', () => {
    const dataDir = tmp('sim-data-');
    const parent = join(dataDir, '..');
    const home = homedir();
    mkdirSync(join(dataDir, 'secrets'), { recursive: true });
    writeFileSync(
      signInMemoryFile(join(dataDir, 'secrets')),
      JSON.stringify({
        version: 1,
        folders: [
          { path: home, tool: 'claude' },
          { path: join(parent), tool: 'codex' },
          { path: '/', tool: 'gemini' },
        ],
      }),
    );
    start(dataDir, { mock: { enabled: true } });
    const list = ownerSignInDirs();
    expect(list).not.toContain(home);
    expect(list).not.toContain(join(parent));
    expect(list).not.toContain('/');
    expect(list).toContain(join(home, '.credentials.json'));
    expect(list).toContain(join(home, '.claude.json'));
    expect(list).toContain(join(parent, 'auth.json'));
    expect(list).toContain('/oauth_creds.json');
  });
});

describe.skipIf(!bwrapOk)('a removed account folder after a restart (real bubblewrap)', () => {
  for (const tool of ['claude', 'codex', 'gemini'] as const)
    it(`${tool}: a shift cannot read the sign-in, and still reads an ordinary folder`, async () => {
      const base = homeTemp('sim-real-');
      const home = join(base, 'home');
      const dataDir = join(base, 'runner');
      mkdirSync(dataDir, { recursive: true });
      const root = join(base, 'chosen', 'acct');
      const { dir, file } = loginOf(tool, root);
      mkdirSync(dir, { recursive: true });
      writeFileSync(file, 'SECRET');
      const open = join(base, 'projects', 'x');
      mkdirSync(open, { recursive: true });
      writeFileSync(join(open, 'marker'), 'SECRET');
      const first = start(dataDir, runtimesWith(tool, root));
      await first.stop().catch(() => undefined);
      resetOwnerSignInDirs();
      start(dataDir, runtimesWith(tool, undefined));
      const runTmp = join(base, 'tmp');
      mkdirSync(runTmp, { recursive: true });
      const sh = (script: string) => {
        const c = sandboxCommand(
          { runnerRoot: dataDir, realHome: home, worktrees: [], cacheRoot: runTmp, runTmp, network: 'none' },
          ['bash', '-c', script],
        );
        return spawnSync(c.cmd, c.args, { encoding: 'utf8' });
      };
      expect(sh(`cat '${join(open, 'marker')}'`).stdout).toBe('SECRET');
      const read = sh(`cat '${file}'`);
      expect(read.status).not.toBe(0);
      expect(read.stdout).not.toContain('SECRET');
      expect(existsSync(file)).toBe(true);
    });
});
