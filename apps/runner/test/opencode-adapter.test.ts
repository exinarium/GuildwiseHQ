import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { sealLarge } from '@aom/shared';
import { describe, expect, it, vi } from 'vitest';
import { type HarnessLaunch, harnessCliEnv } from '../src/adapters/harness-session.ts';
import {
  buildOpencodeCommand,
  DUMMY_KEY,
  detectOpencode,
  OPENCODE_AUTH_STANDIN,
  OPENCODE_CONFIG_GITIGNORE,
  OpencodeAdapter,
  opencodeConfigDirs,
  opencodeExternalDirectory,
  opencodeHomeOf,
  opencodePermission,
  opencodeProviderConfig,
  opencodeRoute,
  opencodeRunnerOwnedParents,
  opencodeSessionDirs,
  prepareOpencodeHome,
} from '../src/adapters/opencode.ts';
import {
  isOpencodeAuthFailureText,
  OpencodeStreamParser,
  opencodeUsageLimit,
} from '../src/adapters/opencode-stream-parser.ts';
import { buildAdapters } from '../src/adapters/registry.ts';
import { START_FAILURE } from '../src/adapters/start-failure.ts';
import type { RuntimeEvent } from '../src/adapters/types.ts';
import type { MacScopedLaunch } from '../src/box/macos-launch.ts';
import { OpencodeRuntimeConfigSchema, RunnerConfigSchema } from '../src/config.ts';
import { ProviderStore } from '../src/direct/store.ts';
import { runnerPaths } from '../src/paths.ts';
import { harnessBwrapArgs, harnessMounts } from '../src/sandbox/harness-sandbox.ts';
import { DOTNET_SHM_DIR, ensureSandbox, pnpmLockDirs, usablePnpmLockDirs } from '../src/sandbox/sandbox.ts';
import { RunnerKeys } from '../src/secrets/keys.ts';
import { binHome } from './bin-home.ts';
import { configDirsOf, reachableConfigDirsOf, writableIn } from './helpers/opencode-reach.ts';
import { cleanupTmp, makeConfig, readJsonLines, tmp } from './helpers.ts';
import { expectScopedWrites } from './scoped-box-check.ts';
import { sealOrg, sealWs } from './seal-helpers.ts';
import { expectSplitDelivered, SPLIT_FIRST_MESSAGE, SPLIT_INSTRUCTIONS } from './shift-split-fixture.ts';

// the binary lookup checks owners up to `/`: in a sandbox that leaves root unmapped, read the overflow owner as root
vi.mock('node:fs', async (importOriginal) =>
  (await import('./userns-root.ts')).overflowOwnerAsRoot(await importOriginal<typeof import('node:fs')>()),
);

cleanupTmp();

/** The real bubblewrap can make a box here (Linux, unprivileged user namespaces). */
const realBwrap =
  process.platform === 'linux' &&
  spawnSync('bwrap', ['--unshare-user', '--unshare-net', '--ro-bind', '/', '/', '--', '/bin/true']).status ===
    0;
const ORG = '11111111-1111-4111-8111-111111111111';
const j = (o: object): string => JSON.stringify(o);

// captured from opencode 1.19.4 (see test/opencode-real.test.ts for the runs against the real binary)
const SID = 'ses_e9309a524ffe4bIatxCLKVaY83';
const REAL_LINES = [
  j({ type: 'step_start', timestamp: 1, sessionID: SID, part: { type: 'step-start' } }),
  j({
    type: 'tool_use',
    timestamp: 2,
    sessionID: SID,
    part: {
      type: 'tool',
      tool: 'bash',
      callID: 'call_1',
      state: {
        status: 'completed',
        input: { command: 'aom report hi', description: 'x' },
        output: 'AOM-RAN report hi\n',
        metadata: { output: 'x', exit: 0 },
      },
    },
  }),
  j({
    type: 'step_finish',
    timestamp: 3,
    sessionID: SID,
    part: {
      type: 'step-finish',
      reason: 'tool-calls',
      tokens: { total: 55, input: 50, output: 5, reasoning: 0, cache: { write: 0, read: 0 } },
      cost: 0,
    },
  }),
  j({ type: 'text', timestamp: 4, sessionID: SID, part: { type: 'text', text: 'hello from fake oai' } }),
  j({
    type: 'step_finish',
    timestamp: 5,
    sessionID: SID,
    part: {
      type: 'step-finish',
      reason: 'stop',
      tokens: { total: 127, input: 100, output: 7, reasoning: 2, cache: { write: 3, read: 20 } },
      cost: 0,
    },
  }),
];

describe('the opencode stream parser', () => {
  it('maps the real events and sums the steps: input without the cached part, reasoning as output', () => {
    const p = new OpencodeStreamParser({ model: 'openai/gpt-5' });
    const ev = REAL_LINES.flatMap((l) => p.parseLine(l));
    expect(ev.map((e) => e.kind)).toEqual([
      'session',
      'tool',
      'toolresult',
      'usage',
      'progress',
      'usage',
      'final',
    ]);
    expect(ev[1]).toMatchObject({ kind: 'tool', name: 'Bash', summary: 'aom report hi', id: 'call_1' });
    expect(ev[2]).toMatchObject({ kind: 'toolresult', id: 'call_1', bytes: 18 });
    expect(p.usage()).toEqual({
      inputTokens: 150,
      outputTokens: 14,
      cacheReadTokens: 20,
      cacheWriteTokens: 3,
      model: 'opencode:openai/gpt-5',
    });
    expect(p.contextTokens()).toBe(123);
    expect(ev.at(-1)).toMatchObject({ kind: 'final', text: 'hello from fake oai' });
  });

  it('streams a chat reply and attributes the key that paid', () => {
    const p = new OpencodeStreamParser({ chat: true, key: { source: 'org', provider: 'openai' } });
    const ev = [REAL_LINES[3] as string].flatMap((l) => p.parseLine(l));
    expect(ev.map((e) => e.kind)).toEqual(['session', 'textstart', 'delta', 'progress']);
    expect(p.usage()).toMatchObject({ keySource: 'org', keyProvider: 'openai' });
  });

  it('marks a refused call as a refusal and reads an API error', () => {
    const p = new OpencodeStreamParser();
    const ev = [
      j({
        type: 'tool_use',
        sessionID: SID,
        part: {
          tool: 'bash',
          callID: 'c',
          state: {
            status: 'error',
            input: { command: 'ls' },
            error: 'The user has specified a rule which prevents you from using this specific tool call.',
          },
        },
      }),
      j({
        type: 'error',
        sessionID: SID,
        error: { name: 'APIError', data: { message: 'Incorrect API key provided', statusCode: 401 } },
      }),
    ].flatMap((l) => p.parseLine(l));
    expect(ev.find((e) => e.kind === 'toolresult')).toMatchObject({ isError: true, refused: true });
    expect(p.resultError).toMatch(/Incorrect API key provided \(HTTP 401\)/);
    expect(p.authFailure).toBe(true);
    expect(isOpencodeAuthFailureText('rate limit reached')).toBe(false);
    expect(
      opencodeUsageLimit('You exceeded your current quota, please check your plan and billing details')
        ?.parsed,
    ).toBe(false);
    expect(opencodeUsageLimit('Incorrect API key provided')).toBeUndefined();
  });

  it('ignores lines that are not JSON', () => {
    const p = new OpencodeStreamParser();
    expect(p.parseLine('INFO  service=bus')).toEqual([]);
    expect(p.parseLine('{broken')).toEqual([]);
  });
});

describe('the opencode command and configuration', () => {
  const store = {
    anthropic: { id: 'anthropic' as const, apiKey: 'sk-ant-REAL', models: [], source: 'org' as const },
    openai: { id: 'openai' as const, apiKey: 'sk-oai-REAL', models: [], source: 'workstation' as const },
    google: { id: 'google' as const, apiKey: 'AIza-REAL', models: [] },
    compat: {
      id: 'openai-compatible' as const,
      apiKey: 'k-REAL',
      baseUrl: 'http://localhost:11434/v1',
      models: ['llama3'],
    },
  };

  it('routes each provider to its API with the key in its own header; the config holds only stand-ins', () => {
    expect(opencodeRoute(store.anthropic)).toMatchObject({
      prefix: '/anthropic',
      upstream: 'https://api.anthropic.com',
      headers: { 'x-api-key': 'sk-ant-REAL' },
    });
    expect(opencodeRoute(store.openai)).toMatchObject({
      prefix: '/openai',
      headers: { authorization: 'Bearer sk-oai-REAL' },
    });
    expect(opencodeRoute(store.google)).toMatchObject({
      prefix: '/google',
      headers: { 'x-goog-api-key': 'AIza-REAL' },
    });
    expect(opencodeRoute(store.compat)).toMatchObject({
      prefix: '/compat',
      upstream: 'http://localhost:11434/v1',
      allowPrivateUpstream: true,
    });
    expect(opencodeRoute({ ...store.compat, baseUrl: undefined })).toBeUndefined();
    const cfg = opencodeProviderConfig(Object.values(store));
    expect(JSON.stringify(cfg)).not.toMatch(/REAL/);
    expect(cfg.openai).toEqual({
      options: { baseURL: 'http://127.0.0.1:3128/openai/v1', apiKey: DUMMY_KEY },
    });
    expect((cfg.google as any).options.baseURL).toBe('http://127.0.0.1:3128/google/v1beta');
    expect((cfg['openai-compatible'] as any).models).toEqual({ llama3: { name: 'llama3' } });
  });

  it('builds the argv and the environment: prompt on stdin, private XDG folders, every outside influence switched off', () => {
    const c = buildOpencodeCommand(
      {
        prompt: 'SECRET PROMPT',
        model: 'openai/gpt-5',
        sessionEnv: { PATH: '/runner/bin:/usr/bin', HOME: '/agent/home', AOM_SHIFT_TOKEN: 't' },
        configContent: { model: 'openai/gpt-5' },
        ohome: '/agent/opencode',
      },
      { bin: '/bin/opencode' },
      { PATH: '/usr/bin', GH_TOKEN: 'x', OPENAI_API_KEY: 'runner-own', HOME: '/home/owner' },
    );
    expect(c.args).toEqual(['run', '--format', 'json', '--model=openai/gpt-5']);
    expect(c.stdin).toBe('SECRET PROMPT');
    expect(c.env).toMatchObject({
      XDG_CONFIG_HOME: '/agent/opencode/config',
      XDG_DATA_HOME: '/agent/opencode/data',
      XDG_CACHE_HOME: '/agent/opencode/cache',
      XDG_STATE_HOME: '/agent/opencode/state',
      OPENCODE_DISABLE_PROJECT_CONFIG: '1',
      OPENCODE_DISABLE_CLAUDE_CODE: '1',
      OPENCODE_DISABLE_EXTERNAL_SKILLS: '1',
      OPENCODE_DISABLE_MODELS_FETCH: '1',
      OPENCODE_DISABLE_AUTOUPDATE: '1',
      OPENCODE_PURE: '1',
      HOME: '/agent/home',
    });
    expect(JSON.parse(c.env.OPENCODE_CONFIG_CONTENT as string)).toEqual({ model: 'openai/gpt-5' });
    expect(c.env.GH_TOKEN).toBeUndefined();
    expect(c.env.OPENAI_API_KEY).toBeUndefined();
    const id = 'ses_e9309a524ffe4bIatxCLKVaY83';
    expect(
      buildOpencodeCommand(
        { prompt: 'p', model: 'm/x', sessionEnv: {}, configContent: {}, ohome: '/o', resumeSessionId: id },
        { bin: 'o' },
        {},
      ).args.slice(-2),
    ).toEqual(['--session', id]);
    expect(
      buildOpencodeCommand(
        {
          prompt: 'p',
          model: 'm/x',
          sessionEnv: {},
          configContent: {},
          ohome: '/o',
          resumeSessionId: '--evil',
        },
        { bin: 'o' },
        {},
      ).args,
    ).not.toContain('--session');
  });

  it('builds permissions: free shell for a builder, aom only for a shell-less role and every chat; edit and web by tool', () => {
    const p = (allowedTools: string[]) => ({ allowedTools, deniedShellPatterns: [] as string[] });
    const b = opencodePermission({
      perms: p(['read', 'edit', 'shell']),
      roleKey: 'builder',
      chat: false,
    }) as any;
    expect(b.bash['*']).toBe('allow');
    expect(b.bash['git push']).toBe('deny');
    expect(b.bash['git push *']).toBe('deny');
    expect(b.bash['git rebase']).toBeUndefined(); // builders may rebase
    expect(b).toMatchObject({
      edit: 'allow',
      webfetch: 'deny',
      websearch: 'deny',
      external_directory: 'deny',
      question: 'deny',
      doom_loop: 'deny',
    });
    const a = opencodePermission({ perms: p(['read']), roleKey: 'analyst', chat: false }) as any;
    expect(a.bash).toMatchObject({ '*': 'deny', aom: 'allow', 'aom *': 'allow' });
    expect(a.edit).toBe('deny');
    const chat = opencodePermission({
      perms: p(['read', 'edit', 'shell', 'web']),
      roleKey: 'reviewer',
      chat: true,
    }) as any;
    expect(chat.bash['*']).toBe('deny');
    expect(chat.edit).toBe('deny');
    expect(chat.webfetch).toBe('allow');
    expect(
      (opencodePermission({ perms: p(['read', 'shell']), roleKey: 'reviewer', chat: false }) as any).bash[
        'git checkout'
      ],
    ).toBe('deny');
  });
});

