import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  type CredentialPaths,
  harvestAgentCredentials,
  loginOrigin,
  prepareAgentCredentials,
  resetLoginLineage,
  sameClaudeAccount,
  withLock,
} from '../src/adapters/claude-auth.ts';
import { CodexAdapter } from '../src/adapters/codex.ts';
import { GeminiAdapter } from '../src/adapters/gemini.ts';
import { CODEX_DEF, GEMINI_DEF } from '../src/adapters/login-accounts.ts';
import {
  accountHomeName,
  agentCopies,
  type CopyRuntime,
  harvestBlocked,
  noteAccountRemoved,
  removeAccountCopiesLocked,
  resetCopyGenerations,
  signOutGeneration,
  sweepUnregisteredCopies,
} from '../src/adapters/login-copies.ts';
import { withLoginLock } from '../src/adapters/login-lock.ts';

const tmp = (p: string) => mkdtempSync(join(tmpdir(), p));
const j = (v: unknown) => `${JSON.stringify(v)}\n`;

afterEach(() => {
  resetCopyGenerations();
  resetLoginLineage();
});

const LOGIN = j({ tokens: { access_token: 'a', refresh_token: 'r' } });
const KEYS = ['work', 'home'];

/** Three agents, each with copies of main and of named accounts `work` and `home` for every runtime. */
function seed(root: string): void {
  for (const id of ['ag1', 'ag2', 'ag3']) {
    const a = join(root, 'agents', id);
    for (const acct of ['main', ...KEYS]) {
      const codex = acct === 'main' ? 'codex' : `codex-acct-${acct}`;
      const gemini = acct === 'main' ? 'gemini' : `gemini-acct-${acct}`;
      const claude = acct === 'main' ? 'claude' : `claude-acct-${acct}`;
      mkdirSync(join(a, codex, 'aom-sessions', 's1'), { recursive: true });
      writeFileSync(join(a, codex, 'auth.json'), LOGIN);
      writeFileSync(join(a, codex, 'aom-sessions', 's1', 'auth.json'), LOGIN);
      mkdirSync(join(a, gemini, '.gemini'), { recursive: true });
      writeFileSync(join(a, gemini, '.gemini', 'oauth_creds.json'), LOGIN);
      writeFileSync(join(a, gemini, '.gemini', 'gemini-credentials.json'), LOGIN);
      writeFileSync(join(a, gemini, '.gemini', 'settings.json'), '{}\n');
      mkdirSync(join(a, claude), { recursive: true });
      writeFileSync(join(a, claude, '.credentials.json'), LOGIN);
    }
  }
}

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

const copyFilesOf = (root: string, rt: CopyRuntime, key: string): string[] =>
  ['ag1', 'ag2', 'ag3'].flatMap((id) => {
    const a = join(root, 'agents', id);
    if (rt === 'codex')
      return [
        join(a, `codex-acct-${key}`, 'auth.json'),
        join(a, `codex-acct-${key}`, 'aom-sessions', 's1', 'auth.json'),
      ];
    if (rt === 'claude') return [join(a, `claude-acct-${key}`, '.credentials.json')];
    return [
      join(a, `gemini-acct-${key}`, '.gemini', 'oauth_creds.json'),
      join(a, `gemini-acct-${key}`, '.gemini', 'gemini-credentials.json'),
    ];
  });

