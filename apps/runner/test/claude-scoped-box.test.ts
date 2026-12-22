import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { BUILTIN_ROLES, BUSINESS_ROLES, sealLarge } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { ClaudeCodeAdapter } from '../src/adapters/claude-code.ts';
import {
  BACKEND_SECRET_VARS,
  backendModelAccess,
  closeScopedConfigDir,
  directModelAccess,
  GATEWAY_ROUTE,
  openScopedConfigDir,
  scopedClaudeEnv,
  scopedClaudeSandbox,
} from '../src/adapters/claude-scoped-box.ts';
import type { HarnessLaunch } from '../src/adapters/harness-session.ts';
import { modelProxyPlan } from '../src/box/launch.ts';
import type { MacScopedLaunch } from '../src/box/macos-launch.ts';
import { ClaudeRuntimeConfigSchema } from '../src/config.ts';
import { ProviderStore } from '../src/direct/store.ts';
import { runnerPaths } from '../src/paths.ts';
import { harnessMounts } from '../src/sandbox/harness-sandbox.ts';
import { ensureSandbox } from '../src/sandbox/sandbox.ts';
import { RunnerKeys } from '../src/secrets/keys.ts';
import { transcriptFile } from '../src/sessions/registry.ts';
import { homeTemp } from './bin-home.ts';
import { expectScopedWrites, realBwrap } from './scoped-box-check.ts';

const role = (key: string) =>
  [...BUILTIN_ROLES, ...BUSINESS_ROLES].find((r) => r.key === key) as (typeof BUILTIN_ROLES)[number];
const A = '019e3f6a-7b1c-7a2d-8c3e-0123456789a1';

describe('model access of a path-limited Claude Code box', () => {
  it('direct Anthropic: the model route carries the credential; the box gets a stand-in only', () => {
    const plan = modelProxyPlan({ kind: 'api_key', apiKey: 'sk-ant-real' });
    const a = directModelAccess(plan, 3128);
    expect(a.routes).toEqual([plan.route]);
    expect(a.cliHosts).toEqual([]);
    const env = scopedClaudeEnv(
      { ANTHROPIC_API_KEY: 'sk-ant-real', CLAUDE_CODE_OAUTH_TOKEN: 'o', KEEP: '1' },
      a,
    );
    expect(env.ANTHROPIC_API_KEY).toBe(plan.bearer);
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    expect(env.ANTHROPIC_BASE_URL).toBe('http://127.0.0.1:3128/anthropic');
    expect(env.KEEP).toBe('1');
    expect(JSON.stringify(env)).not.toContain('sk-ant-real');
  });

  it('gateway (a local model): a /gateway route to the private upstream, the token outside the box', () => {
    const a = backendModelAccess({
      backend: 'gateway',
      source: 'workstation',
      env: {
        ANTHROPIC_BASE_URL: 'http://127.0.0.1:11434',
        ANTHROPIC_AUTH_TOKEN: 'gw-secret',
        ANTHROPIC_MODEL: 'qwen3',
      },
      bridgePort: 3128,
      nonce: 'n',
    });
    expect(a.routes[0]).toMatchObject({
      prefix: GATEWAY_ROUTE,
      upstream: 'http://127.0.0.1:11434',
      headers: { authorization: 'Bearer gw-secret' },
      allowPrivateUpstream: true,
      bearer: 'sk-ant-gw-box-n',
    });
    expect(a.routes[0]?.orgSourced).toBeUndefined();
    const env = scopedClaudeEnv(
      {
        ANTHROPIC_BASE_URL: 'http://127.0.0.1:11434',
        ANTHROPIC_AUTH_TOKEN: 'gw-secret',
        ANTHROPIC_MODEL: 'qwen3',
      },
      a,
    );
    expect(env).toMatchObject({
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:3128/gateway',
      ANTHROPIC_AUTH_TOKEN: 'sk-ant-gw-box-n',
      ANTHROPIC_MODEL: 'qwen3',
    });
    expect(JSON.stringify(env)).not.toContain('gw-secret');
  });

  it("gateway: an organization's endpoint is org-sourced (never private), an x-api-key gateway keeps its header", () => {
    const a = backendModelAccess({
      backend: 'gateway',
      source: 'org',
      env: { ANTHROPIC_BASE_URL: 'https://gw.example.com', ANTHROPIC_API_KEY: 'k' },
      bridgePort: 1,
    });
    expect(a.routes[0]).toMatchObject({ orgSourced: true, headers: { 'x-api-key': 'k' } });
    expect(a.routes[0]?.allowPrivateUpstream).toBeUndefined();
  });

  it('Bedrock and Vertex: only their hosts; the credential kept from the shell, the key file hidden', () => {
    const b = backendModelAccess({
      backend: 'bedrock',
      source: 'workstation',
      env: { AWS_REGION: 'eu-west-1' },
      bridgePort: 1,
    });
    expect(b.cliHosts).toEqual(['bedrock-runtime.eu-west-1.amazonaws.com']);
    expect(b.unsetForShell).toEqual([...BACKEND_SECRET_VARS]);
    const v = backendModelAccess({
      backend: 'vertex',
      source: 'workstation',
      env: { CLOUD_ML_REGION: 'us-east5', GOOGLE_APPLICATION_CREDENTIALS: '/s/k.json' },
      bridgePort: 1,
    });
    expect(v.cliHosts).toEqual(['us-east5-aiplatform.googleapis.com', 'oauth2.googleapis.com']);
    expect(v.hiddenFiles).toEqual(['/s/k.json']);
  });

  it("the mount plan: the scope, the box's config dir writable, its session settings read-only, the claude install read-only", () => {
    const sb = scopedClaudeSandbox({
      cwd: '/w',
      writeScope: { dirs: ['/w/docs'], files: [] },
      sandbox: { home: '/h', scratch: '/s', tmp: '/t', configDir: '/c' },
      ownDir: '/c/session-settings/x',
      claudeBin: process.execPath,
      aomReadPaths: ['/r/bin'],
      toolchainReadDirs: [],
      readDirs: [],
      gitDirs: [],
      mayCommit: true,
    });
    expect(sb.writeScope).toEqual({ dirs: ['/w/docs'], files: [] });
    expect(sb.writable).toEqual(['/c', '/c/session-settings/x/subagent-live']);
    expect(sb.readonly).toContain('/r/bin');
    expect(sb.readonly).toContain('/c/session-settings/x');
  });
});