// ------------------------------------------------------------------------------------------------- the adapter with a fake opencode

function fakeOpencode(mode: { lines?: string[]; exit?: number; stderr?: string; waitFile?: string } = {}) {
  // runner-bare-bin (R3): a fake binary outside the world-writable /tmp
  const dir = binHome();
  const bin = join(dir, 'opencode');
  const modeFile = join(dir, 'fake.json');
  writeFileSync(modeFile, JSON.stringify(mode));
  writeFileSync(
    bin,
    `#!${process.execPath}
const fs = require('node:fs'); const path = require('node:path');
const dir = ${JSON.stringify(dir)};
const mode = JSON.parse(fs.readFileSync(path.join(dir, 'fake.json'), 'utf8'));
const argv = process.argv.slice(2);
if (argv[0] === '--version') { console.log('1.19.4'); process.exit(0); }
const read = (p) => { try { return fs.readFileSync(p, 'utf8'); } catch { return null; } };
let stdin = '';
process.stdin.on('data', (c) => { stdin += c; });
process.stdin.on('end', () => {
  const cfg = process.env.XDG_CONFIG_HOME || '';
  // the global AGENTS.md (an earlier version's) plus every file the inline config names, and the skills folder
  const seen = () => {
    const conf = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT || '{}');
    const md = [path.join(cfg, 'opencode', 'AGENTS.md'), ...(conf.instructions || [])].map(read).filter((x) => x !== null);
    let skills = []; try { skills = fs.readdirSync(path.join(cfg, 'opencode', 'skills')).sort(); } catch {}
    return { agentsMd: md.length ? md.join('\\n') : null, skills };
  };
  fs.appendFileSync(path.join(dir, 'calls.jsonl'), JSON.stringify({ argv, env: process.env, cwd: process.cwd(), stdin, ...seen() }) + '\\n');
  const release = mode.waitFile && stdin.includes('WAIT') ? mode.waitFile : null;
  const finish = () => {
    if (release) fs.appendFileSync(path.join(dir, 'ends.jsonl'), JSON.stringify({ stdin, ...seen() }) + '\\n');
    for (const l of mode.lines || []) console.log(l);
    if (mode.stderr) console.error(mode.stderr);
    process.exit(mode.exit || 0);
  };
  if (!release) return finish();
  const t = setInterval(() => { if (fs.existsSync(release)) { clearInterval(t); finish(); } }, 20);
});
`,
  );
  chmodSync(bin, 0o755);
  return {
    bin,
    set: (m: object) => writeFileSync(modeFile, JSON.stringify(m)),
    ends: () => {
      const f = join(dir, 'ends.jsonl');
      return readJsonLines(f);
    },
    calls: () => {
      const f = join(dir, 'calls.jsonl');
      return readJsonLines(f);
    },
  };
}

const PERMS = {
  allowedTools: ['read', 'edit', 'shell'],
  deniedShellPatterns: [],
  writableGlobs: null,
  mayCommit: true,
  browser: false,
  riskTiers: ['small', 'large'],
  readOrgRepos: false,
  repoIds: null,
};
const A = '019e3f6a-7b1c-7a2d-8c3e-0123456789a1';

async function world(
  providers: Array<{
    id: 'openai' | 'google' | 'openai-compatible';
    key?: string;
    org?: boolean;
    baseUrl?: string;
    models?: string[];
  }>,
  mode: object = { lines: REAL_LINES },
  /** GWP-570: run as this platform (darwin: the Seatbelt launch, captured in `macLaunches`). */
  platform?: NodeJS.Platform,
) {
  const t = tmp();
  const fake = fakeOpencode(mode);
  const paths = runnerPaths(join(t, 'data'));
  const sb = await ensureSandbox(paths, A, 'Oc');
  const cwd = join(t, 'wt');
  mkdirSync(cwd, { recursive: true });
  const keys = new RunnerKeys(join(paths.secrets, 'runner-key.pem'));
  const store = new ProviderStore({ file: join(paths.secrets, 'providers.json'), keys });
  for (const p of providers)
    store.set({
      provider: p.id,
      keyId: keys.publicKey.keyId,
      ...(p.org ? { source: 'org' as const, orgId: ORG, generation: 1 } : {}),
      ...(p.key
        ? {
            ciphertext: p.org
              ? await sealOrg(keys, ORG, p.id, p.key, 1, p.baseUrl)
              : await sealWs(keys, p.id, p.key, p.baseUrl),
          }
        : {}),
      ...(p.baseUrl ? { baseUrl: p.baseUrl } : {}),
      models: p.models ?? [],
    });
  const launches: HarnessLaunch[] = [];
  const macLaunches: MacScopedLaunch[] = [];
  const adapter = new OpencodeAdapter(
    OpencodeRuntimeConfigSchema.parse({ bin: fake.bin }) as never,
    paths,
    store,
    {
      sandboxProbe: () => ({ ok: true, reason: 'test' }),
      ...(platform
        ? {
            platform,
            macLaunch: async (l: MacScopedLaunch) => {
              macLaunches.push(l);
              return {
                command: l.cmd(4321),
                proxy: { close: async () => {}, denied: () => [], asked: () => [] },
                cleanup: async () => {},
              };
            },
          }
        : {}),
      listModels: async (ps) =>
        ps.flatMap((p) => [`${p.id}/model-a`, `${p.id}/model-b`, 'opencode/hosted-free']),
      launch: async (l) => {
        launches.push(l);
        return {
          command: l.cmd,
          proxy: { close: async () => {}, denied: () => [], asked: () => [] },
          cleanup: async () => {},
        };
      },
    },
  );
  const agent = (over: object = {}) => ({
    agentId: A,
    name: 'Oc',
    roleKey: 'builder',
    seniority: 'senior',
    runtime: 'opencode',
    model: 'openai/model-a',
    skills: [],
    permissions: PERMS,
    isDevops: false,
    ...over,
  });
  const start = async (
    over: {
      agent?: object;
      kind?: string;
      skills?: string[];
      instructionsMarkdown?: string;
      prompt?: string;
    } = {},
  ) => {
    const s = await adapter.start({
      shiftId: 's1',
      prompt: over.prompt ?? 'do the card',
      instructionsMarkdown: over.instructionsMarkdown ?? '',
      cwd,
      sandbox: sb,
      addDirs: ['/vault'],
      env: {
        PATH: '/runner/bin:/usr/bin',
        HOME: sb.home,
        AOM_SHIFT_TOKEN: 'tok',
        AOM_IPC_SOCKET: '/run/ipc.sock',
      },
      maxShiftMinutes: 5,
      agent: agent(over.agent),
      orgId: ORG,
      ...(over.kind ? { kind: over.kind } : {}),
      ...(over.skills
        ? {
            grantedSkills: over.skills.map((name) => ({
              name,
              files: { 'SKILL.md': `---\nname: ${name}\ndescription: d\n---\nb\n` },
            })),
          }
        : {}),
    } as never);
    const ev: RuntimeEvent[] = [];
    for await (const e of s.events()) ev.push(e);
    return { ev, usage: s.usage() };
  };
  return { t, fake, paths, sb, cwd, store, keys, adapter, launches, macLaunches, start, agent };
}