describe('removing a named account: the agents copies of it', () => {
  for (const rt of ['codex', 'gemini', 'claude'] as const)
    it(`${rt}: only the removed account's copies go, in every agent; everything else is byte-identical`, () => {
      const root = tmp('aom-named-');
      seed(root);
      const person = tmp('aom-person-');
      writeFileSync(join(person, 'auth.json'), LOGIN);
      const before = hashTree(root);
      const personBefore = hashTree(person);
      const gone = copyFilesOf(root, rt, 'work');
      const n = removeAccountCopiesLocked(rt, join(root, 'agents'), 'work', { protect: [person] });
      expect(n).toBe(gone.length);
      for (const f of gone) expect(existsSync(f), f).toBe(false);
      const after = hashTree(root);
      const expected = Object.fromEntries(Object.entries(before).filter(([p]) => !gone.includes(p)));
      expect(after).toEqual(expected);
      expect(hashTree(person)).toEqual(personBefore);
      // idempotent
      expect(removeAccountCopiesLocked(rt, join(root, 'agents'), 'work', { protect: [person] })).toBe(0);
    });

  it('main, invalid keys and path tricks are refused', () => {
    const root = tmp('aom-named-');
    seed(root);
    const before = hashTree(root);
    for (const k of ['main', '../ag2', 'A', '', 'x/y', '..'])
      expect(removeAccountCopiesLocked('codex', join(root, 'agents'), k, { protect: [] })).toBe(0);
    expect(hashTree(root)).toEqual(before);
    expect(accountHomeName('codex', '../x')).toBeUndefined();
    expect(accountHomeName('gemini', 'work')).toBe('gemini-acct-work');
    expect(accountHomeName('claude', 'main')).toBe('claude');
  });

  it('a linked account folder is not followed; a linked copy file is unlinked, its target stays', () => {
    const root = tmp('aom-named-');
    const outside = tmp('aom-outside-');
    writeFileSync(join(outside, 'auth.json'), LOGIN);
    mkdirSync(join(outside, '.gemini'), { recursive: true });
    writeFileSync(join(outside, '.gemini', 'oauth_creds.json'), LOGIN);
    writeFileSync(join(outside, '.credentials.json'), LOGIN);
    const target = join(outside, 'target.json');
    writeFileSync(target, LOGIN);
    const a = join(root, 'agents', 'ag1');
    mkdirSync(a, { recursive: true });
    symlinkSync(outside, join(a, 'codex-acct-work'));
    symlinkSync(outside, join(a, 'claude-acct-work'));
    mkdirSync(join(a, 'gemini-acct-work'), { recursive: true });
    symlinkSync(join(outside, '.gemini'), join(a, 'gemini-acct-work', '.gemini'));
    mkdirSync(join(a, 'codex-acct-home'), { recursive: true });
    symlinkSync(target, join(a, 'codex-acct-home', 'auth.json'));
    const outsideBefore = hashTree(outside);
    for (const rt of ['codex', 'gemini', 'claude'] as const)
      expect(removeAccountCopiesLocked(rt, join(root, 'agents'), 'work', { protect: [] })).toBe(0);
    expect(removeAccountCopiesLocked('codex', join(root, 'agents'), 'home', { protect: [] })).toBe(1);
    expect(hashTree(outside)).toEqual(outsideBefore);
    expect(existsSync(join(a, 'codex-acct-home', 'auth.json'))).toBe(false);
  });

  it('a registered login folder pointed into an agent folder is never touched', () => {
    const root = tmp('aom-named-');
    seed(root);
    const own = join(root, 'agents', 'ag1', 'codex-acct-work');
    const before = hashTree(own);
    removeAccountCopiesLocked('codex', join(root, 'agents'), 'work', { protect: [own] });
    expect(hashTree(own)).toEqual(before);
    expect(existsSync(join(root, 'agents', 'ag2', 'codex-acct-work', 'auth.json'))).toBe(false);
  });

  it('the removal waits for the lock prepare and harvest hold (codex and gemini)', async () => {
    for (const rt of ['codex', 'gemini'] as const) {
      const root = tmp('aom-named-');
      seed(root);
      const folder = tmp('aom-acct-');
      const def = rt === 'codex' ? CODEX_DEF : GEMINI_DEF;
      let release!: () => void;
      const held = new Promise<void>((r) => {
        release = r;
      });
      const prepare = withLoginLock(rt, def.lockFiles(folder), () => held);
      const removal = withLoginLock(rt, def.lockFiles(folder), () =>
        removeAccountCopiesLocked(rt, join(root, 'agents'), 'work', { protect: [] }),
      );
      await new Promise((r) => setTimeout(r, 50));
      for (const f of copyFilesOf(root, rt, 'work')) expect(existsSync(f), f).toBe(true);
      release();
      await prepare;
      expect(await removal).toBeGreaterThan(0);
      for (const f of copyFilesOf(root, rt, 'work')) expect(existsSync(f), f).toBe(false);
    }
  });

  it('agentCopies of main equals the main copies only', () => {
    const root = tmp('aom-named-');
    seed(root);
    const main = agentCopies('codex', join(root, 'agents'), 'main', []);
    expect(main.every((f) => /\/codex\//.test(f))).toBe(true);
    expect(main).toHaveLength(6);
  });
});

describe('startup sweep of named-account copies', () => {
  it('copies of unregistered keys go; registered keys and main stay; an unreadable configuration removes nothing', () => {
    const root = tmp('aom-named-');
    seed(root);
    const before = hashTree(root);
    expect(sweepUnregisteredCopies('gemini', join(root, 'agents'), () => undefined, undefined, [])).toBe(0);
    expect(hashTree(root)).toEqual(before);
    const n = sweepUnregisteredCopies('gemini', join(root, 'agents'), (k) => k === 'work', undefined, []);
    expect(n).toBe(6);
    for (const f of copyFilesOf(root, 'gemini', 'home')) expect(existsSync(f)).toBe(false);
    for (const f of copyFilesOf(root, 'gemini', 'work')) expect(existsSync(f)).toBe(true);
    for (const f of copyFilesOf(root, 'codex', 'home')) expect(existsSync(f)).toBe(true);
    expect(existsSync(join(root, 'agents', 'ag1', 'gemini', '.gemini', 'oauth_creds.json'))).toBe(true);
  });
});

describe('a busy session on a removed account', () => {
  it('harvestBlocked: removed (or removed and added again) drops this home and hands nothing back', () => {
    const root = tmp('aom-named-');
    seed(root);
    const home = join(root, 'agents', 'ag1', 'codex-acct-work');
    const gen = signOutGeneration('codex', 'work');
    const base = {
      mainFile: join(home, 'auth.json'),
      agentsRoot: join(root, 'agents'),
      account: 'work',
      home,
    };
    expect(harvestBlocked('codex', { ...base, gen, gone: () => false })).toBeUndefined();
    expect(existsSync(join(home, 'auth.json'))).toBe(true);
    // the configuration no longer names it (another process removed it)
    expect(harvestBlocked('codex', { ...base, gen, gone: () => true })).toBe('removed');
    expect(existsSync(join(home, 'auth.json'))).toBe(false);
    // removed and added again while the session ran: the generation tells
    const home2 = join(root, 'agents', 'ag2', 'codex-acct-work');
    noteAccountRemoved('codex', 'work');
    expect(harvestBlocked('codex', { ...base, home: home2, gen, gone: () => false })).toBe('removed');
    expect(existsSync(join(home2, 'auth.json'))).toBe(false);
    // another account's generation is not affected
    expect(signOutGeneration('codex', 'home')).toBe(0);
    expect(signOutGeneration('codex')).toBe(0);
  });
});

// ------------------------------------------------------------------------------------------------ Claude

const claudeDoc = (refresh: string, expiresAt: number, extra: Record<string, unknown> = {}) => ({
  claudeAiOauth: { accessToken: `acc-${refresh}`, refreshToken: refresh, expiresAt },
  ...extra,
});
const profile = (dir: string, uuid: string | undefined) =>
  writeFileSync(
    join(dir, '.claude.json'),
    j(uuid ? { oauthAccount: { accountUuid: uuid, organizationUuid: 'o' } } : {}),
  );

function claudeWorld() {
  const dir = tmp('aom-claude-acct-');
  const agent = tmp('aom-claude-agent-');
  const p: CredentialPaths = {
    canonical: join(dir, '.credentials.json'),
    copy: join(agent, '.credentials.json'),
    lock: join(dir, '.aom-credentials.lock'),
    profile: join(dir, '.claude.json'),
    createLockDir: false,
  };
  return { dir, agent, p };
}

describe('Claude harvest: only into the same account', () => {
  it('another account signed in meanwhile: the copy never overwrites it, even with a later expiry', async () => {
    const { dir, p } = claudeWorld();
    writeFileSync(p.canonical, j(claudeDoc('r-x', 1000)));
    profile(dir, 'acct-x');
    let origin: ReturnType<typeof loginOrigin> | undefined;
    await prepareAgentCredentials(p, { onCopied: (doc) => (origin = loginOrigin(doc, p.profile)) });
    // signed out and in again as account Y
    writeFileSync(p.canonical, j(claudeDoc('r-y', 2000)));
    profile(dir, 'acct-y');
    const before = readFileSync(p.canonical, 'utf8');
    writeFileSync(
      p.copy,
      j(claudeDoc('r-x2', 9_000, { mcpOAuth: { s: { accessToken: 'm', expiresAt: 9 } } })),
    );
    const r = await harvestAgentCredentials(p, { origin: origin ?? null });
    expect(r).toMatchObject({ login: false, mcp: 0, account: 'different' });
    expect(readFileSync(p.canonical, 'utf8')).toBe(before);
  });

  it('the account cannot be told (no profile, canonical changed outside the lineage, or no origin): the sign-in stays', async () => {
    const { p } = claudeWorld();
    writeFileSync(p.canonical, j(claudeDoc('r-1', 1000)));
    let origin: ReturnType<typeof loginOrigin> | undefined;
    await prepareAgentCredentials(p, { onCopied: (doc) => (origin = loginOrigin(doc, p.profile)) });
    writeFileSync(p.canonical, j(claudeDoc('r-other', 2000)));
    const before = readFileSync(p.canonical, 'utf8');
    writeFileSync(p.copy, j(claudeDoc('r-2', 9_000)));
    expect((await harvestAgentCredentials(p, { origin: origin ?? null })).account).toBe('unknown');
    expect(readFileSync(p.canonical, 'utf8')).toBe(before);
    expect((await harvestAgentCredentials(p, { origin: null })).login).toBe(false);
    expect(readFileSync(p.canonical, 'utf8')).toBe(before);
  });

  it('the same account with a newer login is still handed back; a second agent of the same lineage too', async () => {
    const { p, dir } = claudeWorld();
    writeFileSync(p.canonical, j(claudeDoc('r-1', 1000)));
    const origins: Array<ReturnType<typeof loginOrigin>> = [];
    await prepareAgentCredentials(p, { onCopied: (doc) => origins.push(loginOrigin(doc, p.profile)) });
    const otherCopy = join(tmp('aom-claude-agent2-'), '.credentials.json');
    await prepareAgentCredentials(
      { ...p, copy: otherCopy },
      { onCopied: (doc) => origins.push(loginOrigin(doc, p.profile)) },
    );
    writeFileSync(p.copy, j(claudeDoc('r-2', 5_000)));
    expect((await harvestAgentCredentials(p, { origin: origins[0] ?? null })).login).toBe(true);
    expect(JSON.parse(readFileSync(p.canonical, 'utf8')).claudeAiOauth.refreshToken).toBe('r-2');
    // the second agent refreshed from r-1 later: same lineage, handed back
    writeFileSync(otherCopy, j(claudeDoc('r-3', 8_000)));
    expect(
      (await harvestAgentCredentials({ ...p, copy: otherCopy }, { origin: origins[1] ?? null })).login,
    ).toBe(true);
    expect(JSON.parse(readFileSync(p.canonical, 'utf8')).claudeAiOauth.refreshToken).toBe('r-3');
    // the person's own CLI refreshed meanwhile, same account by the profile: still handed back
    profile(dir, 'acct-x');
    const o = loginOrigin(JSON.parse(readFileSync(p.canonical, 'utf8')), p.profile);
    writeFileSync(p.canonical, j(claudeDoc('r-person', 9_000)));
    writeFileSync(p.copy, j(claudeDoc('r-4', 99_000)));
    expect((await harvestAgentCredentials(p, { origin: o })).login).toBe(true);
  });

  it('sameClaudeAccount decides by lineage, then by the profile account', () => {
    expect(sameClaudeAccount(undefined, { refresh: 'a' }, '/c')).toBe('unknown');
    expect(sameClaudeAccount({ refresh: 'a' }, { refresh: 'a' }, '/c')).toBe('same');
    expect(sameClaudeAccount({ refresh: 'a', account: 'x' }, { refresh: 'b', account: 'x' }, '/c')).toBe(
      'same',
    );
    expect(sameClaudeAccount({ refresh: 'a', account: 'x' }, { refresh: 'b', account: 'y' }, '/c')).toBe(
      'different',
    );
    expect(sameClaudeAccount({ refresh: 'a' }, { refresh: 'b', account: 'y' }, '/c')).toBe('unknown');
  });

  it("a removed account: guard 'all' writes nothing (no plugin sign-ins either) and the folder is not created again", async () => {
    const { dir, p } = claudeWorld();
    writeFileSync(p.canonical, j(claudeDoc('r-1', 1000)));
    writeFileSync(
      p.copy,
      j(claudeDoc('r-1', 9_000, { mcpOAuth: { s: { accessToken: 'm', expiresAt: 9 } } })),
    );
    const before = readFileSync(p.canonical, 'utf8');
    expect(await harvestAgentCredentials(p, { guard: () => 'all' })).toMatchObject({ login: false, mcp: 0 });
    expect(readFileSync(p.canonical, 'utf8')).toBe(before);
    // a lock in a folder that is gone runs without creating it
    const goneLock = join(dir, 'gone', '.aom-credentials.lock');
    expect(await withLock(goneLock, async () => 7, { createDir: false })).toBe(7);
    expect(existsSync(join(dir, 'gone'))).toBe(false);
  });

  it('prepare on an account removed meanwhile makes no copy', async () => {
    const { p } = claudeWorld();
    writeFileSync(p.canonical, j(claudeDoc('r-1', 1000)));
    writeFileSync(p.copy, j(claudeDoc('r-old', 1)));
    expect(await prepareAgentCredentials(p, { allowed: () => false })).toBe('missing');
    expect(existsSync(p.copy)).toBe(false);
  });
});

// ------------------------------------------------------------------------------------------------ one folder

describe('one login folder: the adapters resolve the main folder at each use', () => {
  it('codex and gemini follow the registry when the main folder changes while running', () => {
    let main = tmp('aom-main-a-');
    const accounts = { mainFolder: () => main, get: () => undefined, registered: () => true } as never;
    const codex = new CodexAdapter(
      { enabled: true, bin: 'codex', authMode: 'login', toolchainPaths: [], sandbox: 'native' } as never,
      undefined,
      { accounts },
    );
    const gemini = new GeminiAdapter({ enabled: true, bin: 'gemini' } as never, undefined, undefined, {
      accounts,
    });
    expect(codex.loginFile()).toBe(join(main, 'auth.json'));
    expect(gemini.loginDir()).toBe(main);
    const a = main;
    main = tmp('aom-main-b-');
    expect(codex.loginFile()).toBe(join(main, 'auth.json'));
    expect(gemini.loginDir()).toBe(main);
    expect(codex.loginFolder()).not.toBe(a);
    // the lock the adapters take is the sign-out's lock of that folder
    expect(CODEX_DEF.lockFiles(codex.loginFolder())).toEqual([join(main, 'auth.json.aom-lock')]);
    expect(GEMINI_DEF.lockFiles(gemini.loginDir())).toHaveLength(2);
  });
});
