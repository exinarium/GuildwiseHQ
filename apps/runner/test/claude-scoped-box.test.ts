import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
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
import { type HarnessLaunch, harnessCliEnv } from '../src/adapters/harness-session.ts';
import { modelProxyPlan, vertexUpstream } from '../src/box/launch.ts';
import type { MacScopedLaunch } from '../src/box/macos-launch.ts';
import { ClaudeRuntimeConfigSchema } from '../src/config.ts';
import { ProviderStore } from '../src/direct/store.ts';
import { runnerPaths } from '../src/paths.ts';
import { hostAllowed } from '../src/sandbox/egress-proxy.ts';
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

  it.each([
    ['us', 'aiplatform.us.rep.googleapis.com'],
    ['eu', 'aiplatform.eu.rep.googleapis.com'],
    ['europe-west1', 'europe-west1-aiplatform.googleapis.com'],
    ['global', 'aiplatform.googleapis.com'],
  ])('Vertex %s: the box may reach %s, the host Claude Code calls for that region', (region, host) => {
    const v = backendModelAccess({
      backend: 'vertex',
      source: 'workstation',
      env: { CLOUD_ML_REGION: region, GOOGLE_APPLICATION_CREDENTIALS: '/s/k.json' },
      bridgePort: 1,
    });
    expect(v.cliHosts).toEqual([host, 'oauth2.googleapis.com']);
    // the same mapping as the DevOps box's Vertex route
    expect(new URL(vertexUpstream(region)).hostname).toBe(host);
    // what the egress proxy checks
    expect(hostAllowed(host, v.cliHosts)).toBe(true);
    // the hosts a multi-region was wrongly given before
    expect(v.cliHosts.filter((h) => /^(us|eu)-aiplatform\.googleapis\.com$/.test(h))).toEqual([]);
    expect(v.hiddenFiles).toEqual(['/s/k.json']);
    expect(v.routes).toEqual([]);
    expect(v.unsetForShell).toEqual([...BACKEND_SECRET_VARS]);
  });

  it('Vertex: an own endpoint keeps the region host; no region means global; a malformed region gets no model host', () => {
    const own = backendModelAccess({
      backend: 'vertex',
      source: 'workstation',
      env: { CLOUD_ML_REGION: 'us', ANTHROPIC_VERTEX_BASE_URL: 'https://vx.example.com/v1' },
      bridgePort: 1,
    });
    expect(own.cliHosts).toEqual([
      'aiplatform.us.rep.googleapis.com',
      'oauth2.googleapis.com',
      'vx.example.com',
    ]);
    const none = backendModelAccess({ backend: 'vertex', source: 'workstation', env: {}, bridgePort: 1 });
    expect(none.cliHosts).toEqual(['aiplatform.googleapis.com', 'oauth2.googleapis.com']);
    const empty = backendModelAccess({
      backend: 'vertex',
      source: 'workstation',
      env: { CLOUD_ML_REGION: '' },
      bridgePort: 1,
    });
    expect(empty.cliHosts).toEqual(['aiplatform.googleapis.com', 'oauth2.googleapis.com']);
    const bad = backendModelAccess({
      backend: 'vertex',
      source: 'workstation',
      env: { CLOUD_ML_REGION: 'us/x' },
      bridgePort: 1,
    });
    expect(bad.cliHosts).toEqual(['oauth2.googleapis.com']);
  });

  it("the mount plan: the scope, the box's config dir writable, its session settings read-only, the claude install read-only", () => {
    const sb = scopedClaudeSandbox({
      cwd: '/w',
      cwdMode: { kind: 'scope', scope: { dirs: ['/w/docs'], files: [] } },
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
    expect(sb.readOnlyCwd).toBe(false);
    expect(sb.fenceHead).toBe(true);
  });

  it('the working folder mode: the whole folder writable or read-only, no write scope; a builder keeps its HEAD', () => {
    const base = {
      cwd: '/w',
      sandbox: { home: '/h', scratch: '/s', tmp: '/t', configDir: '/c' },
      claudeBin: process.execPath,
      aomReadPaths: ['/r/bin'],
      toolchainReadDirs: [],
      readDirs: [],
      gitDirs: [],
      mayCommit: true,
    };
    const builder = scopedClaudeSandbox({ ...base, cwdMode: { kind: 'writable' }, movesBranch: true });
    expect(builder.readOnlyCwd).toBe(false);
    expect(builder.writeScope).toBeUndefined();
    expect(builder.fenceHead).toBeUndefined();
    const tester = scopedClaudeSandbox({ ...base, cwdMode: { kind: 'writable' } });
    expect(tester.fenceHead).toBe(true);
    const reviewer = scopedClaudeSandbox({ ...base, cwdMode: { kind: 'readOnly' }, mayCommit: false });
    expect(reviewer.readOnlyCwd).toBe(true);
    expect(reviewer.writeScope).toBeUndefined();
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
    closeScopedConfigDir(dir, agentConfig, { cwd, sessionId: 'sess-1' });
    expect(existsSync(dir)).toBe(false);
    expect(readFileSync(resumed, 'utf8')).toBe('old\nnew\n');
    expect(existsSync(transcriptFile(agentConfig, cwd, 'evil-3'))).toBe(false);
  });

  it("two sessions of one agent: closing one copies back only its own transcript, never another's or other files", () => {
    const t = realpathSync(homeTemp('csd2-'));
    const agentConfig = join(t, 'claude');
    const cwd = join(t, 'w');
    const otherCwd = join(t, 'other');
    mkdirSync(dirname(transcriptFile(agentConfig, cwd, 'sess-b')), { recursive: true });
    writeFileSync(transcriptFile(agentConfig, cwd, 'sess-b'), 'b-original\n');
    writeFileSync(join(agentConfig, 'settings.json'), 'real');
    const a = openScopedConfigDir({ agentDir: t, agentConfigDir: agentConfig, sessionRef: 'shift-a', cwd });
    const b = openScopedConfigDir({
      agentDir: t,
      agentConfigDir: agentConfig,
      sessionRef: 'chat-b',
      cwd,
      resumeSessionId: 'sess-b',
    });
    // session A writes its own transcript, forges B's (also under another project key) and a settings file
    mkdirSync(dirname(transcriptFile(a, cwd, 'sess-a')), { recursive: true });
    writeFileSync(transcriptFile(a, cwd, 'sess-a'), 'a\n');
    writeFileSync(transcriptFile(a, cwd, 'sess-b'), 'forged\n');
    mkdirSync(dirname(transcriptFile(a, otherCwd, 'sess-b')), { recursive: true });
    writeFileSync(transcriptFile(a, otherCwd, 'sess-b'), 'forged\n');
    writeFileSync(join(a, 'settings.json'), 'forged');
    writeFileSync(transcriptFile(b, cwd, 'sess-b'), 'b-original\nb-new\n');

    closeScopedConfigDir(a, agentConfig, { cwd, sessionId: 'sess-a' });
    expect(existsSync(a)).toBe(false);
    expect(readFileSync(transcriptFile(agentConfig, cwd, 'sess-a'), 'utf8')).toBe('a\n');
    expect(readFileSync(transcriptFile(agentConfig, cwd, 'sess-b'), 'utf8')).toBe('b-original\n');
    expect(existsSync(transcriptFile(agentConfig, otherCwd, 'sess-b'))).toBe(false);
    expect(readFileSync(join(agentConfig, 'settings.json'), 'utf8')).toBe('real');

    // B, still running, closes later: its own transcript comes back (resume keeps working)
    closeScopedConfigDir(b, agentConfig, { cwd, sessionId: 'sess-b' });
    expect(readFileSync(transcriptFile(agentConfig, cwd, 'sess-b'), 'utf8')).toBe('b-original\nb-new\n');
    expect(readFileSync(transcriptFile(agentConfig, cwd, 'sess-a'), 'utf8')).toBe('a\n');
  });

  it('the own transcript under another project key comes back under that key; without a session id nothing does', () => {
    const t = realpathSync(homeTemp('csd3-'));
    const agentConfig = join(t, 'claude');
    const cwd = join(t, 'w');
    const elsewhere = join(t, 'elsewhere');
    const dir = openScopedConfigDir({ agentDir: t, agentConfigDir: agentConfig, sessionRef: 's', cwd });
    mkdirSync(dirname(transcriptFile(dir, elsewhere, 'sess-x')), { recursive: true });
    writeFileSync(transcriptFile(dir, elsewhere, 'sess-x'), 'x\n');
    closeScopedConfigDir(dir, agentConfig, { cwd, sessionId: 'sess-x' });
    expect(readFileSync(transcriptFile(agentConfig, elsewhere, 'sess-x'), 'utf8')).toBe('x\n');

    const none = openScopedConfigDir({ agentDir: t, agentConfigDir: agentConfig, sessionRef: 'n', cwd });
    mkdirSync(dirname(transcriptFile(none, cwd, 'sess-y')), { recursive: true });
    writeFileSync(transcriptFile(none, cwd, 'sess-y'), 'y\n');
    closeScopedConfigDir(none, agentConfig, { cwd });
    closeScopedConfigDir(none, agentConfig, { cwd, sessionId: '../evil' });
    expect(existsSync(none)).toBe(false);
    expect(existsSync(transcriptFile(agentConfig, cwd, 'sess-y'))).toBe(false);
  });
});