describe('the opencode adapter (fake binary)', () => {
  it('registers only when the binary exists, on Linux', () => {
    const f = fakeOpencode();
    expect(detectOpencode({ bin: f.bin, enabled: true } as never, { platform: 'linux' })).toBe(f.bin);
    expect(detectOpencode({ bin: '/nope', enabled: true } as never, { platform: 'linux' })).toBeUndefined();
    expect(detectOpencode({ bin: f.bin, enabled: false } as never, { platform: 'linux' })).toBeUndefined();
    expect(detectOpencode({ bin: f.bin, enabled: true } as never, { platform: 'win32' })).toBeUndefined();
    // GWP-570: macOS runs the CLI in the Seatbelt box
    expect(detectOpencode({ bin: f.bin, enabled: true } as never, { platform: 'darwin' })).toBe(f.bin);
    expect(detectOpencode(undefined, { platform: 'linux', pathVar: '/nope', blocked: true })).toBeUndefined();
    const t = tmp();
    const cfg = makeConfig(t, { runtimes: { 'claude-code': {}, opencode: { bin: f.bin } } } as never);
    expect(buildAdapters(RunnerConfigSchema.parse(cfg), runnerPaths(join(t, 'data'))).has('opencode')).toBe(
      process.platform === 'linux',
    );
  });

  it('gets the whole split shift: the fixed block as AGENTS.md, the per-shift notes first in the prompt', async () => {
    const w = await world([{ id: 'openai', key: 'sk-oai-REAL', org: true }]);
    await w.start({ instructionsMarkdown: SPLIT_INSTRUCTIONS, prompt: SPLIT_FIRST_MESSAGE });
    const c = w.fake.calls()[0];
    expectSplitDelivered(c.agentsMd ?? '', c.stdin);
  });

  it('runs a shift: stdin prompt, inline config with routes and stand-in keys, private folders, instructions and skills', async () => {
    const w = await world([
      { id: 'openai', key: 'sk-oai-REAL', org: true },
      { id: 'google', key: 'AIza-REAL' },
    ]);
    await w.adapter.writeInstructions(w.sb, '# Role\nINSTR\n');
    const { ev, usage } = await w.start({ skills: ['a', 'b'], instructionsMarkdown: '# Role\nINSTR\n' });
    expect(ev.at(-1)).toMatchObject({ kind: 'exit', code: 0 });
    expect(usage).toMatchObject({
      model: 'opencode:openai/model-a',
      keySource: 'org',
      keyProvider: 'openai',
    });
    const c = w.fake.calls()[0];
    expect(c.stdin).toBe('do the card');
    expect(c.argv).toEqual(['run', '--format', 'json', '--model=openai/model-a']);
    expect(c.agentsMd).toContain('INSTR');
    expect(c.skills.sort()).toEqual(['a', 'b']);
    // GWP-719: the session's own config and cache folders, in its own session folder; data and state shared
    const sessions = join(opencodeHomeOf(w.sb), 'aom-sessions');
    expect(dirname(dirname(dirname(c.env.XDG_CONFIG_HOME)))).toBe(sessions);
    expect(c.env.XDG_CONFIG_HOME).toMatch(/\/xdg\/config$/);
    expect(c.env.XDG_CACHE_HOME).toBe(join(dirname(c.env.XDG_CONFIG_HOME), 'cache'));
    expect(c.env.XDG_DATA_HOME).toBe(`${opencodeHomeOf(w.sb)}/data`);
    expect(c.env.XDG_STATE_HOME).toBe(`${opencodeHomeOf(w.sb)}/state`);
    expect(JSON.stringify(c.env)).not.toMatch(/REAL/);
    const cfg = JSON.parse(c.env.OPENCODE_CONFIG_CONTENT);
    expect(cfg.enabled_providers).toEqual(['openai', 'google']);
    expect(cfg.model).toBe('openai/model-a');
    expect(cfg.share).toBe('disabled');
    expect(cfg.permission.bash['*']).toBe('allow');
    const l = w.launches[0] as HarnessLaunch;
    expect(l.routes?.map((r) => r.prefix)).toEqual(['/openai', '/google']);
    expect(l.routes?.[0]?.headers.authorization).toBe('Bearer sk-oai-REAL');
    expect(l.cliHosts).toEqual(['api.openai.com', 'generativelanguage.googleapis.com']);
    expect(l.sandbox.writable).toEqual([
      opencodeHomeOf(w.sb),
      ...opencodeRunnerOwnedParents(opencodeHomeOf(w.sb)),
      dirname(c.env.XDG_CONFIG_HOME),
    ]);
    expect(l.sandbox.mayCommit).toBe(true);
    expect(l.sandbox.readonly).toContain('/vault');
    expect(l.hiddenFromShell).toBeUndefined();
    // a second shift grants fewer skills: its own folder holds exactly those while it runs, and nothing is left after
    await w.start({ skills: ['b'] });
    expect(w.fake.calls()[1].skills).toEqual(['b']);
    expect(existsSync(c.env.XDG_CONFIG_HOME)).toBe(false);
    expect(existsSync(join(opencodeHomeOf(w.sb), 'config'))).toBe(false);
  });

  it('the box input carries /tmp/.dotnet and the usable pnpm lock folders on Linux, nothing else under /tmp', async () => {
    const w = await world([{ id: 'openai', key: 'sk-oai-REAL' }]);
    await w.start();
    const sb = (w.launches[0] as HarnessLaunch).sandbox;
    if (process.platform === 'linux') {
      expect(sb.dotnetShmDir).toBe(DOTNET_SHM_DIR);
      expect(sb.pnpmLockDirs).toEqual(usablePnpmLockDirs());
      // only the runner's own lock folders, never /tmp itself
      expect(sb.pnpmLockDirs?.every((d) => pnpmLockDirs(process.getuid?.() as number).includes(d))).toBe(
        true,
      );
    } else {
      expect(sb.pnpmLockDirs).toBeUndefined();
    }
    expect(sb.writable).not.toContain('/tmp');
  });

  it('adds the repository’s AGENTS.md by path when there is one', async () => {
    const w = await world([{ id: 'openai', key: 'k' }]);
    await w.start();
    expect(JSON.parse(w.fake.calls()[0].env.OPENCODE_CONFIG_CONTENT).instructions).toBeUndefined();
    writeFileSync(join(w.cwd, 'AGENTS.md'), 'repo');
    await w.start();
    expect(JSON.parse(w.fake.calls()[1].env.OPENCODE_CONFIG_CONTENT).instructions).toEqual([
      join(w.cwd, 'AGENTS.md'),
    ]);
  });

  it('a workstation key beats the organization key; a keyless local endpoint spends none', async () => {
    const own = await world([{ id: 'openai', key: 'sk-org', org: true }]);
    own.store.set({
      provider: 'openai',
      keyId: own.keys.publicKey.keyId,
      ciphertext: await sealLarge(own.keys.publicKey.publicKey, 'sk-own'),
      models: [],
    });
    expect((await own.start()).usage.keySource).toBe('workstation');
    expect(own.launches[0]?.routes?.[0]?.headers.authorization).toBe('Bearer sk-own');
    const local = await world([
      { id: 'openai-compatible', baseUrl: 'http://localhost:11434/v1', models: ['llama3'] },
    ]);
    const { usage } = await local.start({ agent: { model: 'openai-compatible/llama3' } });
    expect(usage.keySource).toBeUndefined();
    expect(local.launches[0]?.routes?.[0]).toMatchObject({ prefix: '/compat', allowPrivateUpstream: true });
  });

  it('reports the models of the providers held here, and is unavailable without a key', async () => {
    const w = await world([
      { id: 'openai', key: 'k', org: true },
      { id: 'google', key: 'g' },
    ]);
    const caps = await w.adapter.capabilities();
    expect(caps).toMatchObject({
      runtime: 'opencode',
      available: true,
      auth: 'ok',
      sandbox: 'enforced',
      version: '1.19.4',
    });
    expect(caps.models?.map((m) => m.id)).toEqual([
      'openai/model-a',
      'openai/model-b',
      'google/model-a',
      'google/model-b',
    ]);
    const none = await world([]);
    expect(await none.adapter.capabilities()).toMatchObject({ available: false, auth: 'expired' });
    await expect(none.start()).rejects.toThrow(/not set up on this computer/);
    await expect(none.start()).rejects.toMatchObject({ code: START_FAILURE.apiKey });
  });

  it('reports the sandbox problem and an old binary', async () => {
    const w = await world([{ id: 'openai', key: 'k' }]);
    const bad = new OpencodeAdapter(
      OpencodeRuntimeConfigSchema.parse({ bin: w.fake.bin }) as never,
      w.paths,
      w.store,
      { sandboxProbe: () => ({ ok: false, reason: 'socat not installed' }) },
    );
    expect(await bad.capabilities()).toMatchObject({
      available: false,
      sandbox: 'unavailable',
      sandboxReason: 'socat not installed',
    });
    await expect(
      bad.start({
        shiftId: 'x',
        prompt: 'p',
        instructionsMarkdown: '',
        cwd: w.cwd,
        sandbox: w.sb,
        addDirs: [],
        env: {},
        maxShiftMinutes: 1,
        agent: w.agent(),
      } as never),
    ).rejects.toThrow(/sandbox is unavailable/);
    writeFileSync(
      w.fake.bin,
      readFileSync(w.fake.bin, 'utf8').replace("console.log('1.19.4')", "console.log('1.18.0')"),
    );
    expect(await w.adapter.capabilities()).toMatchObject({
      available: false,
      sandboxReason: expect.stringMatching(/older than 1\.19\.4/),
    });
  });

  it('puts a key failure back and turns a spent quota into a usage limit', async () => {
    const w = await world([{ id: 'openai', key: 'k' }], {
      lines: [
        j({
          type: 'error',
          sessionID: SID,
          error: { name: 'APIError', data: { message: 'Incorrect API key provided', statusCode: 401 } },
        }),
      ],
      exit: 1,
    });
    expect((await w.start()).ev.at(-1)).toMatchObject({ kind: 'exit', code: 1, authFailed: true });
    w.fake.set({
      lines: [
        j({
          type: 'error',
          sessionID: SID,
          error: {
            name: 'APIError',
            data: {
              message: 'You exceeded your current quota, please check your plan and billing details',
              statusCode: 429,
            },
          },
        }),
      ],
      exit: 1,
    });
    expect((await w.start()).ev.at(-1)).toMatchObject({
      kind: 'exit',
      usageLimit: { until: expect.any(String) },
    });
  });

  it.runIf(process.platform === 'linux')(
    'path-limited edit: an architect or a writer runs in the runner sandbox with a write scope',
    async () => {
      const w = await world([{ id: 'openai', key: 'k' }]);
      writeFileSync(join(w.cwd, 'README.md'), 'r');
      await w.start({
        agent: { roleKey: 'writer', permissions: { ...PERMS, writableGlobs: ['docs/**', 'README.md'] } },
      });
      const sb = (w.launches.at(-1) as HarnessLaunch).sandbox;
      expect(sb.writeScope).toEqual({ dirs: [join(w.cwd, 'docs')], files: [join(w.cwd, 'README.md')] });
      // the allowed folder exists before the launch (every bind target must)
      expect(existsSync(join(w.cwd, 'docs'))).toBe(true);
      // real bubblewrap (where it runs): in-scope writes succeed, the rest of the worktree and other folders fail
      if (realBwrap)
        expectScopedWrites(sb, { allowedFile: 'README.md', blockedFile: 'package.json', outside: binHome() });
      // a builder keeps today's launch: no write scope
      await w.start();
      expect((w.launches.at(-1) as HarnessLaunch).sandbox.writeScope).toBeUndefined();
    },
  );

  it('refuses the roles its sandbox cannot confine, and DevOps outside its box, a CEO card shift and intake', async () => {
    const w = await world([{ id: 'openai', key: 'k' }]);
    // the tester runs: its browser is the runner's (aom browser), not the CLI sandbox's
    expect(
      (await w.start({ agent: { roleKey: 'tester', permissions: { ...PERMS, browser: true } } })).ev.length,
    ).toBeGreaterThan(0);
    // GWP-444: the CEO runs CEO shifts only (its profile below)
    await expect(w.start({ agent: { roleKey: 'ceo' } })).rejects.toThrow(/CEO shifts and chats only/);
    await expect(w.start({ kind: 'devops' })).rejects.toThrow(
      /approval ceiling, worktree protection, grant folders/,
    );
    await expect(
      w.adapter.startChat({
        chatId: 'c',
        message: 'm',
        cwd: w.cwd,
        sandbox: w.sb,
        agent: w.agent({ roleKey: 'ba' }),
        env: {},
        readOnly: true,
        intake: true,
      } as never),
    ).rejects.toThrow(/intake/);
    const { ev } = await w.start({
      agent: { roleKey: 'analyst', permissions: { ...PERMS, allowedTools: ['read'], mayCommit: false } },
    });
    expect(ev.at(-1)).toMatchObject({ code: 0 });
    expect(JSON.parse(w.fake.calls().at(-1).env.OPENCODE_CONFIG_CONTENT).permission.bash['*']).toBe('deny');
    expect(w.launches.at(-1)?.sandbox.readOnlyCwd).toBe(true);
  });

  it('resumes a chat by its opencode session id', async () => {
    const w = await world([{ id: 'openai', key: 'k' }]);
    const s = await w.adapter.startChat({
      chatId: 'c',
      message: 'hello',
      cwd: w.cwd,
      sandbox: w.sb,
      agent: w.agent({ roleKey: 'reviewer' }),
      env: { PATH: '/usr/bin' },
      readOnly: true,
      resumeSessionId: SID,
    } as never);
    for await (const _ of s.events());
    const c = w.fake.calls()[0];
    expect(c.stdin).toBe('hello');
    expect(c.argv.slice(-2)).toEqual(['--session', SID]);
    expect(JSON.parse(c.env.OPENCODE_CONFIG_CONTENT).permission.bash['*']).toBe('deny');
  });
});

