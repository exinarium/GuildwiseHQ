import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { harvestAgentCredentials, withLock } from '../src/adapters/claude-auth.ts';
import {
  agentMainCopies,
  type CopyRuntime,
  copyGeneration,
  dropSignedOutCopies,
  harvestBlocked,
  mainSignedOut,
  noteMainSignedIn,
  noteMainSignedOut,
  removeMainCopiesLocked,
  resetCopyGenerations,
  setCopyGeneration,
  signOutGeneration,
} from '../src/adapters/login-copies.ts';
import { withFileLock } from '../src/adapters/login-lock.ts';

const tmp = (p: string) => mkdtempSync(join(tmpdir(), p));
const j = (v: unknown) => `${JSON.stringify(v)}\n`;

afterEach(() => resetCopyGenerations());

const CODEX_LOGIN = j({ tokens: { access_token: 'acc-token-1', refresh_token: 'ref-token-1' } });
const GEMINI_LOGIN = j({ access_token: 'g-acc-1', refresh_token: 'g-ref-1', expiry_date: 1 });
const CLAUDE_LOGIN = j({ claudeAiOauth: { accessToken: 'c-acc-1', refreshToken: 'c-ref-1', expiresAt: 1 } });

/** A runner root with agents ag1 and ag2 holding a copy of the main login for each runtime, plus named-account copies. */
function seedAgents(root: string): void {
  for (const id of ['ag1', 'ag2']) {
    const a = join(root, 'agents', id);
    mkdirSync(join(a, 'codex', 'aom-sessions', 's1'), { recursive: true });
    writeFileSync(join(a, 'codex', 'auth.json'), CODEX_LOGIN);
    mkdirSync(join(a, 'gemini', '.gemini'), { recursive: true });
    writeFileSync(join(a, 'gemini', '.gemini', 'oauth_creds.json'), GEMINI_LOGIN);
    writeFileSync(join(a, 'gemini', '.gemini', 'gemini-credentials.json'), GEMINI_LOGIN);
    writeFileSync(join(a, 'gemini', '.gemini', 'settings.json'), '{}\n');
    mkdirSync(join(a, 'claude'), { recursive: true });
    writeFileSync(join(a, 'claude', '.credentials.json'), CLAUDE_LOGIN);
    // named accounts: never touched
    mkdirSync(join(a, 'codex-acct-k'), { recursive: true });
    writeFileSync(join(a, 'codex-acct-k', 'auth.json'), CODEX_LOGIN);
    mkdirSync(join(a, 'gemini-acct-k', '.gemini'), { recursive: true });
    writeFileSync(join(a, 'gemini-acct-k', '.gemini', 'oauth_creds.json'), GEMINI_LOGIN);
    mkdirSync(join(a, 'claude-acct-k'), { recursive: true });
    writeFileSync(join(a, 'claude-acct-k', '.credentials.json'), CLAUDE_LOGIN);
  }
  // a session's own Codex auth.json that Codex replaced by a regular file (GWP-77)
  writeFileSync(join(root, 'agents', 'ag1', 'codex', 'aom-sessions', 's1', 'auth.json'), CODEX_LOGIN);
}

/** sha256 of every file under a folder (path → hash), for byte-identical checks. */
function hashTree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    for (const n of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, n.name);
      if (n.isDirectory()) walk(p);
      else if (n.isFile()) out[p] = createHash('sha256').update(readFileSync(p)).digest('hex');
    }
  };
  if (existsSync(dir)) walk(dir);
  return out;
}

