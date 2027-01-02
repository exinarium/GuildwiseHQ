import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { resetCopyGenerations } from '../src/adapters/login-copies.ts';
import { Runner } from '../src/runner.ts';
import { FakeServer } from './fake-server.ts';
import { makeConfig, waitUntil } from './helpers.ts';

const tmp = (p: string) => mkdtempSync(join(tmpdir(), p));
const j = (v: unknown) => `${JSON.stringify(v)}\n`;

const CODEX_LOGIN = j({ tokens: { access_token: 'acc-token-1', refresh_token: 'ref-token-1' } });
const GEMINI_LOGIN = j({ access_token: 'g-acc-1', refresh_token: 'g-ref-1', expiry_date: 1 });
const CLAUDE_LOGIN = j({ claudeAiOauth: { accessToken: 'c-acc-1', refreshToken: 'c-ref-1', expiresAt: 1 } });

/** Each agent of a runner data dir holds a copy of the main login of every runtime, plus named-account copies. */
function seedAgents(dataDir: string): void {
  for (const id of ['ag1', 'ag2']) {
    const a = join(dataDir, 'agents', id);
    mkdirSync(join(a, 'codex'), { recursive: true });
    writeFileSync(join(a, 'codex', 'auth.json'), CODEX_LOGIN);
    mkdirSync(join(a, 'gemini', '.gemini'), { recursive: true });
    writeFileSync(join(a, 'gemini', '.gemini', 'oauth_creds.json'), GEMINI_LOGIN);
    writeFileSync(join(a, 'gemini', '.gemini', 'gemini-credentials.json'), GEMINI_LOGIN);
    mkdirSync(join(a, 'claude'), { recursive: true });
    writeFileSync(join(a, 'claude', '.credentials.json'), CLAUDE_LOGIN);
    mkdirSync(join(a, 'codex-acct-k'), { recursive: true });
    writeFileSync(join(a, 'codex-acct-k', 'auth.json'), CODEX_LOGIN);
    mkdirSync(join(a, 'gemini-acct-k', '.gemini'), { recursive: true });
    writeFileSync(join(a, 'gemini-acct-k', '.gemini', 'oauth_creds.json'), GEMINI_LOGIN);
    mkdirSync(join(a, 'claude-acct-k'), { recursive: true });
    writeFileSync(join(a, 'claude-acct-k', '.credentials.json'), CLAUDE_LOGIN);
  }
}

const copies = (dataDir: string, runtime: 'codex' | 'gemini' | 'claude'): string[] =>
  ['ag1', 'ag2'].flatMap((id) => {
    const a = join(dataDir, 'agents', id);
    if (runtime === 'codex') return [join(a, 'codex', 'auth.json')];
    if (runtime === 'claude') return [join(a, 'claude', '.credentials.json')];
    return [
      join(a, 'gemini', '.gemini', 'oauth_creds.json'),
      join(a, 'gemini', '.gemini', 'gemini-credentials.json'),
    ];
  });

/** sha256 of every file under the named-account folders of the agents, for byte-identical checks. */
function namedAccounts(dataDir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    for (const n of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, n.name);
      if (n.isDirectory()) walk(p);
      else out[p] = createHash('sha256').update(readFileSync(p)).digest('hex');
    }
  };
  for (const id of ['ag1', 'ag2'])
    for (const k of ['codex-acct-k', 'gemini-acct-k', 'claude-acct-k']) walk(join(dataDir, 'agents', id, k));
  return out;
}

/** Main login folders for Codex and Gemini, signed in (a login file) or not (an empty folder). */
function mainFolders(signedIn: boolean): { codex: string; gemini: string } {
  const codex = tmp('aom-codex-main-');
  const gemini = tmp('aom-gemini-main-');
  if (signedIn) {
    writeFileSync(join(codex, 'auth.json'), CODEX_LOGIN);
    writeFileSync(join(gemini, 'oauth_creds.json'), GEMINI_LOGIN);
  }
  return { codex, gemini };
}