async function world(
  o: {
    platform?: NodeJS.Platform;
    probeOk?: boolean;
    gateway?: boolean;
    seatbeltOk?: boolean;
    /** Seal a Vertex credential in this region. */
    vertexRegion?: string;
  } = {},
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
  if (o.vertexRegion) {
    const serviceAccountJson = JSON.stringify({
      type: 'service_account',
      project_id: 'my-proj-1',
      private_key: '-----BEGIN PRIVATE KEY-----\nMIIEvQexample\n-----END PRIVATE KEY-----\n',
      client_email: 'sa@my-proj-1.iam.gserviceaccount.com',
    });
    store.set({
      provider: 'vertex',
      keyId: keys.publicKey.keyId,
      ciphertext: await sealLarge(
        keys.publicKey.publicKey,
        JSON.stringify({ projectId: 'my-proj-1', region: o.vertexRegion, serviceAccountJson }),
      ),
      models: [],
    });
  }
  const launches: HarnessLaunch[] = [];
  const macLaunches: MacScopedLaunch[] = [];
  let cleanups = 0;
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
          cleanup: async () => {
            cleanups++;
          },
        };
      },
    },
  );
  const agentOf = (roleKey: string, model = 'sonnet') => {
    const r = role(roleKey);
    return {
      agentId: A,
      name: 'Bob',
      roleKey: r.key,
      seniority: 'senior',
      runtime: 'claude-code',
      model,
      skills: [],
      permissions: r.permissions,
      isDevops: false,
    };
  };
  const startChat = async (
    roleKey: string,
    o: { work?: boolean; readOnly?: boolean; cwd?: string; logFile?: string } = {},
  ) => {
    process.env.AOM_CLAUDE_SMOKE = '1';
    try {
      const s = await adapter.startChat({
        chatId: 'c1',
        message: 'hi',
        cwd: o.cwd ?? cwd,
        sandbox,
        env: {},
        readOnly: o.readOnly ?? !o.work,
        ...(o.work ? { work: true } : {}),
        ...(o.logFile ? { logFile: o.logFile } : {}),
        agent: agentOf(roleKey),
      } as never);
      for await (const _ of s.events()) {
        // drain
      }
      return s;
    } finally {
      delete process.env.AOM_CLAUDE_SMOKE;
    }
  };
  const start = async (
    roleKey: string,
    model = 'sonnet',
    o: { logFile?: string; readDirs?: string[]; scopedVaults?: Array<{ dir: string; keep: string }> } = {},
  ) => {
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
        ...(o.logFile ? { logFile: o.logFile } : {}),
        ...(o.readDirs ? { readDirs: o.readDirs } : {}),
        ...(o.scopedVaults ? { scopedVaults: o.scopedVaults } : {}),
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
      return s;
    } finally {
      delete process.env.AOM_CLAUDE_SMOKE;
    }
  };
  return { t, cwd, launches, macLaunches, start, startChat, adapter, sandbox, cleanups: () => cleanups };
}