describe('mainSignedOut', () => {
  it('codex: a missing file or one without tokens is signed out; a login or an API key is not', () => {
    const d = tmp('aom-lc-codex-');
    const f = join(d, 'auth.json');
    expect(mainSignedOut('codex', f)).toBe(true);
    writeFileSync(f, j({ tokens: {} }));
    expect(mainSignedOut('codex', f)).toBe(true);
    writeFileSync(f, CODEX_LOGIN);
    expect(mainSignedOut('codex', f)).toBe(false);
    writeFileSync(f, j({ OPENAI_API_KEY: 'sk-x' }));
    expect(mainSignedOut('codex', f)).toBe(false);
  });

  it('an unreadable or half-written main file is unknown, never signed out', () => {
    const d = tmp('aom-lc-half-');
    writeFileSync(join(d, 'auth.json'), '{"tokens": {"access_to');
    expect(mainSignedOut('codex', join(d, 'auth.json'))).toBe(false);
    writeFileSync(join(d, '.credentials.json'), '');
    expect(mainSignedOut('claude', join(d, '.credentials.json'))).toBe(false);
    // a folder where the file should be cannot be read as a file
    mkdirSync(join(d, 'dir.json'));
    expect(mainSignedOut('codex', join(d, 'dir.json'))).toBe(false);
  });

  it('gemini: neither login file with content is signed out', () => {
    const d = tmp('aom-lc-gem-');
    expect(mainSignedOut('gemini', d)).toBe(true);
    writeFileSync(join(d, 'oauth_creds.json'), '{}');
    expect(mainSignedOut('gemini', d)).toBe(true);
    writeFileSync(join(d, 'gemini-credentials.json'), GEMINI_LOGIN);
    expect(mainSignedOut('gemini', d)).toBe(false);
  });

  it('claude: a file kept without the model login is signed out', () => {
    const d = tmp('aom-lc-cl-');
    const f = join(d, '.credentials.json');
    expect(mainSignedOut('claude', f)).toBe(true);
    writeFileSync(f, j({ mcpOAuth: { 'plugin:x': { accessToken: 'm' } } }));
    expect(mainSignedOut('claude', f)).toBe(true);
    writeFileSync(f, CLAUDE_LOGIN);
    expect(mainSignedOut('claude', f)).toBe(false);
  });
});