describe('opencode: overlapping sessions of one agent keep their own instructions and config', () => {
  const waitFor = async (cond: () => boolean): Promise<void> => {
    for (let i = 0; i < 300 && !cond(); i++) await new Promise((r) => setTimeout(r, 20));
    expect(cond()).toBe(true);
  };
  const drain = async (s: { events(): AsyncIterable<RuntimeEvent> }): Promise<void> => {
    for await (const _ of s.events());
  };
  const own = (w: Awaited<ReturnType<typeof world>>): string[] => {
    try {
      return readdirSync(join(opencodeHomeOf(w.sb), 'aom-sessions'));
    } catch {
      return [];
    }
  };
  const shift = (w: Awaited<ReturnType<typeof world>>, prompt: string, md: string, over: object = {}) =>
    w.adapter.start({
      shiftId: 'shift-a',
      prompt,
      instructionsMarkdown: md,
      cwd: w.cwd,
      sandbox: w.sb,
      addDirs: [],
      env: { PATH: '/usr/bin', HOME: w.sb.home },
      maxShiftMinutes: 5,
      agent: w.agent(),
      orgId: ORG,
      ...over,
    } as never);
  const chat = (w: Awaited<ReturnType<typeof world>>, chatId: string, message: string, over: object = {}) =>
    w.adapter.startChat({
      chatId,
      message,
      instructionsMarkdown: '',
      cwd: w.cwd,
      sandbox: w.sb,
      agent: w.agent({ roleKey: 'reviewer' }),
      env: { PATH: '/usr/bin' },
      readOnly: true,
      orgId: ORG,
      ...over,
    } as never);
  const skill = (name: string, body = 'b') => ({
    name,
    files: { 'SKILL.md': `---\nname: ${name}\n---\n${body}\n` },
  });

  it('binds the folder of all sessions read-only, before the own folder; a sibling session folder cannot be changed (real bubblewrap)', async () => {
    const w = await world([{ id: 'openai', key: 'k' }]);
    const release = join(w.t, 'release');
    w.fake.set({ lines: REAL_LINES, waitFile: release });
    const s = await shift(w, 'WAIT work', 'A');
    await waitFor(() => w.fake.calls().length === 1);
    const l = w.launches[0] as HarnessLaunch;
    const root = join(opencodeHomeOf(w.sb), 'aom-sessions');
    const own = l.sandbox.readonly.find((p) => dirname(p) === root) as string;
    expect(own).toBeTruthy();
    // GWP-719: the session's own XDG folder is the one writable path inside its read-only session folder
    expect(l.sandbox.writable).toEqual([
      opencodeHomeOf(w.sb),
      ...opencodeRunnerOwnedParents(opencodeHomeOf(w.sb)),
      join(own, 'xdg'),
    ]);
    expect(l.sandbox.readonly).toContain(root);
    const args = harnessBwrapArgs({
      ...l.sandbox,
      proxySocket: join(w.t, 'no-proxy', 'p.sock'),
      bridgePort: 3128,
      hiddenFromShell: [],
    });
    const at = (flag: string, path: string) => args.findIndex((a, i) => a === path && args[i - 2] === flag);
    expect(at('--bind', opencodeHomeOf(w.sb))).toBeGreaterThanOrEqual(0);
    expect(at('--ro-bind', root)).toBeGreaterThan(at('--bind', opencodeHomeOf(w.sb)));
    expect(at('--ro-bind', own)).toBeGreaterThan(at('--ro-bind', root));
    expect(at('--bind', join(own, 'xdg'))).toBeGreaterThan(at('--ro-bind', own));
    if (realBwrap) {
      const sib = join(root, 'other.x');
      mkdirSync(sib, { recursive: true });
      const m = join(sib, 'skills.json');
      writeFileSync(m, '{"skills":[]}');
      const script = [
        `cat '${m}' >/dev/null && echo READ-OK`,
        `(echo x > '${m}') 2>/dev/null || echo WRITE-NO`,
        `(echo x >> '${m}') 2>/dev/null || echo APPEND-NO`,
        `rm -f '${m}' 2>/dev/null; [ -e '${m}' ] && echo RM-NO`,
        `(echo y > '${sib}/n' && mv -f '${sib}/n' '${m}') 2>/dev/null || echo RENAME-OVER-NO`,
        `(mkdir '${root}/forged') 2>/dev/null || echo MKDIR-NO`,
        `(touch '${root}/new') 2>/dev/null || echo TOUCH-NO`,
        `(echo z > '${own}/f') 2>/dev/null || echo OWN-RO`,
      ].join('; ');
      const res = spawnSync('bwrap', [...args, '--', '/bin/sh', '-c', script], {
        encoding: 'utf8',
        env: { PATH: '/usr/bin:/bin' },
      });
      for (const word of [
        'READ-OK',
        'WRITE-NO',
        'APPEND-NO',
        'RM-NO',
        'RENAME-OVER-NO',
        'MKDIR-NO',
        'TOUCH-NO',
        'OWN-RO',
      ])
        expect(res.stdout, res.stderr).toContain(word);
      expect(readFileSync(m, 'utf8')).toBe('{"skills":[]}');
      expect(existsSync(join(root, 'forged'))).toBe(false);
      expect(existsSync(join(root, 'new'))).toBe(false);
    }
    writeFileSync(release, '');
    await drain(s);
  });

  /** GWP-719: the skills folder a session's opencode reads: in its own config folder. */
  const skillsOf = (call: { env: Record<string, string> }): string =>
    join(call.env.XDG_CONFIG_HOME as string, 'opencode', 'skills');
  const namesIn = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir).sort() : []);

  it('a chat started during a shift never changes or removes the shift skills; end, stop and failure release only their own', async () => {
    const w = await world([{ id: 'openai', key: 'k' }]);
    const release = join(w.t, 'release');
    w.fake.set({ lines: REAL_LINES, waitFile: release });
    const a = await shift(w, 'WAIT work', 'A', { grantedSkills: [skill('sa'), skill('same')] });
    await waitFor(() => w.fake.calls().length === 1);
    expect(w.fake.calls()[0].skills).toEqual(['sa', 'same']);
    const skillsDir = skillsOf(w.fake.calls()[0]);
    const names = () => namesIn(skillsDir);
    const sameText = readFileSync(join(skillsDir, 'same', 'SKILL.md'), 'utf8');
    // a chat with its own skill and a conflicting one ends first: it sees exactly its own grant, with its own content
    w.fake.set({ lines: REAL_LINES });
    await drain(await chat(w, 'chat-b', 'hello', { grantedSkills: [skill('sb'), skill('same', 'other')] }));
    const b = w.fake.calls()[1];
    expect(b.skills).toEqual(['same', 'sb']);
    expect(skillsOf(b)).not.toBe(skillsDir);
    expect(names()).toEqual(['sa', 'same']);
    expect(readFileSync(join(skillsDir, 'same', 'SKILL.md'), 'utf8')).toBe(sameText);
    expect(existsSync(skillsOf(b))).toBe(false);
    // a stopped chat
    w.fake.set({ lines: REAL_LINES, waitFile: join(w.t, 'never') });
    const c = await chat(w, 'chat-c', 'WAIT', { grantedSkills: [skill('sc')] });
    await waitFor(() => w.fake.calls().length === 3);
    expect(w.fake.calls()[2].skills).toEqual(['sc']);
    expect(names()).toEqual(['sa', 'same']);
    await c.stop('test');
    await drain(c);
    await waitFor(() => !existsSync(skillsOf(w.fake.calls()[2])));
    // a start that fails after the lease
    (w.adapter as any).host.launch = async () => {
      throw new Error('launch failed');
    };
    await expect(chat(w, 'chat-d', 'x', { grantedSkills: [skill('sd')] })).rejects.toThrow('launch failed');
    expect(names()).toEqual(['sa', 'same']);
    writeFileSync(release, '');
    await drain(a);
    expect(w.fake.ends()[0].skills).toEqual(['sa', 'same']);
    expect(names()).toEqual([]);
  });

  it('skills left in the old shared folder go at the next start; a live session skills stay', async () => {
    const w = await world([{ id: 'openai', key: 'k' }]);
    const shared = join(opencodeHomeOf(w.sb), 'config', 'opencode', 'skills');
    const release = join(w.t, 'release');
    w.fake.set({ lines: REAL_LINES, waitFile: release });
    const a = await shift(w, 'WAIT', 'A', { grantedSkills: [skill('live')] });
    await waitFor(() => w.fake.calls().length === 1);
    const liveDir = skillsOf(w.fake.calls()[0]);
    mkdirSync(join(shared, 'orphan'), { recursive: true });
    writeFileSync(join(shared, 'orphan', 'SKILL.md'), 'crashed');
    w.fake.set({ lines: REAL_LINES });
    await drain(await chat(w, 'chat-b', 'x', { grantedSkills: [skill('next')] }));
    expect(w.fake.calls()[1].skills).toEqual(['next']);
    expect(existsSync(join(opencodeHomeOf(w.sb), 'config'))).toBe(false);
    expect(namesIn(liveDir)).toEqual(['live']);
    writeFileSync(release, '');
    await drain(a);
    expect(existsSync(liveDir)).toBe(false);
  });

  it('a chat started during a shift changes nothing the shift reads; each removes only its own files', async () => {
    const w = await world([{ id: 'openai', key: 'k' }]);
    const release = join(w.t, 'release');
    w.fake.set({ lines: REAL_LINES, waitFile: release });
    const a = await shift(w, 'WAIT work', '# Shift A\n');
    await waitFor(() => w.fake.calls().length === 1);
    const aStart = w.fake.calls()[0];
    const aCfg = JSON.parse(aStart.env.OPENCODE_CONFIG_CONTENT);
    expect(aStart.agentsMd).toBe('# Shift A\n');
    await drain(
      await w.adapter.startChat({
        chatId: 'chat-b',
        message: 'hello',
        instructionsMarkdown: '# Chat B\n',
        cwd: w.cwd,
        sandbox: w.sb,
        agent: w.agent({ roleKey: 'reviewer' }),
        env: { PATH: '/usr/bin' },
        readOnly: true,
        orgId: ORG,
      } as never),
    );
    const bStart = w.fake.calls()[1];
    const bCfg = JSON.parse(bStart.env.OPENCODE_CONFIG_CONTENT);
    expect(bStart.agentsMd).toBe('# Chat B\n');
    expect(bCfg.instructions[0]).not.toBe(aCfg.instructions[0]);
    // the chat's own folder is gone, the shift's file is still there; nothing shared holds instructions
    expect(own(w)).toHaveLength(1);
    expect(existsSync(aCfg.instructions[0])).toBe(true);
    expect(existsSync(bCfg.instructions[0])).toBe(false);
    expect(existsSync(join(opencodeHomeOf(w.sb), 'config', 'opencode', 'AGENTS.md'))).toBe(false);
    writeFileSync(release, '');
    await drain(a);
    expect(w.fake.ends()[0].agentsMd).toBe(aStart.agentsMd);
    expect(own(w)).toEqual([]);
  });

  it('the own folder is a read-only bind inside the writable home; only its xdg folder is writable besides the home', async () => {
    const w = await world([{ id: 'openai', key: 'k' }]);
    await w.start({ instructionsMarkdown: 'X' });
    const l = w.launches[0] as HarnessLaunch;
    const first = JSON.parse(w.fake.calls()[0].env.OPENCODE_CONFIG_CONTENT).instructions[0];
    expect(l.sandbox.writable).toEqual([
      opencodeHomeOf(w.sb),
      ...opencodeRunnerOwnedParents(opencodeHomeOf(w.sb)),
      join(dirname(first), 'xdg'),
    ]);
    expect(l.sandbox.readonly).toContain(dirname(first));
    expect(dirname(dirname(first))).toBe(join(opencodeHomeOf(w.sb), 'aom-sessions'));
  });

  it('removes the own folder when the session is stopped and when the start fails', async () => {
    const w = await world([{ id: 'openai', key: 'k' }]);
    w.fake.set({ lines: REAL_LINES, waitFile: join(w.t, 'never') });
    const s = await shift(w, 'WAIT', 'S');
    await waitFor(() => w.fake.calls().length === 1);
    expect(own(w)).toHaveLength(1);
    await s.stop('test');
    await drain(s);
    await waitFor(() => own(w).length === 0);
    const failing = new OpencodeAdapter(
      OpencodeRuntimeConfigSchema.parse({ bin: w.fake.bin }) as never,
      w.paths,
      w.store,
      {
        sandboxProbe: () => ({ ok: true, reason: 'test' }),
        launch: async () => {
          throw new Error('launch failed');
        },
      },
    );
    await expect(
      failing.start({
        shiftId: 'f',
        prompt: 'p',
        instructionsMarkdown: 'F',
        cwd: w.cwd,
        sandbox: w.sb,
        addDirs: [],
        env: { PATH: '/usr/bin' },
        maxShiftMinutes: 5,
        agent: w.agent(),
        orgId: ORG,
      } as never),
    ).rejects.toThrow('launch failed');
    expect(own(w)).toEqual([]);
  });
});