describe("the box's own Claude config dir", () => {
  it('fresh at every start, only the resumed transcript copied in; transcripts go back at the end, symlinks never', () => {
    const t = realpathSync(homeTemp('csd-'));
    const agentConfig = join(t, 'claude');
    const cwd = join(t, 'w');
    const resumed = transcriptFile(agentConfig, cwd, 'sess-1');
    mkdirSync(dirname(resumed), { recursive: true });
    writeFileSync(resumed, 'old\n');
    writeFileSync(join(agentConfig, '.credentials.json'), '{"secret":1}');
    writeFileSync(transcriptFile(agentConfig, cwd, 'other-2'), 'other\n');
    const open = () =>
      openScopedConfigDir({
        agentDir: t,
        agentConfigDir: agentConfig,
        sessionRef: 'shift/1',
        cwd,
        resumeSessionId: 'sess-1',
      });
    const dir = open();
    expect(dir).toBe(join(t, 'config', 'scoped', 'shift-1'));
    expect(readFileSync(transcriptFile(dir, cwd, 'sess-1'), 'utf8')).toBe('old\n');
    expect(existsSync(transcriptFile(dir, cwd, 'other-2'))).toBe(false);
    expect(existsSync(join(dir, '.credentials.json'))).toBe(false);
    // a leftover from an earlier start is gone
    writeFileSync(join(dir, 'leftover'), 'x');
    expect(existsSync(join(open(), 'leftover'))).toBe(false);
    // the session writes its transcript; a symlinked one is never followed back
    writeFileSync(transcriptFile(dir, cwd, 'sess-1'), 'old\nnew\n');
    symlinkSync(join(agentConfig, '.credentials.json'), transcriptFile(dir, cwd, 'evil-3'));
    closeScopedConfigDir(dir, agentConfig);
    expect(existsSync(dir)).toBe(false);
    expect(readFileSync(resumed, 'utf8')).toBe('old\nnew\n');
    expect(existsSync(transcriptFile(agentConfig, cwd, 'evil-3'))).toBe(false);
  });
});