describe('removing the main-account copies', () => {
  const MAIN_COPIES: Record<CopyRuntime, string[]> = {
    codex: ['codex/auth.json'],
    gemini: ['gemini/.gemini/oauth_creds.json', 'gemini/.gemini/gemini-credentials.json'],
    claude: ['claude/.credentials.json'],
  };

  for (const rt of ['codex', 'gemini', 'claude'] as const) {
    it(`${rt}: every agent's copy goes; named accounts and other files stay byte-identical; twice is fine`, () => {
      const root = tmp(`aom-lc-${rt}-`);
      seedAgents(root);
      const before = hashTree(join(root, 'agents'));
      expect(removeMainCopiesLocked(rt, join(root, 'agents'), { protect: [] })).toBe(
        2 * MAIN_COPIES[rt].length + (rt === 'codex' ? 1 : 0),
      );
      const after = hashTree(join(root, 'agents'));
      for (const id of ['ag1', 'ag2'])
        for (const f of MAIN_COPIES[rt]) expect(existsSync(join(root, 'agents', id, f))).toBe(false);
      if (rt === 'codex')
        expect(existsSync(join(root, 'agents', 'ag1', 'codex', 'aom-sessions', 's1', 'auth.json'))).toBe(
          false,
        );
      // everything else is unchanged
      const gone = Object.keys(before).filter((p) => !(p in after));
      for (const p of Object.keys(after)) expect(after[p]).toBe(before[p]);
      expect(
        gone.every((p) => MAIN_COPIES[rt].some((m) => p.endsWith(m)) || p.includes('aom-sessions')),
      ).toBe(true);
      // idempotent
      expect(removeMainCopiesLocked(rt, join(root, 'agents'), { protect: [] })).toBe(0);
    });
  }

  it("the person's own folders are byte-identical after every runtime's removal", () => {
    const root = tmp('aom-lc-person-');
    const home = tmp('aom-lc-home-');
    seedAgents(root);
    mkdirSync(join(home, '.codex'));
    writeFileSync(join(home, '.codex', 'auth.json'), CODEX_LOGIN);
    mkdirSync(join(home, '.gemini'));
    writeFileSync(join(home, '.gemini', 'oauth_creds.json'), GEMINI_LOGIN);
    mkdirSync(join(home, '.claude'));
    writeFileSync(join(home, '.claude', '.credentials.json'), CLAUDE_LOGIN);
    writeFileSync(join(root, 'providers.json'), j({ openai: { apiKey: 'sk-x' } }));
    const before = { ...hashTree(home), keys: hashTree(root)[join(root, 'providers.json')] };
    for (const rt of ['codex', 'gemini', 'claude'] as const)
      removeMainCopiesLocked(rt, join(root, 'agents'), { protect: [] });
    expect({ ...hashTree(home), keys: hashTree(root)[join(root, 'providers.json')] }).toEqual(before);
  });

  it('a linked copy folder is never followed; a linked copy file goes as a link only', () => {
    const root = tmp('aom-lc-link-');
    const outside = tmp('aom-lc-outside-');
    writeFileSync(join(outside, 'auth.json'), CODEX_LOGIN);
    writeFileSync(join(outside, '.credentials.json'), CLAUDE_LOGIN);
    // ag1: the codex folder itself is a link to an outside folder
    mkdirSync(join(root, 'agents', 'ag1'), { recursive: true });
    symlinkSync(outside, join(root, 'agents', 'ag1', 'codex'));
    // ag2: the claude copy is a link to an outside file
    mkdirSync(join(root, 'agents', 'ag2', 'claude'), { recursive: true });
    symlinkSync(
      join(outside, '.credentials.json'),
      join(root, 'agents', 'ag2', 'claude', '.credentials.json'),
    );
    // ag3: the agent folder is a link
    symlinkSync(outside, join(root, 'agents', 'ag3'));
    const before = hashTree(outside);
    expect(agentMainCopies('codex', join(root, 'agents'), [])).toEqual([]);
    removeMainCopiesLocked('codex', join(root, 'agents'), { protect: [] });
    expect(removeMainCopiesLocked('claude', join(root, 'agents'), { protect: [] })).toBe(1);
    expect(existsSync(join(root, 'agents', 'ag2', 'claude', '.credentials.json'))).toBe(false);
    expect(hashTree(outside)).toEqual(before);
  });

  it('a registered login folder inside an agent folder is never touched', () => {
    const root = tmp('aom-lc-protect-');
    seedAgents(root);
    const prot = join(root, 'agents', 'ag1', 'codex');
    removeMainCopiesLocked('codex', join(root, 'agents'), { protect: [prot] });
    expect(existsSync(join(prot, 'auth.json'))).toBe(true);
    expect(existsSync(join(root, 'agents', 'ag2', 'codex', 'auth.json'))).toBe(false);
  });

  it('claude: with the main file kept without its model login, the copies keep their plugin sign-ins', () => {
    const root = tmp('aom-lc-strip-');
    const f = join(root, 'agents', 'ag1', 'claude', '.credentials.json');
    mkdirSync(join(root, 'agents', 'ag1', 'claude'), { recursive: true });
    writeFileSync(
      f,
      j({ claudeAiOauth: { accessToken: 'c' }, mcpOAuth: { 'plugin:x': { accessToken: 'm' } } }),
    );
    expect(removeMainCopiesLocked('claude', join(root, 'agents'), { protect: [], keepPlugins: true })).toBe(
      1,
    );
    expect(JSON.parse(readFileSync(f, 'utf8'))).toEqual({ mcpOAuth: { 'plugin:x': { accessToken: 'm' } } });
    expect(statSync(f).mode & 0o777).toBe(0o600);
  });
});