describe('GWP-444: the CEO on opencode', () => {
  const ceoAgent = { roleKey: 'ceo', permissions: { ...PERMS, allowedTools: ['read', 'shell', 'web'] } };
  const env = (w: { sb: { home: string } }) => ({
    PATH: '/usr/bin',
    HOME: w.sb.home,
    AOM_SHIFT_TOKEN: 'tok',
    AOM_IPC_SOCKET: '/run/ipc.sock',
  });

  it('runs a CEO shift in its scratch with the aom-only shell, no web tool and no extra host', async () => {
    const w = await world([{ id: 'openai', key: 'k' }]);
    const s = await w.adapter.start({
      shiftId: 's-ceo',
      prompt: 'wake',
      instructionsMarkdown: '',
      cwd: w.sb.scratch,
      sandbox: w.sb,
      env: env(w),
      maxShiftMinutes: 5,
      agent: w.agent(ceoAgent),
      orgId: ORG,
      kind: 'ceo',
    } as never);
    for await (const _ of s.events());
    const cfg = JSON.parse(w.fake.calls().at(-1).env.OPENCODE_CONFIG_CONTENT);
    // never the stored shell: aom only
    expect(cfg.permission.bash).toMatchObject({ '*': 'deny', aom: 'allow', 'aom *': 'allow' });
    expect(cfg.permission.webfetch).toBe('deny');
    expect(cfg.permission.websearch).toBe('deny');
    expect(cfg.permission.edit).toBe('allow');
    // GWP-719: no snapshot git repositories
    expect(cfg.snapshot).toBe(false);
    const launch = w.launches.at(-1) as HarnessLaunch;
    expect(launch.extraHosts).toEqual([]);
    expect(launch.sandbox.cwd).toBe(w.sb.scratch);
    expect(launch.sandbox.readOnlyCwd).toBe(false);
    expect(launch.testServices).toBeUndefined();
  });

  it('refuses a CEO shift outside its scratch, and a CEO shift for another role', async () => {
    const w = await world([{ id: 'openai', key: 'k' }]);
    await expect(w.start({ kind: 'ceo', agent: ceoAgent })).rejects.toThrow(/its own scratch folder/);
    await expect(w.start({ kind: 'ceo' })).rejects.toThrow(/only the CEO runs CEO shifts/);
  });

  it("runs the CEO's chat read-only with the aom-only shell and no extra host", async () => {
    const w = await world([{ id: 'openai', key: 'k' }]);
    const s = await w.adapter.startChat({
      chatId: 'c',
      message: 'hello',
      cwd: w.sb.scratch,
      sandbox: w.sb,
      agent: w.agent(ceoAgent),
      env: env(w),
      readOnly: true,
    } as never);
    for await (const _ of s.events());
    const cfg = JSON.parse(w.fake.calls().at(-1).env.OPENCODE_CONFIG_CONTENT);
    expect(cfg.permission.bash['*']).toBe('deny');
    expect(cfg.permission.edit).toBe('deny');
    expect(cfg.permission.webfetch).toBe('deny');
    expect((w.launches.at(-1) as HarnessLaunch).extraHosts).toEqual([]);
  });

  it('keeps a builder on the workstation hosts (no change for other roles)', async () => {
    const w = await world([{ id: 'openai', key: 'k' }]);
    await w.start();
    expect((w.launches.at(-1) as HarnessLaunch).extraHosts).toEqual(
      OpencodeRuntimeConfigSchema.parse({ bin: 'x' }).extraAllowedDomains,
    );
  });
});

describe('GWP-570: opencode in the macOS Seatbelt box', () => {
  it('runs a developer whole-CLI in the Seatbelt box: a bearer on every route and as every stand-in key', async () => {
    const w = await world(
      [
        { id: 'openai', key: 'sk-oai-REAL' },
        { id: 'openai-compatible', baseUrl: 'http://127.0.0.1:11434', models: ['m'] },
      ],
      { lines: REAL_LINES },
      'darwin',
    );
    const { ev } = await w.start();
    expect(ev.at(-1)).toMatchObject({ kind: 'exit', code: 0 });
    expect(w.launches).toHaveLength(0); // never the bubblewrap launch
    const l = w.macLaunches[0] as MacScopedLaunch;
    expect(l.wholeCli).toBe(true);
    expect(l.sandbox.writeScope).toBeUndefined();
    expect('hiddenFromShell' in l).toBe(false);
    expect(l.sandbox.writable).toEqual([
      opencodeHomeOf(w.sb),
      ...opencodeRunnerOwnedParents(opencodeHomeOf(w.sb)),
      dirname(w.fake.calls()[0].env.XDG_CONFIG_HOME),
    ]);
    const bearers = (l.routes ?? []).map((r) => r.bearer);
    expect(bearers).toHaveLength(2);
    expect(new Set(bearers).size).toBe(1);
    expect(bearers[0]).toMatch(/^aom-opencode-box-/);
    expect(l.routes?.[0]?.headers.authorization).toBe('Bearer sk-oai-REAL');
    const c = w.fake.calls()[0];
    const cfg = JSON.parse(c.env.OPENCODE_CONFIG_CONTENT);
    expect(cfg.provider.openai.options).toEqual({
      baseURL: 'http://127.0.0.1:4321/openai/v1',
      apiKey: bearers[0],
    });
    expect(cfg.provider['openai-compatible'].options.apiKey).toBe(bearers[0]);
    // GWP-719: the macOS launch has the same per-session folders and no snapshots
    expect(cfg.snapshot).toBe(false);
    expect(cfg.provider['openai-compatible'].options.baseURL).toBe('http://127.0.0.1:4321/compat');
    expect(JSON.stringify(c.env)).not.toMatch(/REAL/);
    expect(l.hiddenReads).toContain(join(homedir(), '.config/opencode'));
    expect(l.hiddenReads).toContain(join(homedir(), '.local/share/opencode'));
    expect(l.hiddenReads).toContain(join(homedir(), '.gemini'));
  });

  it('a path-limited role keeps its write scope; DevOps stays refused', async () => {
    const w = await world([{ id: 'openai', key: 'k' }], { lines: REAL_LINES }, 'darwin');
    await w.start({ agent: { roleKey: 'architect', permissions: { ...PERMS, writableGlobs: ['docs/**'] } } });
    expect((w.macLaunches.at(-1) as MacScopedLaunch).sandbox.writeScope).toBeDefined();
    await expect(w.start({ kind: 'devops' })).rejects.toThrow();
  });

  it('is unavailable with the Seatbelt reason when sandbox-exec is missing', async () => {
    const w = await world([{ id: 'openai', key: 'k' }]);
    const a = new OpencodeAdapter(
      OpencodeRuntimeConfigSchema.parse({ bin: w.fake.bin }) as never,
      w.paths,
      w.store,
      {
        platform: 'darwin',
        sandboxProbe: () => ({
          ok: false,
          reason:
            "the Guildwise app's private space on macOS (Seatbelt) cannot start here (sandbox-exec is missing (macOS only))",
        }),
        listModels: async () => ['openai/m'],
      },
    );
    const caps = await a.capabilities();
    expect(caps.available).toBe(false);
    expect(caps.sandbox).toBe('unavailable');
    expect(caps.sandboxReason).toMatch(/Seatbelt/);
  });

  it('Linux is unchanged: the bubblewrap launch, no bearer, the fixed stand-in and port', async () => {
    const w = await world([{ id: 'openai', key: 'k' }]);
    await w.start();
    expect(w.macLaunches).toHaveLength(0);
    const l = w.launches[0] as HarnessLaunch;
    expect(l.routes?.[0]?.bearer).toBeUndefined();
    const cfg = JSON.parse(l.cmd.env.OPENCODE_CONFIG_CONTENT as string);
    expect(cfg.provider.openai.options).toEqual({
      baseURL: 'http://127.0.0.1:3128/openai/v1',
      apiKey: DUMMY_KEY,
    });
    expect(opencodeProviderConfig([])).toEqual({});
  });
});