describe('Claude Code: path-limited edit in the runner sandbox', () => {
  it("GWP-658: a card shift's box masks the other vault projects and the vault's .git; without scopedVaults nothing", async () => {
    const w = await world();
    const vault = join(w.t, 'org-vault');
    for (const d of ['projects/a', 'projects/b', '.git']) mkdirSync(join(vault, d), { recursive: true });
    const scopedVaults = [{ dir: vault, keep: join(vault, 'projects', 'a') }];
    await w.start('architect', 'sonnet', { readDirs: [vault], scopedVaults });
    const l = w.launches.at(-1) as HarnessLaunch;
    expect(l.sandbox.scopedVaults).toEqual(scopedVaults);
    const mounts = harnessMounts(l.sandbox);
    expect(mounts).toContainEqual({ kind: 'tmpfs', dest: join(vault, 'projects', 'b') });
    expect(mounts).toContainEqual({ kind: 'tmpfs', dest: join(vault, '.git') });
    expect(mounts.some((m) => m.dest === join(vault, 'projects', 'a'))).toBe(false);
    await w.start('architect', 'sonnet', { readDirs: [vault] });
    expect('scopedVaults' in (w.launches.at(-1) as HarnessLaunch).sandbox).toBe(false);
  });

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

  it.each([
    ['eu', 'aiplatform.eu.rep.googleapis.com', 'eu-aiplatform.googleapis.com'],
    ['us', 'aiplatform.us.rep.googleapis.com', 'us-aiplatform.googleapis.com'],
  ])(
    'Vertex in %s: an architect box may reach %s, the key file hidden from its commands',
    async (region, host, old) => {
      const w = await world({ vertexRegion: region });
      await w.start('architect', 'vertex:claude-sonnet-4-6');
      const l = w.launches.at(-1) as HarnessLaunch;
      expect(l.sandbox.writeScope).toBeDefined();
      expect(l.cliHosts).toContain(host);
      expect(l.cliHosts).not.toContain(old);
      expect(l.routes).toEqual([]);
      expect(l.cmd.env.CLOUD_ML_REGION).toBe(region);
      const keyFile = l.cmd.env.GOOGLE_APPLICATION_CREDENTIALS as string;
      expect(keyFile).toBeTruthy();
      expect(l.hiddenFromShell).toEqual([keyFile]);
      expect(l.unsetForShell).toContain('GOOGLE_APPLICATION_CREDENTIALS');
      expect(JSON.stringify(l.cmd.env)).not.toContain('PRIVATE KEY');
    },
  );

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
      /runtime_role_refused: path-limited edit cannot be enforced on this computer: .*macOS/,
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
      /runtime_role_refused: path-limited edit cannot be enforced on this computer: the Guildwise app's private space on macOS \(Seatbelt\) cannot start here \(sandbox-exec is missing/,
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

describe('Claude Code: the session carries its write scope', () => {
  it("a path-limited shift's session names the scope its box started with; a builder's has none", async () => {
    const w = await world();
    const s = await w.start('architect');
    expect(s.writeScope?.dirs).toContain(join(w.cwd, 'docs'));
    const b = await (await world({ probeOk: false })).start('builder');
    expect(b.writeScope).toBeUndefined();
  });
});

describe('Claude Code: chats of a path-limited agent run in the runner box', () => {
  const scopedOf = (w: Awaited<ReturnType<typeof world>>) =>
    join(dirname(w.sandbox.home), 'config', 'scoped');

  for (const roleKey of ['architect', 'writer'])
    for (const kind of ['work', 'mention'] as const)
      it(`${roleKey}: a ${kind === 'work' ? 'work chat' : 'read-only mention'} in the card worktree starts in the box`, async () => {
        const w = await world();
        const s = await w.startChat(roleKey, kind === 'work' ? { work: true } : { readOnly: true });
        expect(w.launches).toHaveLength(1);
        const l = w.launches[0] as HarnessLaunch;
        const configDir = l.cmd.env.CLAUDE_CONFIG_DIR as string;
        expect(configDir.startsWith(join(scopedOf(w), 'chat-c1-'))).toBe(true);
        // the box's config dir is gone after the turn; the agent's own config dir is never bound
        expect(existsSync(configDir)).toBe(false);
        for (const m of harnessMounts(l.sandbox))
          expect(m.dest === w.sandbox.configDir || m.dest.startsWith(`${w.sandbox.configDir}/`)).toBe(false);
        // the worktree itself is read-only; only the scope is writable
        expect(harnessMounts(l.sandbox).find((m) => m.dest === w.cwd)?.kind).toBe('ro-bind');
        expect(JSON.stringify(l.cmd.env)).not.toContain('sk-ant-own-key');
        expect(l.testServices).toBeUndefined();
        if (kind === 'work') {
          expect(l.sandbox.writeScope?.dirs).toContain(join(w.cwd, 'docs'));
          expect(s.writeScope?.dirs).toContain(join(w.cwd, 'docs'));
          expect(l.aomOnlyShell).toBeUndefined();
          if (realBwrap)
            expectScopedWrites(l.sandbox, {
              allowedFile: 'README.md',
              blockedFile: 'package.json',
              outside: w.t,
            });
        } else {
          expect(l.sandbox.writeScope).toEqual({ dirs: [], files: [] });
          expect(l.sandbox.mayCommit).toBe(false);
          expect(l.aomOnlyShell).toBe(true);
          // GWP-638: the CLI of the chat gets no variable that makes bash run a startup file or an imported function
          const env = harnessCliEnv({
            ...l,
            cmd: {
              ...l.cmd,
              env: { ...l.cmd.env, BASH_ENV: '/h/x', ENV: '/h/y', 'BASH_FUNC_aom%%': '() { :; }' },
            },
          });
          for (const k of ['BASH_ENV', 'ENV', 'BASH_FUNC_aom%%']) expect(env[k], k).toBeUndefined();
        }
      });

  it('two turns of the same chat get config dirs of their own', async () => {
    const w = await world();
    await w.startChat('architect', { work: true });
    await w.startChat('architect', { work: true });
    const [a, b] = w.launches.map((l) => l.cmd.env.CLAUDE_CONFIG_DIR);
    expect(a).not.toBe(b);
  });

  it('where the box cannot be enforced: a work chat is refused as a shift is, a read-only mention keeps its path', async () => {
    for (const w of [await world({ platform: 'darwin' }), await world({ probeOk: false })]) {
      await expect(w.startChat('architect', { work: true })).rejects.toThrow(
        /runtime_role_refused: path-limited edit cannot be enforced on this computer/,
      );
      await w.startChat('writer', { readOnly: true });
      expect(w.launches).toEqual([]);
    }
  });

  it('macOS with a working Seatbelt box: a work chat runs in it with its scope, a read-only mention keeps its path', async () => {
    const w = await world({ platform: 'darwin', seatbeltOk: true });
    await w.startChat('architect', { work: true });
    expect(w.launches).toEqual([]);
    expect(w.macLaunches).toHaveLength(1);
    const l = w.macLaunches[0] as MacScopedLaunch;
    expect(l.sandbox.writeScope?.dirs).toContain(join(w.cwd, 'docs'));
    expect(l.aomOnlyShell).toBeUndefined();
    expect(l.testServices).toBeUndefined();
    await w.startChat('writer', { readOnly: true });
    expect(w.macLaunches).toHaveLength(1);
    expect(w.launches).toEqual([]);
  });

  it('other chats are unchanged: a builder, a chat in the scratch folder, a business role', async () => {
    const w = await world();
    await w.startChat('builder', { work: true });
    await w.startChat('architect', { readOnly: true, cwd: w.sandbox.scratch });
    await w.startChat(BUSINESS_ROLES[0]?.key as string, { readOnly: true });
    expect(w.launches).toEqual([]);
  });
});

describe('Claude Code: a scoped start that fails releases what it created', () => {
  it('spawn throws after the launch: the proxy, the scoped config dir and the own settings go; the error reaches the caller', async () => {
    const w = await world();
    const blocker = join(w.t, 'not-a-dir');
    writeFileSync(blocker, 'x');
    const registry = join(dirname(w.sandbox.home), 'config');
    await expect(
      w.start('architect', 'sonnet', { logFile: join(blocker, 'log', 'shift.log') }),
    ).rejects.toThrow(/ENOTDIR|EEXIST/);
    expect(w.launches).toHaveLength(1);
    expect(w.cleanups()).toBe(1);
    expect(existsSync(join(registry, 'scoped', 'zz'))).toBe(false);
    // the session's own settings folder (the `--settings` file the launch named) is gone too
    const own = ownSettingsOf(w.launches[0] as HarnessLaunch);
    expect(own).toContain(join('scoped', 'zz'));
    expect(existsSync(own)).toBe(false);
    expect(existsSync(dirname(own))).toBe(false);
    // the start after it works as usual (nothing left behind blocks it)
    await w.start('architect');
    expect(w.cleanups()).toBe(2);
  });

  it('the same for a chat in the box', async () => {
    const w = await world();
    const blocker = join(w.t, 'not-a-dir');
    writeFileSync(blocker, 'x');
    await expect(w.startChat('writer', { work: true, logFile: join(blocker, 'chat.log') })).rejects.toThrow(
      /ENOTDIR|EEXIST/,
    );
    expect(w.cleanups()).toBe(1);
    const scoped = join(dirname(w.sandbox.home), 'config', 'scoped');
    expect(existsSync(scoped) ? readdirSync(scoped) : []).toEqual([]);
    const own = ownSettingsOf(w.launches[0] as HarnessLaunch);
    expect(existsSync(dirname(own))).toBe(false);
  });
});

/** The session's own settings file a launch hands to claude (`--settings <file>`). */
function ownSettingsOf(l: HarnessLaunch): string {
  const i = l.cmd.args.indexOf('--settings');
  expect(i).toBeGreaterThanOrEqual(0);
  return l.cmd.args[i + 1] as string;
}