describe('dropSignedOutCopies', () => {
  it('codex and gemini: removes the copies only without a main sign-in, and waits for the login lock', async () => {
    for (const rt of ['codex', 'gemini'] as const) {
      const root = tmp(`aom-lc-drop-${rt}-`);
      const main = tmp(`aom-lc-main-${rt}-`);
      seedAgents(root);
      const mainFile = rt === 'codex' ? join(main, 'auth.json') : main;
      if (rt === 'codex') writeFileSync(mainFile, CODEX_LOGIN);
      else writeFileSync(join(main, 'oauth_creds.json'), GEMINI_LOGIN);
      const locks = [join(main, 'a.aom-lock'), join(main, 'b.aom-lock')];
      const o = { mainFile, locks, agentsRoot: join(root, 'agents'), protect: [] };
      // a main sign-in is there: nothing goes
      expect(await dropSignedOutCopies(rt, o)).toBe(0);
      expect(
        existsSync(
          join(root, 'agents', 'ag1', rt === 'codex' ? 'codex/auth.json' : 'gemini/.gemini/oauth_creds.json'),
        ),
      ).toBe(true);
      // signed out while a prepare holds the lock: the removal waits for it
      const order: string[] = [];
      let release = () => {};
      const held = withFileLock(locks[1] as string, async () => {
        order.push('prepare');
        await new Promise<void>((r) => {
          release = r;
        });
        order.push('prepare done');
      });
      await new Promise((r) => setTimeout(r, 20));
      if (rt === 'codex') writeFileSync(mainFile, j({}));
      else writeFileSync(join(main, 'oauth_creds.json'), '');
      const drop = dropSignedOutCopies(rt, o).then((n) => {
        order.push('drop');
        return n;
      });
      await new Promise((r) => setTimeout(r, 60));
      release();
      await held;
      expect(await drop).toBeGreaterThan(0);
      expect(order).toEqual(['prepare', 'prepare done', 'drop']);
      expect(agentMainCopies(rt, join(root, 'agents'), [])).toEqual([]);
    }
  });

  it('claude: takes the credentials lock and re-checks under it', async () => {
    const root = tmp('aom-lc-drop-cl-');
    const main = tmp('aom-lc-main-cl-');
    seedAgents(root);
    const mainFile = join(main, '.credentials.json');
    const lock = join(root, 'claude-credentials.lock');
    const o = { mainFile, locks: [lock], agentsRoot: join(root, 'agents'), protect: [] };
    // the main is signed in again while the lock is held: nothing goes
    const held = withLock(lock, async () => {
      await new Promise((r) => setTimeout(r, 60));
      writeFileSync(mainFile, CLAUDE_LOGIN);
    });
    const n = dropSignedOutCopies('claude', o);
    await held;
    expect(await n).toBe(0);
    expect(existsSync(join(root, 'agents', 'ag1', 'claude', '.credentials.json'))).toBe(true);
    writeFileSync(mainFile, j({}));
    expect(await dropSignedOutCopies('claude', o)).toBe(2);
  });

  it('never throws on a missing agents folder', async () => {
    const main = tmp('aom-lc-none-');
    expect(
      await dropSignedOutCopies('codex', {
        mainFile: join(main, 'auth.json'),
        locks: [],
        agentsRoot: join(main, 'nope'),
      }),
    ).toBe(0);
  });
});