async function world(
  o: { platform?: NodeJS.Platform; probeOk?: boolean; gateway?: boolean; seatbeltOk?: boolean } = {},
) {
  const t = realpathSync(homeTemp('csb-'));
  const bin = join(t, 'bin', 'claude');
  mkdirSync(join(t, 'bin'), { recursive: true });
  writeFileSync(
    bin,
    `#!${process.execPath}\nif (process.argv[2] === '--version') { console.log('2.1.400 (Claude Code)'); process.exit(0); }\nconsole.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'done', session_id: 's1', usage: { input_tokens: 1, output_tokens: 1 } }));\n`,
  );
  chmodSync(bin, 0o755);
  const cwd = join(t, 'data', 'worktrees', 'P4-98eeafb0', 'P4-3');
  mkdirSync(cwd, { recursive: true });
  writeFileSync(join(cwd, 'README.md'), 'r');
  // a real card worktree is a git repository: the write scope finds the existing files a glob such as `*.md` matches with
  // `git ls-files`, so without one README.md is not in the scope and a write to it fails in the box
  execFileSync('git', ['init', '-q', cwd], { stdio: 'ignore' });
  const paths = runnerPaths(join(t, 'data'));
  const sandbox = await ensureSandbox(paths, A, 'Bob');
  const keys = new RunnerKeys(join(paths.secrets, 'runner-key.pem'));
  const store = new ProviderStore({ file: join(paths.secrets, 'providers.json'), keys });
  if (o.gateway) {
    const fields = { baseUrl: 'http://127.0.0.1:11434', authToken: 'gw-local-token' };
    store.set({
      provider: 'gateway',
      keyId: keys.publicKey.keyId,
      ciphertext: await sealLarge(keys.publicKey.publicKey, JSON.stringify(fields)),
      models: ['qwen3-coder'],
    });
  }
  const launches: HarnessLaunch[] = [];
  const macLaunches: MacScopedLaunch[] = [];
  const adapter = new ClaudeCodeAdapter(
    ClaudeRuntimeConfigSchema.parse({ bin, sandbox: 'off', authMode: 'api_key', apiKey: 'sk-ant-own-key' }),
    paths,
    {
      platform: o.platform ?? 'linux',
      scopedBin: () => ({ path: bin, real: bin }),
      providers: store,
      scopedProbe: () =>
        o.probeOk === false ? { ok: false, reason: 'bwrap is missing' } : { ok: true, reason: '' },
      seatbeltProbe: () =>
        o.seatbeltOk
          ? { ok: true, reason: '' }
          : { ok: false, reason: 'sandbox-exec is missing (macOS only)' },
      macLaunch: async (l) => {
        macLaunches.push(l);
        const c = l.cmd(45678);
        return { command: c, proxy: { denied: () => [] } as never, cleanup: async () => {} };
      },
      launch: async (l) => {
        launches.push(l);
        return {
          command: { bin: l.cmd.bin, args: l.cmd.args, env: l.cmd.env },
          proxy: { denied: () => [] } as never,
          cleanup: async () => {},
        };
      },
    },
  );
  const start = async (roleKey: string, model = 'sonnet') => {
    process.env.AOM_CLAUDE_SMOKE = '1';
    try {
      const r = role(roleKey);
      const s = await adapter.start({
        shiftId: 'zz',
        prompt: 'go',
        instructionsMarkdown: '',
        cwd,
        sandbox,
        addDirs: [],
        env: {},
        maxShiftMinutes: 5,
        agent: {
          agentId: A,
          name: 'Bob',
          roleKey: r.key,
          seniority: 'senior',
          runtime: 'claude-code',
          model,
          skills: [],
          permissions: r.permissions,
          isDevops: false,
        },
      } as never);
      for await (const _ of s.events()) {
        // drain
      }
    } finally {
      delete process.env.AOM_CLAUDE_SMOKE;
    }
  };
  return { t, cwd, launches, macLaunches, start, adapter, sandbox };
}

