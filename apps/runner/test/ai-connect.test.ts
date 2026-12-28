import { mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { IntegrationStatusSchema, sealForRunner } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { codexMainFolder } from '../src/adapters/codex.ts';
import { geminiMainFolder } from '../src/adapters/gemini.ts';
import { CODEX_DEF, GEMINI_DEF, LoginAccountRegistry } from '../src/adapters/login-accounts.ts';
import { loadConfig, RunnerConfigSchema, saveConfig } from '../src/config.ts';
import { MemoryTokenStore } from '../src/forge/index.ts';
import { OWNER_MARKER } from '../src/adapters/claude-account-provision.ts';
import {
  codexMainOwnedDir,
  keyEnding,
  mainSignInOwner,
  signInRoute,
  writeCodexFileStore,
} from '../src/integrations/ai-connect.ts';
import { detectOwnSignIns, readFoundHint, statusEnv } from '../src/integrations/ai-found.ts';
import { ClaudeCredentialStore, claudeFile } from '../src/integrations/claude-store.ts';
import { buildIntegrationAdapters, IntegrationService } from '../src/integrations/index.ts';
import {
  installFailureReason,
  installRuntime,
  manualInstallCommand,
} from '../src/integrations/runtime-install.ts';
import type { AdapterEnv } from '../src/integrations/types.ts';
import { runnerPaths } from '../src/paths.ts';
import { RunnerKeys } from '../src/secrets/keys.ts';
import type { ExecOptions, ExecResult, Executor } from '../src/toolchain/exec.ts';
import { cleanupTmp, tmp } from './helpers.ts';
import { scriptedSpawner } from './integrations-helpers.ts';

cleanupTmp();

const WS = '33333333-3333-4333-8333-333333333333';
const NOW = new Date('2026-12-16T10:00:00.000Z');

interface Call {
  cmd: string;
  args: string[];
  opts: ExecOptions;
}
function scriptedExec(
  answer: (cmd: string, args: string[], o: ExecOptions) => Partial<ExecResult> = () => ({}),
) {
  const calls: Call[] = [];
  const exec: Executor = {
    async run(cmd, args, opts = {}) {
      calls.push({ cmd, args, opts });
      return { exitCode: 0, stdout: '', stderr: '', ...answer(cmd, args, opts) };
    },
  };
  return { exec, calls };
}

// ------------------------------------------------------------------------------------------------ detection

describe('readFoundHint (dedicated mode: the file the installer or the app wrote)', () => {
  const write = (body: string) => {
    const f = join(tmp('aom-found-'), 'found-sign-ins.json');
    writeFileSync(f, body);
    return f;
  };

  it('reads a provider, a label and a plan', () => {
    const f = write(
      JSON.stringify({
        found: [
          {
            provider: 'claude-code',
            label: 'me@x.test',
            plan: 'max',
            checkedAt: '2026-12-15T10:00:00Z',
            source: 'installer',
          },
          { provider: 'codex', checkedAt: '2026-12-15T10:00:00Z', source: 'app' },
        ],
      }),
    );
    expect(readFoundHint(f, NOW)).toEqual({
      'claude-code': {
        label: 'me@x.test',
        plan: 'max',
        source: 'installer',
        checkedAt: '2026-12-15T10:00:00.000Z',
      },
      codex: { source: 'app', checkedAt: '2026-12-15T10:00:00.000Z' },
    });
  });

  it('ignores unknown providers, extra fields, old entries and control characters', () => {
    const f = write(
      JSON.stringify([
        { provider: 'gemini', checkedAt: '2026-12-15T10:00:00Z' },
        { provider: 'codex', checkedAt: '2026-10-01T10:00:00Z' },
        {
          provider: 'claude-code',
          label: 'a\u001b[31mb',
          token: 'sk-ant-secret',
          checkedAt: '2026-12-15T10:00:00Z',
        },
      ]),
    );
    const r = readFoundHint(f, NOW);
    expect(Object.keys(r)).toEqual(['claude-code']);
    expect(r['claude-code']?.label).toBe('a[31mb');
    expect(JSON.stringify(r)).not.toContain('sk-ant');
  });

  it('a file that is too big, not JSON or missing: nothing found', () => {
    expect(readFoundHint(write('x'.repeat(5000)), NOW)).toEqual({});
    expect(readFoundHint(write('{not json'), NOW)).toEqual({});
    expect(readFoundHint(join(tmp('aom-found-'), 'none.json'), NOW)).toEqual({});
  });

  it('a label that is too long is dropped', () => {
    const f = write(
      JSON.stringify([{ provider: 'codex', label: 'x'.repeat(121), checkedAt: '2026-12-15T10:00:00Z' }]),
    );
    expect(readFoundHint(f, NOW).codex).toEqual({
      source: 'installer',
      checkedAt: '2026-12-15T10:00:00.000Z',
    });
  });
});

describe('detectOwnSignIns (current mode: the CLIs’ own status commands)', () => {
  it('reports a Claude sign-in with e-mail and plan, and a Codex one', async () => {
    const x = scriptedExec((cmd) =>
      cmd === 'claude'
        ? { stdout: JSON.stringify({ loggedIn: true, email: 'me@x.test', subscriptionType: 'pro' }) }
        : { stdout: 'Logged in using ChatGPT' },
    );
    const r = await detectOwnSignIns(x.exec, { claude: 'claude', codex: 'codex' }, NOW, {
      PATH: '/usr/bin',
      ANTHROPIC_API_KEY: 'k',
      CLAUDE_CONFIG_DIR: '/elsewhere',
    });
    expect(r['claude-code']).toEqual({
      label: 'me@x.test',
      plan: 'pro',
      source: 'runner',
      checkedAt: NOW.toISOString(),
    });
    expect(r.codex).toEqual({ source: 'runner', checkedAt: NOW.toISOString() });
    expect(x.calls.map((c) => [c.cmd, ...c.args])).toEqual([
      ['claude', 'auth', 'status', '--json'],
      ['codex', 'login', 'status'],
    ]);
    // the login variables never stand in for the sign-in being looked for
    for (const c of x.calls) {
      expect(c.opts.exactEnv).toBe(true);
      expect(c.opts.env).toEqual({ PATH: '/usr/bin' });
    }
  });

  it('absent or expired: nothing found', async () => {
    const x = scriptedExec((cmd) =>
      cmd === 'claude'
        ? { stdout: JSON.stringify({ loggedIn: false }) }
        : { exitCode: 1, stdout: 'Not logged in' },
    );
    expect(await detectOwnSignIns(x.exec, { claude: 'claude', codex: 'codex' }, NOW, {})).toEqual({});
    const y = scriptedExec(() => ({ exitCode: 127 }));
    expect(await detectOwnSignIns(y.exec, { claude: 'claude' }, NOW, {})).toEqual({});
  });

  it('statusEnv drops every login variable', () => {
    expect(statusEnv({ A: '1', OPENAI_API_KEY: 'x', CLAUDE_CODE_OAUTH_TOKEN: 'y' })).toEqual({ A: '1' });
  });
});

// ------------------------------------------------------------------------------------------------ routes and helpers

describe('signInRoute, keyEnding, writeCodexFileStore', () => {
  it('dedicated: claude_login; current: setup_token; Codex: device login', () => {
    expect(signInRoute('claude-code', 'dedicated')).toEqual({ kind: 'claude-code', method: 'claude_login' });
    expect(signInRoute('claude-code', 'current')).toEqual({ kind: 'claude-code', method: 'setup_token' });
    expect(signInRoute('codex', 'current')).toEqual({ kind: 'codex', method: 'codex_login' });
  });

  it('keyEnding is exactly the last 4 characters, and nothing for a short value', () => {
    expect(keyEnding('sk-ant-api03-abcdef9f2c')).toBe('9f2c');
    expect(keyEnding('short')).toBeUndefined();
    expect(keyEnding(undefined)).toBeUndefined();
  });

  it('writes the file store setting first, once, and only where allowed', () => {
    const d = tmp('aom-codexhome-');
    expect(writeCodexFileStore(d, false)).toBe(false);
    writeFileSync(join(d, 'config.toml'), '[profiles.x]\nmodel = "y"\n');
    expect(writeCodexFileStore(d, true)).toBe(true);
    expect(readFileSync(join(d, 'config.toml'), 'utf8')).toBe(
      'cli_auth_credentials_store = "file"\n[profiles.x]\nmodel = "y"\n',
    );
    expect(writeCodexFileStore(d, true)).toBe(false);
  });
});

describe('mainSignInOwner: may the page sign the main sign-in out', () => {
  const world = () => {
    const d = tmp('aom-owner-');
    const home = join(d, 'home', 'runner2');
    const root = join(home, '.aom-runner');
    mkdirSync(root, { recursive: true });
    return { d, home, root };
  };
  const owner = (
    w: ReturnType<typeof world>,
    loginFolder: string,
    mode: 'dedicated' | 'current' | undefined,
    accountRoot = loginFolder,
  ) => mainSignInOwner({ loginFolder, accountRoot, runnerRoot: w.root, home: w.home, mode });

  it('the runner’s own folders: a marker in the folder or its account root, or inside the runner root', () => {
    const w = world();
    const marked = join(w.d, 'marked');
    mkdirSync(marked);
    writeFileSync(join(marked, OWNER_MARKER), '');
    expect(owner(w, marked, 'current')).toBe('runner');
    const markedRoot = join(w.d, 'gemini-home');
    mkdirSync(join(markedRoot, '.gemini'), { recursive: true });
    writeFileSync(join(markedRoot, OWNER_MARKER), '');
    expect(owner(w, join(markedRoot, '.gemini'), 'current', markedRoot)).toBe('runner');
    mkdirSync(codexMainOwnedDir(w.root), { recursive: true });
    expect(owner(w, codexMainOwnedDir(w.root), 'current')).toBe('runner');
    expect(owner(w, codexMainOwnedDir(w.root), undefined)).toBe('runner');
  });

  it('a separate runner user: inside its own home is its own; a look-alike prefix or a link out of it is not', () => {
    const w = world();
    mkdirSync(join(w.home, '.codex'), { recursive: true });
    expect(owner(w, join(w.home, '.codex'), 'dedicated')).toBe('runner');
    // /home/run is not inside /home/runner2's home, and /home/runner2x is not either
    const lookAlike = `${w.home}x`;
    mkdirSync(join(lookAlike, '.codex'), { recursive: true });
    expect(owner(w, join(lookAlike, '.codex'), 'dedicated')).toBe('unknown');
    const outside = join(w.d, 'person', '.codex');
    mkdirSync(outside, { recursive: true });
    symlinkSync(outside, join(w.home, '.codex-link'));
    expect(owner(w, join(w.home, '.codex-link'), 'dedicated')).toBe('unknown');
  });

  it('the person’s own user: their folder is theirs; no mode or a folder that does not resolve is unknown', () => {
    const w = world();
    const theirs = join(w.d, 'person', '.codex');
    mkdirSync(theirs, { recursive: true });
    expect(owner(w, theirs, 'current')).toBe('person');
    expect(owner(w, theirs, undefined)).toBe('unknown');
    expect(owner(w, join(w.home, 'missing'), 'dedicated')).toBe('unknown');
  });
});

// ------------------------------------------------------------------------------------------------ install

describe('installRuntime', () => {
  const deps = (exec: Executor, exists = true) => ({
    exec,
    home: '/home/runner',
    nodePath: '/opt/node/bin/node',
    forbiddenRoots: ['/home/runner/.local/share/guildwise/toolchains'],
    exists: () => exists,
  });

  it('runs npm from the runner’s Node into ~/.local with the pinned Codex version', async () => {
    const x = scriptedExec();
    const r = await installRuntime('codex', deps(x.exec));
    expect(r).toEqual({ ok: true, bin: '/home/runner/.local/bin/codex' });
    expect(x.calls[0]?.cmd).toBe('/opt/node/bin/npm');
    expect(x.calls[0]?.args.slice(0, 4)).toEqual(['install', '-g', '--prefix', '/home/runner/.local']);
    expect(x.calls[0]?.args[4]).toMatch(/^@openai\/codex@\d+\.\d+\.\d+$/);
    expect(x.calls[0]?.opts).toMatchObject({ exactEnv: true, env: { HOME: '/home/runner' } });
  });

  it('a failure gives one sentence, never npm’s output', async () => {
    const x = scriptedExec(() => ({
      exitCode: 1,
      stderr: 'npm ERR! code ENOTFOUND registry.npmjs.org token=abc',
    }));
    const r = await installRuntime('claude-code', deps(x.exec));
    expect(r).toEqual({
      ok: false,
      reason: 'The package registry could not be reached. Check the internet connection.',
    });
    expect(installFailureReason({ exitCode: 1, stderr: '', timedOut: true })).toMatch(/10 minutes/);
    expect(installFailureReason({ exitCode: 1, stderr: 'ENOSPC' })).toBe('The disk is full.');
  });

  it('refuses a prefix inside the toolchains root, and a missing program after npm', async () => {
    const x = scriptedExec();
    const r = await installRuntime('codex', { ...deps(x.exec), forbiddenRoots: ['/home/runner'] });
    expect(r.ok).toBe(false);
    expect(x.calls).toHaveLength(0);
    expect((await installRuntime('codex', deps(x.exec, false))).ok).toBe(false);
    expect(manualInstallCommand('claude-code')).toBe(
      'npm install -g --prefix ~/.local @anthropic-ai/claude-code',
    );
  });
});

// ------------------------------------------------------------------------------------------------ integrations

function setup(over: { mode?: 'dedicated' | 'current'; installed?: boolean; install?: boolean } = {}) {
  const dir = tmp('aom-aiconnect-');
  const home = join(dir, 'home');
  mkdirSync(home, { recursive: true });
  const paths = runnerPaths(join(dir, 'runner-data'));
  mkdirSync(paths.secrets, { recursive: true, mode: 0o700 });
  mkdirSync(paths.logs, { recursive: true });
  saveConfig(
    paths.config,
    RunnerConfigSchema.parse({ serverUrl: 'http://x', workstationId: WS, runnerToken: 'aomr_x' }),
  );
  const keys = new RunnerKeys(join(paths.secrets, 'runner-key.pem'));
  const config = () => loadConfig(paths.config);
  const codex = new LoginAccountRegistry({
    def: CODEX_DEF,
    home,
    accounts: () => config().runtimes.codex?.accounts ?? [],
    mainFolder: () => codexMainFolder(config().runtimes.codex, home, {}),
  });
  const gemini = new LoginAccountRegistry({
    def: GEMINI_DEF,
    home,
    accounts: () => [],
    mainFolder: () => geminiMainFolder(config().runtimes.gemini, home, {}),
  });
  let installed = over.installed ?? true;
  const installs: string[] = [];
  const x = scriptedExec((cmd, args, o) => {
    if (cmd === '/fake/codex' && args.join(' ') === 'login --with-api-key') {
      const folder = o.env?.CODEX_HOME as string;
      if ((o.input ?? '').trim().startsWith('sk-good'))
        writeFileSync(join(folder, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: (o.input ?? '').trim() }));
      else return { exitCode: 1 };
    }
    if (cmd === 'claude' && args.join(' ') === 'auth status --json')
      return { stdout: '{"loggedIn":false}', exitCode: 1 };
    return {};
  });
  const env: AdapterEnv = {
    paths,
    forge: { exec: x.exec, fetch: async () => new Response('{}'), tokens: new MemoryTokenStore() },
    exec: x.exec,
    fetch: async () => new Response('{}'),
    config,
    now: () => NOW,
    home,
    claudeStore: new ClaudeCredentialStore(claudeFile(paths.secrets)),
    claude: {
      bin: () => 'claude',
      probe: async () => 'ok',
      probeLogin: async () => 'ok',
      authState: () => 'ok',
      afterChange: async () => undefined,
    },
    loginRuntimes: {
      codex: {
        registry: codex,
        bin: () => (installed ? '/fake/codex' : undefined),
        afterChange: () => undefined,
      },
      gemini: { registry: gemini, bin: () => undefined, afterChange: () => undefined },
    },
    mcp: { discover: () => [], authOf: () => () => 'needs_sign_in' },
    repoHosts: () => ({}),
    sessionCwd: join(dir, 'tmp', 'integrations'),
    touchRecheck: () => undefined,
    runnerUserMode: () => over.mode ?? 'current',
    foundSignIns: async () => ({
      'claude-code': { label: 'me@x.test', plan: 'max', source: 'runner', checkedAt: NOW.toISOString() },
      codex: { source: 'runner', checkedAt: NOW.toISOString() },
    }),
    ...(over.install === false
      ? {}
      : {
          installRuntime: async (kind) => {
            installs.push(kind);
            if (kind === 'codex' && over.installed === false && installed === false) {
              installed = true;
              return { ok: true, bin: '/fake/codex' };
            }
            return { ok: false, reason: 'The disk is full.' };
          },
        }),
  };
  const sp = scriptedSpawner();
  const sent: Array<{ type: string; payload: Record<string, unknown> }> = [];
  const service = new IntegrationService({
    workstationId: WS,
    keys,
    env,
    adapters: buildIntegrationAdapters(env),
    send: (type, payload) => void sent.push({ type, payload }),
    spawn: sp.spawn,
  });
  const seal = (kind: 'codex' | 'claude-code', ref: string, apiKey: string) =>
    sealForRunner({
      publicKey: keys.publicKey.publicKey,
      keyId: keys.publicKey.keyId,
      workstationId: WS,
      ref,
      kind,
      instance: '',
      op: 'connect',
      method: 'api_key',
      fields: { apiKey },
      serverTimeMs: Date.now(),
    });
  return { dir, home, paths, service, env, sp, x, seal, installs, codex };
}