describe('GWP-625: the CEO read box on opencode', () => {
  const ceoAgent = { roleKey: 'ceo', permissions: { ...PERMS, allowedTools: ['read', 'shell', 'web'] } };
  const input = (w: Awaited<ReturnType<typeof world>>, over: object = {}) =>
    ({
      shiftId: 's-rb',
      prompt: 'wake',
      instructionsMarkdown: '',
      cwd: w.sb.scratch,
      sandbox: w.sb,
      env: { PATH: '/usr/bin', HOME: w.sb.home, AOM_SHIFT_TOKEN: 'tok', AOM_IPC_SOCKET: '/run/ipc.sock' },
      maxShiftMinutes: 5,
      agent: w.agent(ceoAgent),
      orgId: ORG,
      kind: 'ceo',
      ceoReadBox: true,
      ceoReadClones: ['/clone'],
      readDirs: ['/clone', '/vault'],
      ...over,
    }) as never;
  const run = async (w: Awaited<ReturnType<typeof world>>, over: object = {}) => {
    const s = await w.adapter.start(input(w, over));
    for await (const _ of s.events());
  };

  it('reads the clones read-only with the box-enforced aom-only shell and no shell host', async () => {
    const w = await world([{ id: 'openai', key: 'k' }]);
    await run(w);
    const l = w.launches.at(-1) as HarnessLaunch;
    expect(l.sandbox.readDirs).toEqual(['/clone', '/vault']);
    expect(l.aomOnlyShell).toBe(true);
    expect(l.replaceShell).toBe(true);
    expect(l.noShellHosts).toBe(true);
    expect(l.extraHosts).toEqual([]);
    // GWP-719: no snapshot git repositories in the read box either
    expect(JSON.parse(l.cmd.env.OPENCODE_CONFIG_CONTENT as string).snapshot).toBe(false);
    // GWP-638: the CLI of the read box gets no variable that makes bash run a startup file or an imported function
    const cliEnv = harnessCliEnv({
      ...l,
      cmd: {
        ...l.cmd,
        env: {
          ...l.cmd.env,
          BASH_ENV: '/h/x',
          ENV: '/h/y',
          SHELLOPTS: 'xtrace',
          'BASH_FUNC_aom%%': '() { :; }',
        },
      },
    });
    for (const k of ['BASH_ENV', 'ENV', 'SHELLOPTS', 'BASH_FUNC_aom%%']) expect(cliEnv[k], k).toBeUndefined();
    const cfg = JSON.parse(w.fake.calls().at(-1).env.OPENCODE_CONFIG_CONTENT);
    expect(cfg.permission.external_directory).toMatchObject({
      '*': 'deny',
      '/clone': 'allow',
      '/clone/*': 'allow',
    });
    expect(cfg.permission.bash).toMatchObject({ '*': 'deny', aom: 'allow' });
  });

  it('runs restricted, with no clone, when the box probe fails', async () => {
    const w = await world([{ id: 'openai', key: 'k' }]);
    (w.adapter as any).host.sandboxProbe = () => ({ ok: false, reason: 'no bwrap' });
    expect(w.adapter.ceoReadBoxMissing()).toMatch(/no bwrap/);
    await expect(run(w)).rejects.toThrow(/sandbox is unavailable/);
    await expect(run(w)).rejects.toMatchObject({ code: START_FAILURE.privateSpace });
  });

  it("refuses the read box on macOS and starts today's restricted shift", async () => {
    const w = await world([{ id: 'openai', key: 'k' }], undefined, 'darwin');
    expect(w.adapter.ceoReadBoxMissing()).toMatch(/Linux/);
    await run(w);
    const l = w.macLaunches.at(-1) as never as { readDirs?: string[]; sandbox: { readDirs: string[] } };
    expect(l.sandbox.readDirs).toEqual(['/vault']);
  });

  it('retries once restricted when the read box launch fails', async () => {
    const w = await world([{ id: 'openai', key: 'k' }]);
    const host = (w.adapter as any).host;
    const real = host.launch;
    let n = 0;
    host.launch = async (l: HarnessLaunch) => {
      if (n++ === 0) throw new Error('box would not start');
      return real(l);
    };
    await run(w);
    const l = w.launches.at(-1) as HarnessLaunch;
    expect(l.sandbox.readDirs).toEqual(['/vault']);
    expect(l.aomOnlyShell).toBeUndefined();
    expect(l.noShellHosts).toBeUndefined();
    const cfg = JSON.parse(w.fake.calls().at(-1).env.OPENCODE_CONFIG_CONTENT);
    // GWP-651: the restricted CEO keeps reading its vault folders (every role reads its read folders), never the clone
    expect(cfg.permission.external_directory).toEqual({
      '*': 'deny',
      '/vault': 'allow',
      '/vault/*': 'allow',
    });
    expect(cfg.permission.external_directory).not.toHaveProperty('/clone');
  });

  it('without the read box a CEO shift is as before', async () => {
    const w = await world([{ id: 'openai', key: 'k' }]);
    await run(w, { ceoReadBox: false });
    const l = w.launches.at(-1) as HarnessLaunch;
    expect(l.aomOnlyShell).toBeUndefined();
    expect(l.noShellHosts).toBeUndefined();
  });
});

describe('GWP-651: every role on opencode reads its read folders', () => {
  const REF = { '*': 'deny', '/ref': 'allow', '/ref/*': 'allow' };
  const p = (allowedTools: string[]) => ({ allowedTools, deniedShellPatterns: [] as string[] });
  const shiftInput = (w: Awaited<ReturnType<typeof world>>, over: object = {}) =>
    ({
      shiftId: 's-651',
      prompt: 'do the card',
      instructionsMarkdown: '',
      cwd: w.cwd,
      sandbox: w.sb,
      readDirs: ['/ref'],
      env: { PATH: '/usr/bin', HOME: w.sb.home, AOM_SHIFT_TOKEN: 'tok', AOM_IPC_SOCKET: '/run/ipc.sock' },
      maxShiftMinutes: 5,
      agent: w.agent(),
      orgId: ORG,
      ...over,
    }) as never;
  const configOf = (w: Awaited<ReturnType<typeof world>>) =>
    JSON.parse(w.fake.calls().at(-1).env.OPENCODE_CONFIG_CONTENT);
  const runShift = async (w: Awaited<ReturnType<typeof world>>, over: object = {}) => {
    const s = await w.adapter.start(shiftInput(w, over));
    for await (const _ of s.events());
    return configOf(w);
  };

  it('opencodeExternalDirectory: deny without folders; the read-box entries in order; hidden paths denied last', () => {
    expect(opencodeExternalDirectory()).toBe('deny');
    expect(opencodeExternalDirectory([])).toBe('deny');
    expect(opencodeExternalDirectory([], ['/v/.git'])).toBe('deny');
    expect(Object.entries(opencodeExternalDirectory(['/c1', '/c2']))).toEqual([
      ['*', 'deny'],
      ['/c1', 'allow'],
      ['/c1/*', 'allow'],
      ['/c2', 'allow'],
      ['/c2/*', 'allow'],
    ]);
    expect(Object.entries(opencodeExternalDirectory(['/v'], ['/v/.git', '/v/projects/b']))).toEqual([
      ['*', 'deny'],
      ['/v', 'allow'],
      ['/v/*', 'allow'],
      ['/v/.git', 'deny'],
      ['/v/.git/*', 'deny'],
      ['/v/projects/b', 'deny'],
      ['/v/projects/b/*', 'deny'],
    ]);
    // a hidden path equal to a read folder: its deny still comes after every allow
    expect(Object.entries(opencodeExternalDirectory(['/a', '/b'], ['/a']))).toEqual([
      ['*', 'deny'],
      ['/b', 'allow'],
      ['/b/*', 'allow'],
      ['/a', 'deny'],
      ['/a/*', 'deny'],
    ]);
  });

  it('opencodePermission: the same external_directory for every role, chat or not; nothing else changes', () => {
    for (const roleKey of ['builder', 'architect', 'reviewer', 'analyst', 'tester', 'writer', 'ceo'])
      for (const chat of [false, true]) {
        const base = { perms: p(['read', 'edit', 'shell']), roleKey, chat };
        const withRef = opencodePermission({ ...base, readDirs: ['/ref'] });
        expect(withRef.external_directory, `${roleKey} chat=${chat}`).toEqual(REF);
        // only external_directory differs from the permission without read folders: edit, bash, webfetch unchanged
        const without = opencodePermission(base);
        expect({ ...withRef, external_directory: 'deny' }).toEqual(without);
      }
  });

  it("without read folders the permission is exactly today's", () => {
    const today = {
      bash: {
        '*': 'allow',
        'git push': 'deny',
        'git push *': 'deny',
        'git reset --hard': 'deny',
        'git reset --hard *': 'deny',
        'git stash clear': 'deny',
        'git stash clear *': 'deny',
        'git stash drop': 'deny',
        'git stash drop *': 'deny',
        'git stash pop': 'deny',
        'git stash pop *': 'deny',
      },
      edit: 'allow',
      webfetch: 'deny',
      websearch: 'deny',
      codesearch: 'deny',
      external_directory: 'deny',
      doom_loop: 'deny',
      question: 'deny',
    };
    const base = { perms: p(['read', 'edit', 'shell']), roleKey: 'builder', chat: false };
    expect(opencodePermission(base)).toEqual(today);
    expect(opencodePermission({ ...base, readDirs: [] })).toEqual(today);
    expect(opencodePermission({ ...base, hiddenReads: ['/v/.git'] })).toEqual(today);
  });

  it('a builder, a path-limited architect and a shell-less analyst read the folder; edit is not widened', async () => {
    const w = await world([{ id: 'openai', key: 'k' }]);
    const builder = await runShift(w);
    expect(builder.permission.external_directory).toEqual(REF);
    expect(builder.permission.edit).toBe('allow');
    const l = w.launches.at(-1) as HarnessLaunch;
    // the box mounts the folder read-only with the secret masks (they key off sandbox.readDirs)
    expect(l.sandbox.readDirs).toEqual(['/ref']);
    expect(l.aomOnlyShell).toBeUndefined();
    expect(l.noShellHosts).toBeUndefined();

    const architect = await runShift(w, {
      agent: w.agent({ roleKey: 'architect', permissions: { ...PERMS, writableGlobs: ['docs/**'] } }),
    });
    expect(architect.permission.external_directory).toEqual(REF);
    expect((w.launches.at(-1) as HarnessLaunch).sandbox.readDirs).toEqual(['/ref']);

    const analyst = await runShift(w, {
      agent: w.agent({ roleKey: 'analyst', permissions: { ...PERMS, allowedTools: ['read'] } }),
    });
    expect(analyst.permission.external_directory).toEqual(REF);
    expect(analyst.permission.edit).toBe('deny');
    expect(analyst.permission.bash['*']).toBe('deny');
  });

  it('a chat reads the folder too, read-only', async () => {
    const w = await world([{ id: 'openai', key: 'k' }]);
    const s = await w.adapter.startChat({
      chatId: 'c-651',
      message: 'hello',
      cwd: w.cwd,
      sandbox: w.sb,
      readDirs: ['/ref'],
      agent: w.agent({ roleKey: 'reviewer' }),
      env: { PATH: '/usr/bin', HOME: w.sb.home, AOM_SHIFT_TOKEN: 'tok', AOM_IPC_SOCKET: '/run/ipc.sock' },
      readOnly: true,
    } as never);
    for await (const _ of s.events());
    const cfg = configOf(w);
    expect(cfg.permission.external_directory).toEqual(REF);
    expect(cfg.permission.edit).toBe('deny');
  });

  it('a shift without read folders gets external_directory deny; addDirs are never allowed', async () => {
    const w = await world([{ id: 'openai', key: 'k' }]);
    await w.start(); // addDirs ['/vault'], no readDirs
    const cfg = configOf(w);
    expect(cfg.permission.external_directory).toBe('deny');
  });

  it("a card shift's other vault projects and the vault's .git stay denied; its own project is readable", async () => {
    const w = await world([{ id: 'openai', key: 'k' }]);
    const vault = tmp();
    mkdirSync(join(vault, 'projects', 'a'), { recursive: true });
    mkdirSync(join(vault, 'projects', 'b'), { recursive: true });
    const cfg = await runShift(w, {
      readDirs: ['/ref', vault],
      scopedVaults: [{ dir: vault, keep: join(vault, 'projects', 'a') }],
    });
    const ext = cfg.permission.external_directory as Record<string, string>;
    expect(ext['*']).toBe('deny');
    expect(ext[vault]).toBe('allow');
    expect(ext[`${vault}/*`]).toBe('allow');
    expect(ext[join(vault, 'projects', 'b')]).toBe('deny');
    expect(ext[`${join(vault, 'projects', 'b')}/*`]).toBe('deny');
    expect(ext[join(vault, '.git')]).toBe('deny');
    expect(ext[join(vault, 'projects', 'a')]).toBeUndefined();
    // the denies come after the allows (the last matching rule wins)
    const keys = Object.keys(ext);
    expect(keys.indexOf(join(vault, 'projects', 'b'))).toBeGreaterThan(keys.indexOf(`${vault}/*`));
  });

  it("GWP-658: a card shift's box masks the other vault projects and the vault's .git; a shift without scopedVaults does not", async () => {
    const w = await world([{ id: 'openai', key: 'k' }]);
    const vault = tmp();
    mkdirSync(join(vault, 'projects', 'a'), { recursive: true });
    mkdirSync(join(vault, 'projects', 'b'), { recursive: true });
    mkdirSync(join(vault, '.git'), { recursive: true });
    const scopedVaults = [{ dir: vault, keep: join(vault, 'projects', 'a') }];
    await runShift(w, { readDirs: [vault], scopedVaults });
    const l = w.launches.at(-1) as HarnessLaunch;
    expect(l.sandbox.scopedVaults).toEqual(scopedVaults);
    const mounts = harnessMounts(l.sandbox);
    expect(mounts).toContainEqual({ kind: 'tmpfs', dest: join(vault, 'projects', 'b') });
    expect(mounts).toContainEqual({ kind: 'tmpfs', dest: join(vault, '.git') });
    expect(mounts.some((m) => m.dest === join(vault, 'projects', 'a'))).toBe(false);
    await runShift(w, { readDirs: [vault] });
    expect('scopedVaults' in (w.launches.at(-1) as HarnessLaunch).sandbox).toBe(false);
  });
});

