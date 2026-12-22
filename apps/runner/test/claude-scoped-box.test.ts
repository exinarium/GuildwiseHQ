import { chmodSync, existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BUILTIN_ROLES, sealLarge } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { ClaudeCodeAdapter } from '../src/adapters/claude-code.ts';
import {
  BACKEND_SECRET_VARS,
  backendModelAccess,
  directModelAccess,
  GATEWAY_ROUTE,
  scopedClaudeEnv,
  scopedClaudeSandbox,
} from '../src/adapters/claude-scoped-box.ts';
import type { HarnessLaunch } from '../src/adapters/harness-session.ts';
import { modelProxyPlan } from '../src/box/launch.ts';
import { ClaudeRuntimeConfigSchema } from '../src/config.ts';
import { ProviderStore } from '../src/direct/store.ts';
import { runnerPaths } from '../src/paths.ts';
import { ensureSandbox } from '../src/sandbox/sandbox.ts';
import { RunnerKeys } from '../src/secrets/keys.ts';
import { homeTemp } from './bin-home.ts';
import { expectScopedWrites, realBwrap } from './scoped-box-check.ts';

const role = (key: string) => BUILTIN_ROLES.find((r) => r.key === key) as (typeof BUILTIN_ROLES)[number];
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

  it('the mount plan: the scope, the config dir writable, the claude install read-only', () => {
    const sb = scopedClaudeSandbox({
      cwd: '/w',
      writeScope: { dirs: ['/w/docs'], files: [] },
      sandbox: { home: '/h', scratch: '/s', tmp: '/t', configDir: '/c' },
      claudeBin: process.execPath,
      aomReadPaths: ['/r/bin'],
      toolchainReadDirs: [],
      readDirs: [],
      gitDirs: [],
      mayCommit: true,
    });
    expect(sb.writeScope).toEqual({ dirs: ['/w/docs'], files: [] });
    expect(sb.writable).toEqual(['/c']);
    expect(sb.readonly).toContain('/r/bin');
  });
});

async function world(o: { platform?: NodeJS.Platform; probeOk?: boolean; gateway?: boolean } = {}) {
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
  const adapter = new ClaudeCodeAdapter(
    ClaudeRuntimeConfigSchema.parse({ bin, sandbox: 'off', authMode: 'api_key', apiKey: 'sk-ant-own-key' }),
    paths,
    {
      platform: o.platform ?? 'linux',
      scopedBin: () => ({ path: bin, real: bin }),
      providers: store,
      scopedProbe: () =>
        o.probeOk === false ? { ok: false, reason: 'bwrap is missing' } : { ok: true, reason: '' },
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
  return { t, cwd, launches, start, adapter };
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

  it('other roles are unchanged: a builder never goes through the path-limited box', async () => {
    const w = await world({ probeOk: false });
    await w.start('builder');
    expect(w.launches).toEqual([]);
  });
});