describe('Claude Code: path-limited edit in the runner sandbox', () => {
  it('direct: an architect runs in the box with a write scope, no Claude credential inside, no own sandbox', async () => {
    const w = await world();
    await w.start('architect');
    const l = w.launches.at(-1) as HarnessLaunch;
    expect(l.sandbox.writeScope?.dirs).toContain(join(w.cwd, 'docs'));
    expect(existsSync(join(w.cwd, 'docs'))).toBe(true);
    expect(l.routes?.[0]?.prefix).toBe('/anthropic');
    expect(JSON.stringify(l.cmd.env)).not.toContain('sk-ant-own-key');
    // the agent's shared config dir is never bound into the box: a config dir of the box's own, gone after the session
    const agentConfig = w.sandbox.configDir;
    const scoped = l.sandbox.writable[0] as string;
    expect(scoped.startsWith(join(dirname(w.sandbox.home), 'config', 'scoped'))).toBe(true);
    expect(l.cmd.env.CLAUDE_CONFIG_DIR).toBe(scoped);
    for (const m of harnessMounts(l.sandbox))
      expect(m.dest === agentConfig || m.dest.startsWith(`${agentConfig}/`)).toBe(false);
    expect(existsSync(scoped)).toBe(false);
    if (realBwrap)
      expectScopedWrites(l.sandbox, { allowedFile: 'README.md', blockedFile: 'package.json', outside: w.t });
  });

  it('gateway with a local model: a writer runs in the box through the /gateway route', async () => {
    const w = await world({ gateway: true });
    await w.start('writer', 'gateway:qwen3-coder');
    const l = w.launches.at(-1) as HarnessLaunch;
    expect(l.sandbox.writeScope).toBeDefined();
    expect(l.routes?.[0]).toMatchObject({
      prefix: '/gateway',
      upstream: 'http://127.0.0.1:11434',
      allowPrivateUpstream: true,
    });
    expect(l.cmd.env.ANTHROPIC_BASE_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/gateway$/);
    expect(JSON.stringify(l.cmd.env)).not.toContain('gw-local-token');
    if (realBwrap)
      expectScopedWrites(l.sandbox, { allowedFile: 'README.md', blockedFile: 'package.json', outside: w.t });
  });

  it('fails closed: macOS or a failing sandbox probe refuses with the guarantee, nothing is launched', async () => {
    const mac = await world({ platform: 'darwin' });
    await expect(mac.start('architect')).rejects.toThrow(
      /runtime_role_refused: path-limited edit cannot be enforced on this workstation: .*macOS/,
    );
    expect(mac.launches).toEqual([]);
    const noBox = await world({ probeOk: false });
    await expect(noBox.start('writer')).rejects.toThrow(
      /path-limited edit cannot be enforced.*bwrap is missing/,
    );
    expect(noBox.launches).toEqual([]);
  });

  it('macOS with a working Seatbelt box: an architect and a gateway writer run in it, the env built on the bridge port', async () => {
    const w = await world({ platform: 'darwin', seatbeltOk: true });
    await w.start('architect');
    expect(w.launches).toEqual([]);
    const l = w.macLaunches.at(-1) as MacScopedLaunch;
    expect(l.sandbox.writeScope?.dirs).toContain(join(w.cwd, 'docs'));
    // the same mount plan as Linux, without the Linux-only folders
    expect(l.sandbox.dotnetShmDir).toBeUndefined();
    expect(l.routes?.[0]?.prefix).toBe('/anthropic');
    expect(l.hiddenFromShell).toBeUndefined();
    expect(l.unsetForShell).toBeUndefined();
    // the runner's data directory is hidden from reads (the plan re-opens its own folders)
    expect(l.hiddenReads[0]).toBe(join(w.t, 'data'));
    const env = l.cmd(45678).env;
    expect(env.ANTHROPIC_BASE_URL).toMatch(/^http:\/\/127\.0\.0\.1:45678\//);
    expect(JSON.stringify(env)).not.toContain('sk-ant-own-key');
    const gw = await world({ platform: 'darwin', seatbeltOk: true, gateway: true });
    await gw.start('writer', 'gateway:qwen3-coder');
    const g = gw.macLaunches.at(-1) as MacScopedLaunch;
    const genv = g.cmd(45679).env;
    expect(genv.ANTHROPIC_BASE_URL).toBe('http://127.0.0.1:45679/gateway');
    // the stand-in in the box is the bearer the route checks (one per session, the same for both port builds)
    expect(g.routes?.[0]?.bearer).toBe(genv.ANTHROPIC_AUTH_TOKEN);
    expect(g.cmd(1).env.ANTHROPIC_AUTH_TOKEN).toBe(genv.ANTHROPIC_AUTH_TOKEN);
    expect(JSON.stringify(genv)).not.toContain('gw-local-token');
  });

  it('macOS: the refusal names the Seatbelt cause; nothing is launched', async () => {
    const mac = await world({ platform: 'darwin', seatbeltOk: false });
    await expect(mac.start('writer')).rejects.toThrow(
      /runtime_role_refused: path-limited edit cannot be enforced on this workstation: the runner's macOS sandbox \(Seatbelt\) cannot start here \(sandbox-exec is missing/,
    );
    expect(mac.launches).toEqual([]);
    expect(mac.macLaunches).toEqual([]);
  });

  it('other roles are unchanged: a builder never goes through the path-limited box', async () => {
    const w = await world({ probeOk: false });
    await w.start('builder');
    expect(w.launches).toEqual([]);
  });

  it('a business role (edit, no write path) starts unchanged on macOS and with a failing probe', async () => {
    const key = BUSINESS_ROLES[0]?.key as string;
    expect(role(key).permissions.writableGlobs).toEqual([]);
    for (const w of [await world({ platform: 'darwin' }), await world({ probeOk: false })]) {
      expect(
        w.adapter.pathLimitedScope({
          agent: { ...role(key), roleKey: key, isDevops: false } as never,
          cwd: w.cwd,
          kind: 'card' as never,
        }),
      ).toBeNull();
    }
    const linux = await world({ probeOk: false });
    await linux.start(key);
    expect(linux.launches).toEqual([]);
  });
});