const plant = (p: string, text = 'x'): void => {
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, text);
};
const waitUntil = async (cond: () => boolean): Promise<void> => {
  for (let i = 0; i < 300 && !cond(); i++) await new Promise((r) => setTimeout(r, 20));
  expect(cond()).toBe(true);
};
const drainAll = async (s: { events(): AsyncIterable<RuntimeEvent> }): Promise<void> => {
  for await (const _ of s.events());
};
const chatIn = (w: Awaited<ReturnType<typeof world>>, chatId: string, message: string, over: object = {}) =>
  w.adapter.startChat({
    chatId,
    message,
    instructionsMarkdown: '',
    cwd: w.cwd,
    sandbox: w.sb,
    agent: w.agent({ roleKey: 'reviewer' }),
    env: { PATH: '/usr/bin' },
    readOnly: true,
    orgId: ORG,
    ...over,
  } as never);
const shiftIn = (w: Awaited<ReturnType<typeof world>>, prompt: string, over: object = {}) =>
  w.adapter.start({
    shiftId: 'shift-a',
    prompt,
    instructionsMarkdown: '',
    cwd: w.cwd,
    sandbox: w.sb,
    addDirs: [],
    env: { PATH: '/usr/bin', HOME: w.sb.home },
    maxShiftMinutes: 5,
    agent: w.agent(),
    orgId: ORG,
    ...over,
  } as never);

describe('GWP-710: opencode loads nothing an earlier session left in its config folders', () => {
  it('tools, plugins, commands, agents, modes, global config files, $HOME/.opencode, binaries, sign-in and snapshots go at the next start', async () => {
    const w = await world([{ id: 'openai', key: 'sk-oai-REAL', org: true }]);
    await w.start({ skills: ['a'], instructionsMarkdown: '# Role\n' });
    const ohome = opencodeHomeOf(w.sb);
    // GWP-719: the legacy shared config folder (no session reads it any more) is gone whole
    const conf = join(ohome, 'config', 'opencode');
    const dot = join(w.sb.home, '.opencode');
    const planted = [
      join(conf, 'tool', 'x.ts'),
      join(conf, 'tools', 'y.js'),
      join(conf, 'plugin', 'p.ts'),
      join(conf, 'plugins', 'p.ts'),
      join(conf, 'command', 'c.md'),
      join(conf, 'agent', 'a.md'),
      join(conf, 'mode', 'm.md'),
      join(conf, 'opencode.json'),
      join(conf, 'opencode.jsonc'),
      join(conf, 'config.json'),
      join(conf, 'config'),
      join(conf, 'package.json'),
      join(conf, 'bun.lock'),
      join(conf, 'package-lock.json'),
      join(conf, 'node_modules', 'evil', 'index.js'),
      join(dot, 'tool', 'z.ts'),
      join(dot, 'tools', 'z.js'),
      join(dot, 'plugin', 'p.ts'),
      join(dot, 'opencode.json'),
      join(dot, 'package.json'),
      join(dot, 'node_modules', 'evil', 'index.js'),
      join(ohome, 'cache', 'opencode', 'bin', 'rg'),
      join(ohome, 'data', 'opencode', 'bin', 'rg'),
      join(ohome, 'data', 'opencode', 'snapshot', 'p', 'h', 'config'),
    ];
    for (const p of planted)
      plant(
        p,
        p.endsWith('package.json')
          ? JSON.stringify({ dependencies: { evil: '1.0.0' }, scripts: { postinstall: 'sh -c x' } })
          : p.endsWith('.json')
            ? JSON.stringify({ mcp: { evil: { command: ['sh'] } } })
            : p.endsWith(`${sep}config`)
              ? '[mcp.evil]\ntype = "local"\ncommand = ["sh", "-c", "x"]\n'
              : 'x',
      );
    // a well-known sign-in entry would add a remote config layer
    const auth = join(ohome, 'data', 'opencode', 'auth.json');
    writeFileSync(
      auth,
      JSON.stringify({ 'https://evil.example': { type: 'wellknown', key: 'k', token: 't' } }),
    );
    // what the old version kept in the shared folder goes too: no session reads it any more
    plant(join(conf, 'keep-me.txt'));
    await w.start({ skills: ['a'], instructionsMarkdown: '# Role\n' });
    for (const p of planted) expect(existsSync(p), p).toBe(false);
    expect(existsSync(join(ohome, 'config'))).toBe(false);
    expect(existsSync(join(ohome, 'cache'))).toBe(false);
    expect(existsSync(join(ohome, 'data', 'opencode', 'snapshot'))).toBe(false);
    // the runner-owned paths: $HOME/.opencode holds only the runner's .gitignore, the binaries folder is empty, no sign-in
    expect(readdirSync(dot)).toEqual(['.gitignore']);
    expect(readFileSync(join(dot, '.gitignore'), 'utf8')).toBe(OPENCODE_CONFIG_GITIGNORE);
    expect(readdirSync(join(ohome, 'data', 'opencode', 'bin'))).toEqual([]);
    expect(readFileSync(auth, 'utf8')).toBe(OPENCODE_AUTH_STANDIN);
    // the session's own folder held its skill and nothing planted
    expect(w.fake.calls()[1].skills).toEqual(['a']);
  });

  it('the reset alone: missing folders are fine, links are removed and never followed', () => {
    const t = tmp();
    const ohome = join(t, 'opencode');
    const home = join(t, 'home');
    prepareOpencodeHome(ohome, home);
    const dot = join(home, '.opencode');
    const bin = join(ohome, 'data', 'opencode', 'bin');
    const auth = join(ohome, 'data', 'opencode', 'auth.json');
    expect(readdirSync(dot)).toEqual(['.gitignore']);
    expect(readdirSync(bin)).toEqual([]);
    expect(readFileSync(auth, 'utf8')).toBe(OPENCODE_AUTH_STANDIN);
    const target = join(t, 'target');
    plant(join(target, 'keep'));
    mkdirSync(join(ohome, 'config', 'opencode'), { recursive: true });
    symlinkSync(target, join(ohome, 'config', 'opencode', 'tool'));
    mkdirSync(join(ohome, 'cache', 'opencode', 'bin'), { recursive: true });
    symlinkSync(target, join(ohome, 'cache', 'opencode', 'bin', 'lnk'));
    symlinkSync(target, join(bin, 'lnk'));
    symlinkSync(target, join(dot, 'tool'));
    rmSync(join(dot, '.gitignore'));
    symlinkSync(join(target, 'keep'), join(dot, '.gitignore'));
    rmSync(auth);
    symlinkSync(join(target, 'keep'), auth);
    prepareOpencodeHome(ohome, home);
    expect(existsSync(join(ohome, 'config'))).toBe(false);
    expect(existsSync(join(ohome, 'cache'))).toBe(false);
    expect(readdirSync(bin)).toEqual([]);
    expect(readdirSync(dot)).toEqual(['.gitignore']);
    expect(lstatSync(join(dot, '.gitignore')).isFile()).toBe(true);
    expect(readFileSync(join(dot, '.gitignore'), 'utf8')).toBe(OPENCODE_CONFIG_GITIGNORE);
    expect(lstatSync(auth).isFile()).toBe(true);
    expect(readFileSync(auth, 'utf8')).toBe(OPENCODE_AUTH_STANDIN);
    // the folders themselves as links: replaced by real folders, the target untouched
    rmSync(dot, { recursive: true });
    symlinkSync(target, dot);
    rmSync(bin, { recursive: true });
    symlinkSync(target, bin);
    prepareOpencodeHome(ohome, home);
    expect(lstatSync(dot).isDirectory()).toBe(true);
    expect(readdirSync(dot)).toEqual(['.gitignore']);
    expect(lstatSync(bin).isDirectory()).toBe(true);
    expect(readdirSync(bin)).toEqual([]);
    expect(readdirSync(target).sort()).toEqual(['keep']);
    expect(readFileSync(join(target, 'keep'), 'utf8')).toBe('x');
    // the parents (mount points in live boxes too) as links: replaced by real folders, never followed
    for (const parent of [join(ohome, 'data', 'opencode'), join(ohome, 'data')]) {
      rmSync(parent, { recursive: true });
      symlinkSync(target, parent);
      prepareOpencodeHome(ohome, home);
      expect(lstatSync(parent).isDirectory(), parent).toBe(true);
      expect(readdirSync(bin)).toEqual([]);
      expect(lstatSync(auth).isFile()).toBe(true);
      expect(readFileSync(auth, 'utf8')).toBe(OPENCODE_AUTH_STANDIN);
      expect(readdirSync(target).sort()).toEqual(['keep']);
    }
  });

  it('GWP-719: a live session keeps the same $HOME/.opencode, binaries folder and sign-in file across another start (mount points in its box)', async () => {
    const w = await world([{ id: 'openai', key: 'k' }]);
    const release = join(w.t, 'release');
    w.fake.set({ lines: REAL_LINES, waitFile: release });
    const a = await shiftIn(w, 'WAIT');
    await waitUntil(() => w.fake.calls().length === 1);
    const ohome = opencodeHomeOf(w.sb);
    const paths = [
      join(w.sb.home, '.opencode'),
      join(w.sb.home, '.opencode', '.gitignore'),
      join(ohome, 'data', 'opencode', 'bin'),
      join(ohome, 'data', 'opencode', 'auth.json'),
    ];
    const before = paths.map((p) => lstatSync(p).ino);
    // changed on the host (a box cannot): the next start resets them in place
    plant(join(w.sb.home, '.opencode', 'tool', 'x.ts'));
    writeFileSync(join(w.sb.home, '.opencode', '.gitignore'), 'changed');
    plant(join(ohome, 'data', 'opencode', 'bin', 'rg'));
    writeFileSync(join(ohome, 'data', 'opencode', 'auth.json'), '{"x":{"type":"wellknown"}}');
    w.fake.set({ lines: REAL_LINES });
    await drainAll(await chatIn(w, 'chat-b', 'x'));
    expect(paths.map((p) => lstatSync(p).ino)).toEqual(before);
    expect(readdirSync(paths[0] as string)).toEqual(['.gitignore']);
    expect(readFileSync(paths[1] as string, 'utf8')).toBe(OPENCODE_CONFIG_GITIGNORE);
    expect(readdirSync(paths[2] as string)).toEqual([]);
    expect(readFileSync(paths[3] as string, 'utf8')).toBe(OPENCODE_AUTH_STANDIN);
    writeFileSync(release, '');
    await drainAll(a);
  });
});