/** The user's own sign-in files, with content and modification time. */
function userFiles(home: string) {
  const files = [join(home, '.claude', '.credentials.json'), join(home, '.codex', 'auth.json')];
  for (const f of files) {
    mkdirSync(join(f, '..'), { recursive: true });
    writeFileSync(f, '{"user":"own"}');
  }
  return () => files.map((f) => ({ f, body: readFileSync(f, 'utf8'), mtime: statSync(f).mtimeMs }));
}

describe('connect an AI provider from the app', () => {
  it('Claude, not signed in: the status carries the found sign-in and the route for the runner', async () => {
    const t = setup({ mode: 'dedicated' });
    const s = IntegrationStatusSchema.parse(
      await buildIntegrationAdapters(t.env).get('claude-code')?.status(''),
    );
    expect(s).toMatchObject({
      state: 'not_connected',
      signInMethod: 'claude_login',
      found: { label: 'me@x.test', plan: 'max' },
    });
  });

  it('"Use this" for Claude in dedicated mode runs the provider’s own login in the runner’s home, never the user’s files', async () => {
    const t = setup({ mode: 'dedicated' });
    const snap = userFiles(join(t.dir, 'user-home'));
    const before = snap();
    const r = await t.service.handle('integration.begin', {
      sessionId: 's1',
      kind: 'claude-code',
      instance: '',
      method: 'claude_login',
    });
    expect(r).toEqual({ accepted: true });
    const spec = t.sp.procs[0]?.spec;
    expect(spec).toMatchObject({ cmd: 'claude', args: ['auth', 'login', '--claudeai'], pty: true });
    expect(spec?.env?.HOME).toBe(t.home);
    expect(spec?.env?.CLAUDE_CONFIG_DIR).toBeUndefined();
    expect(spec?.env?.CLAUDE_CODE_OAUTH_TOKEN).toBe('');
    expect(snap()).toEqual(before);
  });

  it('Claude in current mode: the main subscription login is refused (the token route is used)', async () => {
    const t = setup({ mode: 'current' });
    const r = await t.service.handle('integration.begin', {
      sessionId: 's1',
      kind: 'claude-code',
      instance: '',
      method: 'claude_login',
    });
    expect(r.error).toMatch(/token/);
    expect(t.sp.procs).toHaveLength(0);
  });

  it('Codex in current mode: the login goes to a runner-owned folder, never the user’s ~/.codex', async () => {
    const t = setup({ mode: 'current' });
    const snap = userFiles(t.home);
    const before = snap();
    const s = await buildIntegrationAdapters(t.env).get('codex')?.status('');
    expect(s).toMatchObject({
      state: 'not_connected',
      signInMethod: 'codex_login',
      found: { source: 'runner' },
    });
    await t.service.handle('integration.begin', {
      sessionId: 's2',
      kind: 'codex',
      instance: '',
      method: 'codex_login',
    });
    const own = codexMainOwnedDir(t.paths.root);
    expect(t.sp.procs[0]?.spec.env?.CODEX_HOME).toBe(own);
    expect(loadConfig(t.paths.config).runtimes.codex?.loginDir).toBe(own);
    expect(readFileSync(join(own, '.aom-runner-owned'), 'utf8')).toMatch(/Guildwise/);
    expect(readFileSync(join(own, 'config.toml'), 'utf8')).toContain('cli_auth_credentials_store = "file"');
    expect(snap()).toEqual(before);
  });

  it('Codex in dedicated mode: the runner’s own ~/.codex', async () => {
    const t = setup({ mode: 'dedicated' });
    await t.service.handle('integration.begin', {
      sessionId: 's3',
      kind: 'codex',
      instance: '',
      method: 'codex_login',
    });
    expect(t.sp.procs[0]?.spec.env?.CODEX_HOME).toBe(join(t.home, '.codex'));
  });

  it('Codex API key: the key goes on stdin only; the status says the last 4 characters and nothing more', async () => {
    const t = setup({ mode: 'current' });
    const key = 'sk-good-0123456789abcd';
    const r = await t.service.handle('integration.connect', {
      requestId: 'r1',
      kind: 'codex',
      instance: '',
      method: 'api_key',
      envelope: await t.seal('codex', 'r1', key),
    });
    expect(r.status).toMatchObject({ state: 'connected', method: 'api_key', keyEnding: 'abcd' });
    expect(JSON.stringify(r)).not.toContain(key);
    const call = t.x.calls.find((c) => c.args.join(' ') === 'login --with-api-key');
    expect(call?.args).not.toContain(key);
    expect(call?.opts.input).toBe(`${key}\n`);
    expect(JSON.stringify(call?.opts.env)).not.toContain(key);
  });

  it('Codex API key refused: an error, nothing saved', async () => {
    const t = setup({ mode: 'current' });
    const r = await t.service.handle('integration.connect', {
      requestId: 'r2',
      kind: 'codex',
      instance: '',
      method: 'api_key',
      envelope: await t.seal('codex', 'r2', 'sk-bad-0123456789'),
    });
    expect(r.code).toBe('refused');
  });

  it('Claude API key: the status reports the key ending only', async () => {
    const t = setup();
    const key = 'sk-ant-api03-0123456789-9f2c';
    const r = await t.service.handle('integration.connect', {
      requestId: 'r3',
      kind: 'claude-code',
      instance: '',
      method: 'api_key',
      envelope: await t.seal('claude-code', 'r3', key),
    });
    expect(r.status).toMatchObject({ state: 'connected', method: 'api_key', keyEnding: '9f2c' });
    expect(JSON.stringify(r)).not.toContain(key);
  });

  it('Codex missing: installable, installs from the app and then reports it', async () => {
    const t = setup({ installed: false });
    const s = await buildIntegrationAdapters(t.env).get('codex')?.status('');
    expect(s).toMatchObject({ state: 'unavailable', installable: true });
    const r = await t.service.handle('integration.install', { requestId: 'i1', kind: 'codex', instance: '' });
    expect(t.installs).toEqual(['codex']);
    expect(r.status).toMatchObject({ kind: 'codex', state: 'not_connected' });
  });

  it('a failed install answers with the reason', async () => {
    const t = setup();
    const r = await t.service.handle('integration.install', {
      requestId: 'i2',
      kind: 'claude-code',
      instance: '',
    });
    expect(r).toMatchObject({ error: 'The disk is full.', code: 'failed' });
  });

  it('a runner without the install hook says it cannot install', async () => {
    const t = setup({ install: false, installed: false });
    const s = await buildIntegrationAdapters(t.env).get('codex')?.status('');
    expect(s?.installable).toBeUndefined();
    const r = await t.service.handle('integration.install', { requestId: 'i3', kind: 'codex', instance: '' });
    expect(r.code).toBe('unsupported');
  });
});