describe('the sign-out generation', () => {
  it('goes up once per sign-out after a sign-in; the page always bumps it', () => {
    expect(signOutGeneration('codex')).toBe(0);
    noteMainSignedOut('codex');
    expect(signOutGeneration('codex')).toBe(0);
    noteMainSignedIn('codex');
    noteMainSignedOut('codex');
    noteMainSignedOut('codex');
    expect(signOutGeneration('codex')).toBe(1);
    noteMainSignedOut('codex', true);
    expect(signOutGeneration('codex')).toBe(2);
    expect(signOutGeneration('gemini')).toBe(0);
  });

  for (const rt of ['codex', 'gemini', 'claude'] as const) {
    it(`${rt} harvest: a session that ran across a sign-out hands nothing back; a newer prepare's copy stays`, () => {
      const root = tmp(`aom-lc-h-${rt}-`);
      const main = tmp(`aom-lc-hm-${rt}-`);
      seedAgents(root);
      const mainFile =
        rt === 'gemini' ? main : join(main, rt === 'codex' ? 'auth.json' : '.credentials.json');
      const signIn = () =>
        rt === 'gemini'
          ? writeFileSync(join(main, 'oauth_creds.json'), GEMINI_LOGIN)
          : writeFileSync(mainFile, rt === 'codex' ? CODEX_LOGIN : CLAUDE_LOGIN);
      signIn();
      const home1 = join(root, 'agents', 'ag1', rt);
      const home2 = join(root, 'agents', 'ag2', rt);
      const copy = (h: string) =>
        join(
          h,
          rt === 'gemini' ? '.gemini/oauth_creds.json' : rt === 'codex' ? 'auth.json' : '.credentials.json',
        );
      noteMainSignedIn(rt);
      const gen = signOutGeneration(rt);
      setCopyGeneration(home1, gen);
      setCopyGeneration(home2, gen);
      const g = { mainFile, agentsRoot: join(root, 'agents'), protect: [] };
      expect(harvestBlocked(rt, { ...g, gen, home: home1 })).toBeUndefined();
      // signed out from the page and in again while both sessions ran; ag2 started again meanwhile (a newer copy)
      noteMainSignedOut(rt, true);
      setCopyGeneration(home2, signOutGeneration(rt));
      expect(harvestBlocked(rt, { ...g, gen, home: home1 })).toBe('crossed');
      expect(existsSync(copy(home1))).toBe(false);
      expect(harvestBlocked(rt, { ...g, gen, home: home2 })).toBe('crossed');
      expect(existsSync(copy(home2))).toBe(true);
      expect(copyGeneration(home2)).toBe(signOutGeneration(rt));
    });

    it(`${rt} harvest: the main gone at the end of a session removes every copy (terminal sign-out)`, () => {
      const root = tmp(`aom-lc-t-${rt}-`);
      const main = tmp(`aom-lc-tm-${rt}-`);
      seedAgents(root);
      const mainFile = rt === 'gemini' ? main : join(main, 'x.json');
      noteMainSignedIn(rt);
      const gen = signOutGeneration(rt);
      expect(
        harvestBlocked(rt, {
          mainFile,
          agentsRoot: join(root, 'agents'),
          protect: [],
          gen,
          home: join(root, 'agents', 'ag1', rt),
        }),
      ).toBe('signed-out');
      expect(agentMainCopies(rt, join(root, 'agents'), [])).toEqual([]);
      expect(signOutGeneration(rt)).toBe(gen + 1);
    });
  }

  it('claude harvest without a guard never writes a model login into a file that holds none', async () => {
    const d = tmp('aom-lc-ng-');
    const canonical = join(d, 'canon.json');
    const copy = join(d, 'copy.json');
    writeFileSync(canonical, j({ mcpOAuth: {} }));
    writeFileSync(copy, j({ claudeAiOauth: { accessToken: 'c', expiresAt: 9e12 } }));
    const r = await harvestAgentCredentials({ canonical, copy, lock: join(d, 'l.lock') });
    expect(r.login).toBe(false);
    expect(JSON.parse(readFileSync(canonical, 'utf8')).claudeAiOauth).toBeUndefined();
  });

  it('claude harvest with the guard: a canonical file kept without its login is never signed in again', async () => {
    const root = tmp('aom-lc-ch-');
    const home = tmp('aom-lc-chh-');
    seedAgents(root);
    const canonical = join(home, '.credentials.json');
    writeFileSync(canonical, j({ mcpOAuth: { 'plugin:x': { accessToken: 'old', expiresAt: 1 } } }));
    const configDir = join(root, 'agents', 'ag1', 'claude');
    writeFileSync(
      join(configDir, '.credentials.json'),
      j({
        claudeAiOauth: { accessToken: 'c', refreshToken: 'r', expiresAt: 9e12 },
        mcpOAuth: { 'plugin:x': { accessToken: 'new', expiresAt: 2 } },
      }),
    );
    const paths = {
      canonical,
      copy: join(configDir, '.credentials.json'),
      lock: join(root, 'claude-credentials.lock'),
    };
    const r = await harvestAgentCredentials(paths, {
      guard: () =>
        harvestBlocked('claude', {
          mainFile: canonical,
          agentsRoot: join(root, 'agents'),
          protect: [],
          gen: 0,
          home: configDir,
        }) !== undefined,
    });
    expect(r).toEqual({ login: false, mcp: 1 });
    const canon = JSON.parse(readFileSync(canonical, 'utf8'));
    expect(canon.claudeAiOauth).toBeUndefined();
    expect(canon.mcpOAuth['plugin:x'].accessToken).toBe('new');
    // every copy lost its model login: one with plugin sign-ins keeps those, one with nothing else is gone
    expect(JSON.parse(readFileSync(paths.copy, 'utf8'))).toEqual({
      mcpOAuth: { 'plugin:x': { accessToken: 'new', expiresAt: 2 } },
    });
    expect(existsSync(join(root, 'agents', 'ag2', 'claude', '.credentials.json'))).toBe(false);
  });
});