const configOf = (url: string, main: { codex: string; gemini: string }) =>
  makeConfig(url, {
    runtimes: {
      mock: { enabled: true },
      // the named account `k` the agents hold copies of is registered for every runtime
      codex: { loginDir: main.codex, accounts: [{ key: 'k', loginDir: join(main.codex, 'k') }] },
      gemini: { loginDir: main.gemini, accounts: [{ key: 'k', loginDir: join(main.gemini, 'k') }] },
      'claude-code': { accounts: [{ key: 'k', source: 'config_dir', configDir: join(main.codex, 'ck') }] },
    },
  } as never);

let server: FakeServer | undefined;
let runner: Runner | undefined;
const savedHome = process.env.HOME;

afterEach(async () => {
  await runner?.stop();
  runner = undefined;
  await server?.close();
  server = undefined;
  process.env.HOME = savedHome;
  resetCopyGenerations();
});

describe('Runner start: copies of a signed-out main login', () => {
  it('no main Codex / Gemini login: the agents copies are removed at start, named accounts stay byte-identical', async () => {
    const dataDir = tmp('aom-data-');
    seedAgents(dataDir);
    const named = namedAccounts(dataDir);
    server = await FakeServer.start();
    runner = new Runner({ config: configOf(server.url, mainFolders(false)), dataDir, startupSweepMs: -1 });
    await runner.start();
    for (const f of [...copies(dataDir, 'codex'), ...copies(dataDir, 'gemini')])
      expect(existsSync(f)).toBe(false);
    expect(namedAccounts(dataDir)).toEqual(named);
  });

  it('with a main Codex / Gemini login: nothing is removed at start', async () => {
    const dataDir = tmp('aom-data-');
    seedAgents(dataDir);
    const named = namedAccounts(dataDir);
    server = await FakeServer.start();
    runner = new Runner({ config: configOf(server.url, mainFolders(true)), dataDir, startupSweepMs: -1 });
    await runner.start();
    for (const f of [...copies(dataDir, 'codex'), ...copies(dataDir, 'gemini')])
      expect(existsSync(f)).toBe(true);
    expect(readFileSync(copies(dataDir, 'codex')[0] as string, 'utf8')).toBe(CODEX_LOGIN);
    expect(namedAccounts(dataDir)).toEqual(named);
  });

  it('copies of a named account no longer registered are removed at start; registered ones and main stay', async () => {
    const dataDir = tmp('aom-data-');
    seedAgents(dataDir);
    const named = namedAccounts(dataDir);
    const old = ['ag1', 'ag2'].flatMap((id) => {
      const a = join(dataDir, 'agents', id);
      mkdirSync(join(a, 'codex-acct-old'), { recursive: true });
      mkdirSync(join(a, 'gemini-acct-old', '.gemini'), { recursive: true });
      mkdirSync(join(a, 'claude-acct-old'), { recursive: true });
      const files = [
        join(a, 'codex-acct-old', 'auth.json'),
        join(a, 'gemini-acct-old', '.gemini', 'oauth_creds.json'),
        join(a, 'gemini-acct-old', '.gemini', 'gemini-credentials.json'),
        join(a, 'claude-acct-old', '.credentials.json'),
      ];
      for (const f of files) writeFileSync(f, CODEX_LOGIN);
      writeFileSync(join(a, 'gemini-acct-old', '.gemini', 'settings.json'), '{}\n');
      return files;
    });
    server = await FakeServer.start();
    runner = new Runner({ config: configOf(server.url, mainFolders(true)), dataDir, startupSweepMs: -1 });
    await runner.start();
    for (const f of old) expect(existsSync(f), f).toBe(false);
    // only the login files go: the folder and the runner's own setup in it stay
    expect(existsSync(join(dataDir, 'agents', 'ag1', 'gemini-acct-old', '.gemini', 'settings.json'))).toBe(
      true,
    );
    expect(namedAccounts(dataDir)).toEqual(named);
    for (const f of [...copies(dataDir, 'codex'), ...copies(dataDir, 'gemini'), ...copies(dataDir, 'claude')])
      expect(existsSync(f)).toBe(true);
  });
});