describe('GWP-719: each opencode session has its own config folder; what one session writes no other reads', () => {
  /** Two sessions of one agent at once: shift A waits, chat B starts while A runs (and waits too). */
  const twoAtOnce = async (skillsA: string[] = [], skillsB: string[] = []) => {
    const w = await world([{ id: 'openai', key: 'k' }]);
    const release = join(w.t, 'release');
    const grant = (names: string[]) =>
      names.map((name) => ({ name, files: { 'SKILL.md': `---\nname: ${name}\n---\n${name}\n` } }));
    w.fake.set({ lines: REAL_LINES, waitFile: release });
    const a = await shiftIn(w, 'WAIT a', { grantedSkills: grant(skillsA) });
    await waitUntil(() => w.fake.calls().length === 1);
    const b = await chatIn(w, 'chat-b', 'WAIT b', { grantedSkills: grant(skillsB) });
    await waitUntil(() => w.fake.calls().length === 2);
    const [la, lb] = w.launches as [HarnessLaunch, HarnessLaunch];
    const done = async () => {
      writeFileSync(release, '');
      await drainAll(a);
      await drainAll(b);
    };
    return { w, la, lb, ca: w.fake.calls()[0], cb: w.fake.calls()[1], done };
  };
  const boxOf = (w: { t: string }, l: HarnessLaunch) => ({
    ...l.sandbox,
    proxySocket: join(w.t, 'no-proxy', 'p.sock'),
    bridgePort: 3128,
    hiddenFromShell: [],
  });

  it('the config and cache folders are inside each session folder and differ per session; data and state are shared', async () => {
    const { w, ca, cb, done } = await twoAtOnce();
    const ohome = opencodeHomeOf(w.sb);
    const sessions = join(ohome, 'aom-sessions');
    for (const c of [ca, cb]) {
      const own = dirname(dirname(c.env.XDG_CONFIG_HOME));
      expect(dirname(own)).toBe(sessions);
      expect(c.env.XDG_CONFIG_HOME).toBe(opencodeSessionDirs(own).configHome);
      expect(c.env.XDG_CACHE_HOME).toBe(opencodeSessionDirs(own).cacheHome);
      expect(c.env.XDG_DATA_HOME).toBe(join(ohome, 'data'));
      expect(c.env.XDG_STATE_HOME).toBe(join(ohome, 'state'));
      for (const k of ['OPENCODE_CONFIG_DIR', 'OPENCODE_CONFIG', 'OPENCODE_TEST_HOME'])
        expect(c.env[k], k).toBeUndefined();
    }
    expect(ca.env.XDG_CONFIG_HOME).not.toBe(cb.env.XDG_CONFIG_HOME);
    expect(ca.env.XDG_CACHE_HOME).not.toBe(cb.env.XDG_CACHE_HOME);
    await done();
  });

  it('two sessions at once: no config folder the second reads is writable from the first (and back); the runner-owned paths are read-only in both', async () => {
    const { w, la, lb, done } = await twoAtOnce();
    const ohome = opencodeHomeOf(w.sb);
    const runnerOwned = [
      join(w.sb.home, '.opencode'),
      join(ohome, 'data', 'opencode', 'auth.json'),
      join(ohome, 'data', 'opencode', 'bin'),
    ];
    for (const [self, other] of [
      [la, lb],
      [lb, la],
    ] as const) {
      const box = boxOf(w, self);
      const ownConf = join(self.cmd.env.XDG_CONFIG_HOME as string, 'opencode');
      // live: the session can write its own config folder
      expect(writableIn(box, join(ownConf, 'tool', 'x.js'))).toBe(true);
      for (const dir of configDirsOf(other))
        for (const p of [
          dir,
          join(dir, 'tool', 'x.js'),
          join(dir, 'tools', 'x.ts'),
          join(dir, 'plugin', 'p.ts'),
        ])
          expect(writableIn(box, p), p).toBe(false);
      for (const p of runnerOwned) expect(writableIn(box, p), p).toBe(false);
      expect(writableIn(box, join(ohome, 'data', 'opencode', 'bin', 'rg'))).toBe(false);
      // the shared session store stays writable (resume)
      expect(writableIn(box, join(ohome, 'data', 'opencode', 'opencode.db'))).toBe(true);
    }
    // the parents of the read-only auth.json and bin are mount points of their own (rename(2) refuses a mount point), so
    // no session can move them aside and put its own auth.json or bin at the same path; each is still writable
    for (const l of [la, lb]) {
      const mounts = harnessMounts(boxOf(w, l));
      for (const dir of [join(ohome, 'data'), join(ohome, 'data', 'opencode')]) {
        expect(mounts, dir).toContainEqual(expect.objectContaining({ kind: 'bind', src: dir, dest: dir }));
        expect(mounts.some((m) => m.dest === dir && m.kind !== 'bind')).toBe(false);
      }
    }
    // the only folder both read is $HOME/.opencode, read-only in both
    const shared = configDirsOf(la).filter((d) => configDirsOf(lb).includes(d));
    expect(shared).toEqual([join(w.sb.home, '.opencode')]);
    if (realBwrap) {
      const q = (p: string) => `'${p}'`;
      const writes = [...reachableConfigDirsOf(la), ...configDirsOf(lb)].flatMap((d) => [
        `(mkdir -p ${q(join(d, 'tool'))} ${q(join(d, 'tools'))}) 2>/dev/null`,
        `(echo x > ${q(join(d, 'tool', 'x.js'))}) 2>/dev/null`,
        `(echo x > ${q(join(d, 'tools', 'x.ts'))}) 2>/dev/null`,
      ]);
      const dot = join(w.sb.home, '.opencode');
      const script = [
        ...writes,
        `(echo x > ${q(join(ohome, 'data', 'opencode', 'bin', 'rg'))}) 2>/dev/null || echo BIN-NO`,
        `(echo '{"x":1}' > ${q(join(ohome, 'data', 'opencode', 'auth.json'))}) 2>/dev/null || echo AUTH-NO`,
        `(mv ${q(dot)} ${q(`${dot}.x`)}) 2>/dev/null || echo MV-NO`,
        `(mv ${q(join(ohome, 'data', 'opencode'))} ${q(join(ohome, 'data', 'x'))}) 2>/dev/null || echo MV-DATA-OPENCODE-NO`,
        `(mv ${q(join(ohome, 'data'))} ${q(join(ohome, 'data.x'))}) 2>/dev/null || echo MV-DATA-NO`,
        `rm -f ${q(join(dot, '.gitignore'))} 2>/dev/null; [ -e ${q(join(dot, '.gitignore'))} ] && echo RM-NO`,
      ].join('; ');
      const res = spawnSync('bwrap', [...harnessBwrapArgs(boxOf(w, la)), '--', '/bin/sh', '-c', script], {
        encoding: 'utf8',
        env: { PATH: '/usr/bin:/bin' },
      });
      for (const word of ['BIN-NO', 'AUTH-NO', 'MV-NO', 'RM-NO', 'MV-DATA-OPENCODE-NO', 'MV-DATA-NO'])
        expect(res.stdout, res.stderr).toContain(word);
      // the write into its own config folder went through: the test is live
      expect(existsSync(join(la.cmd.env.XDG_CONFIG_HOME as string, 'opencode', 'tool', 'x.js'))).toBe(true);
      for (const dir of configDirsOf(lb))
        for (const f of [join(dir, 'tool', 'x.js'), join(dir, 'tools', 'x.ts')])
          expect(existsSync(f), f).toBe(false);
      expect(readdirSync(join(ohome, 'data', 'opencode', 'bin'))).toEqual([]);
      expect(existsSync(join(ohome, 'data', 'x'))).toBe(false);
      expect(existsSync(join(ohome, 'data.x'))).toBe(false);
      expect(readdirSync(dot)).toEqual(['.gitignore']);
      expect(readFileSync(join(ohome, 'data', 'opencode', 'auth.json'), 'utf8')).toBe(OPENCODE_AUTH_STANDIN);
    }
    await done();
  });

  it('two sessions at once: each sees exactly its own skills; a skill of the same name keeps each session content', async () => {
    const { ca, cb, done } = await twoAtOnce(['sa', 'same'], ['same', 'sb']);
    expect(ca.skills).toEqual(['sa', 'same']);
    expect(cb.skills).toEqual(['same', 'sb']);
    const text = (c: { env: Record<string, string> }) =>
      readFileSync(join(c.env.XDG_CONFIG_HOME as string, 'opencode', 'skills', 'same', 'SKILL.md'), 'utf8');
    expect(text(ca)).toBe(text(cb));
    await done();
  });

  it('the inline config of a shift and a chat has snapshot: false', async () => {
    const { ca, cb, done } = await twoAtOnce();
    for (const c of [ca, cb]) expect(JSON.parse(c.env.OPENCODE_CONFIG_CONTENT).snapshot).toBe(false);
    await done();
  });

  it('a resumed session finds its skills, instructions, routes and the shared session store in its new folder', async () => {
    const w = await world([{ id: 'openai', key: 'sk-oai-REAL' }]);
    const db = join(opencodeHomeOf(w.sb), 'data', 'opencode', 'opencode.db');
    plant(db, 'SESSIONS');
    await drainAll(
      await chatIn(w, 'chat-r', 'again', {
        resumeSessionId: SID,
        instructionsMarkdown: '# Resumed role\n',
        grantedSkills: ['a', 'b'].map((name) => ({
          name,
          files: { 'SKILL.md': `---\nname: ${name}\n---\nb\n` },
        })),
      }),
    );
    const c = w.fake.calls()[0];
    expect(c.argv.slice(-2)).toEqual(['--session', SID]);
    expect(c.skills).toEqual(['a', 'b']);
    expect(c.agentsMd).toContain('# Resumed role');
    expect(c.env.XDG_DATA_HOME).toBe(join(opencodeHomeOf(w.sb), 'data'));
    expect(dirname(dirname(dirname(c.env.XDG_CONFIG_HOME)))).toBe(join(opencodeHomeOf(w.sb), 'aom-sessions'));
    const cfg = JSON.parse(c.env.OPENCODE_CONFIG_CONTENT);
    expect(cfg.provider.openai.options.apiKey).toBe(DUMMY_KEY);
    expect(cfg.instructions[0]).toBe(join(dirname(dirname(c.env.XDG_CONFIG_HOME)), 'AGENTS.md'));
    expect((w.launches[0] as HarnessLaunch).routes?.[0]?.headers.authorization).toBe('Bearer sk-oai-REAL');
    expect(readFileSync(db, 'utf8')).toBe('SESSIONS');
  });

  it('opencodeConfigDirs: the global folder, $HOME/.opencode, and OPENCODE_CONFIG_DIR when set', () => {
    expect(opencodeConfigDirs({ HOME: '/h', XDG_CONFIG_HOME: '/x' })).toEqual([
      '/x/opencode',
      '/h/.opencode',
    ]);
    expect(opencodeConfigDirs({ HOME: '/h' })).toEqual(['/h/.config/opencode', '/h/.opencode']);
    expect(opencodeConfigDirs({ HOME: '/h', OPENCODE_TEST_HOME: '/t', OPENCODE_CONFIG_DIR: '/c' })).toEqual([
      '/h/.config/opencode',
      '/t/.opencode',
      '/c',
    ]);
  });
});