describe('Runner: the main login signed out at a check', () => {
  it('codex and gemini: the registry seeing the main login gone removes the agents copies', async () => {
    const dataDir = tmp('aom-data-');
    seedAgents(dataDir);
    const named = namedAccounts(dataDir);
    const main = mainFolders(true);
    server = await FakeServer.start();
    runner = new Runner({ config: configOf(server.url, main), dataDir, startupSweepMs: -1 });
    const r = runner;
    expect(r.codexAccounts.main.auth.state).not.toBe('none');
    // a terminal sign-out: the main login file goes, the next check sees it
    rmSync(join(main.codex, 'auth.json'));
    expect(r.codexAccounts.main.refreshPresence()).toBe(true);
    await waitUntil(
      () => copies(dataDir, 'codex').every((f) => !existsSync(f)),
      10_000,
      'codex copies removed',
    );
    for (const f of copies(dataDir, 'gemini')) expect(existsSync(f)).toBe(true);
    rmSync(join(main.gemini, 'oauth_creds.json'));
    expect(r.geminiAccounts.main.refreshPresence()).toBe(true);
    await waitUntil(
      () => copies(dataDir, 'gemini').every((f) => !existsSync(f)),
      10_000,
      'gemini copies removed',
    );
    expect(namedAccounts(dataDir)).toEqual(named);
  });
});

describe('Runner.dropCopies', () => {
  it('codex and gemini: removed with no main login, kept with one', async () => {
    const dataDir = tmp('aom-data-');
    seedAgents(dataDir);
    const main = mainFolders(true);
    runner = new Runner({ config: configOf('ws://127.0.0.1:9', main), dataDir });
    expect(await runner.dropCopies('codex')).toBe(0);
    expect(await runner.dropCopies('gemini')).toBe(0);
    for (const f of [...copies(dataDir, 'codex'), ...copies(dataDir, 'gemini')])
      expect(existsSync(f)).toBe(true);
    rmSync(join(main.codex, 'auth.json'));
    rmSync(join(main.gemini, 'oauth_creds.json'));
    expect(await runner.dropCopies('codex')).toBe(2);
    expect(await runner.dropCopies('gemini')).toBe(4);
    for (const f of [...copies(dataDir, 'codex'), ...copies(dataDir, 'gemini')])
      expect(existsSync(f)).toBe(false);
    // idempotent
    expect(await runner.dropCopies('codex')).toBe(0);
  });

  it('claude shared main login: removed when ~/.claude holds no login, kept with one; ~/.claude and named accounts untouched', async () => {
    const home = tmp('aom-home-');
    process.env.HOME = home;
    mkdirSync(join(home, '.claude'), { recursive: true });
    writeFileSync(join(home, '.claude', '.credentials.json'), CLAUDE_LOGIN);
    const dataDir = tmp('aom-data-');
    seedAgents(dataDir);
    const named = namedAccounts(dataDir);
    runner = new Runner({ config: configOf('ws://127.0.0.1:9', mainFolders(true)), dataDir });
    expect(await runner.dropCopies('claude')).toBe(0);
    for (const f of copies(dataDir, 'claude')) expect(existsSync(f)).toBe(true);
    // the person signed out in a terminal: the file is kept without a login
    const signedOut = j({ mcpOAuth: {} });
    writeFileSync(join(home, '.claude', '.credentials.json'), signedOut);
    await runner.dropCopies('claude');
    for (const f of copies(dataDir, 'claude')) {
      const left = existsSync(f) ? readFileSync(f, 'utf8') : '';
      expect(left).not.toContain('c-ref-1');
    }
    expect(readFileSync(join(home, '.claude', '.credentials.json'), 'utf8')).toBe(signedOut);
    expect(namedAccounts(dataDir)).toEqual(named);
    // codex and gemini copies are not touched by a Claude sign-out
    for (const f of [...copies(dataDir, 'codex'), ...copies(dataDir, 'gemini')])
      expect(existsSync(f)).toBe(true);
  });
});
