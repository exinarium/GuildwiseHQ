import { generateKeyPairSync } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { BUILTIN_ROLES } from '@aom/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ClaudeCodeAdapter } from '../src/adapters/claude-code.ts';
import type { LaunchedHarness } from '../src/adapters/harness-session.ts';
import type { ProcessSpec } from '../src/adapters/process-session.ts';
import { ClaudeRuntimeConfigSchema } from '../src/config.ts';
import type { FetchFn } from '../src/direct/google-sa.ts';
import type { BackendConfig } from '../src/direct/store.ts';
import { runnerPaths } from '../src/paths.ts';
import { ensureSandbox } from '../src/sandbox/sandbox.ts';
import { cleanupTmp, tmp } from './helpers.ts';

/**
 * GWP-522, the guard (AC 2): a DevOps box on Vertex AI, started through the adapter as a request shift is (inner and outer
 * level), holds no Google credential (service account key, access token, key file path) in its environment, its launch
 * arguments or any file the runner wrote for it, and no key file is written for it. The runner's values are sentinels, also
 * put into the runner's own environment and the shift's, to show nothing is inherited. Only the machine probes, the proxy's
 * socket, the token endpoint and the spawn are stubbed: the box plan, settings, launch file, guard and the bubblewrap command
 * are the adapter's own.
 */

const launched: LaunchedHarness[] = [];
const spawned: ProcessSpec[] = [];

vi.mock('../src/box/bwrap.ts', async (orig) => ({
  ...(await orig<typeof import('../src/box/bwrap.ts')>()),
  probeBwrap: () => ({ ok: true, reason: '' }),
}));
vi.mock('../src/adapters/bin-lookup.ts', async (orig) => ({
  ...(await orig<typeof import('../src/adapters/bin-lookup.ts')>()),
  lookupBin: (name: string) => ({ ok: true, path: name, real: name }),
}));
vi.mock('../src/sandbox/egress-proxy.ts', async (orig) => ({
  ...(await orig<typeof import('../src/sandbox/egress-proxy.ts')>()),
  // the socket is never listened on here: the command and the files are what this test reads
  startEgressProxy: async () => ({ close: async () => {}, denied: () => [] }),
}));
vi.mock('../src/adapters/harness-session.ts', async (orig) => {
  const real = await orig<typeof import('../src/adapters/harness-session.ts')>();
  return {
    ...real,
    probeHarnessSandbox: () => ({ ok: true, reason: '' }),
    probeDevopsBox: () => ({ ok: true, reason: '' }),
    launchInHarnessSandbox: async (l: Parameters<typeof real.launchInHarnessSandbox>[0]) => {
      const h = await real.launchInHarnessSandbox(l);
      launched.push(h);
      return h;
    },
  };
});
vi.mock('../src/adapters/process-session.ts', async (orig) => ({
  ...(await orig<typeof import('../src/adapters/process-session.ts')>()),
  spawnSession: (spec: ProcessSpec) => {
    spawned.push(spec);
    return {
      // biome-ignore lint/correctness/useYield: the stub session ends at once
      events: async function* () {},
      send: () => {},
      stop: async () => {},
    };
  },
}));

const MODEL = 'claude-sonnet-4-6';
const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PEM = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const SENTINEL = {
  keyId: 'SENTINEL-KEY-ID-71c3',
  email: 'sentinel-sa@my-proj-1.iam.gserviceaccount.com',
  token: 'SENTINEL-ACCESS-TOKEN-0b9d',
};
const SA_JSON = JSON.stringify({
  type: 'service_account',
  project_id: 'my-proj-1',
  private_key_id: SENTINEL.keyId,
  private_key: PEM,
  client_email: SENTINEL.email,
});
const PEM_LINE = PEM.split('\n')[1] as string;
const VALUES = [...Object.values(SENTINEL), PEM_LINE, 'PRIVATE KEY'];
const CRED_KEY = /^(GOOGLE_APPLICATION_CREDENTIALS|GOOGLE_OAUTH|CLOUDSDK_AUTH)/;
const INHERITED = {
  GOOGLE_APPLICATION_CREDENTIALS: '/sentinel/vertex-key.json',
  GOOGLE_OAUTH_ACCESS_TOKEN: SENTINEL.token,
  CLOUDSDK_AUTH_ACCESS_TOKEN: SENTINEL.token,
};

const saved: Record<string, string | undefined> = {};
beforeEach(() => {
  launched.length = 0;
  spawned.length = 0;
  for (const [k, v] of Object.entries(INHERITED)) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  cleanupTmp();
});

/** Every regular file under `dir` (links are not followed), with its text. */
function files(dir: string): Array<{ path: string; text: string }> {
  const out: Array<{ path: string; text: string }> = [];
  const walk = (d: string) => {
    let names: string[];
    try {
      names = readdirSync(d);
    } catch {
      return;
    }
    for (const n of names) {
      const p = join(d, n);
      const st = lstatSync(p);
      if (st.isDirectory()) walk(p);
      else if (st.isFile()) out.push({ path: p, text: readFileSync(p, 'latin1') });
    }
  };
  walk(dir);
  return out;
}

async function startVertexBox(level: 'inner' | 'outer', o: { tokenStatus?: number } = {}) {
  const home = realpathSync(tmp('aom-vbg-home-'));
  const policy = join(home, '.config', 'aom-runner');
  mkdirSync(policy, { recursive: true });
  const root = join(home, '.aom-runner');
  const paths = runnerPaths(root);
  const sb = await ensureSandbox(paths, '019e3f6a-7b1c-7a2d-8c3e-0123456789a1', 'Forge');
  const requestId = '019e3f6a-7b1c-7a2d-8c3e-0123456789b2';
  const cwd = join(sb.root, 'devops', requestId);
  mkdirSync(cwd, { recursive: true });
  const bin = realpathSync('/bin/true');
  const config = {
    id: 'vertex',
    source: 'workstation',
    fields: { projectId: 'my-proj-1', region: 'us-east5', serviceAccountJson: SA_JSON },
    models: [],
  } as unknown as BackendConfig;
  let mints = 0;
  const fetch: FetchFn = async () => {
    mints++;
    if (o.tokenStatus) return new Response('{}', { status: o.tokenStatus });
    return Response.json({ access_token: SENTINEL.token, expires_in: 3600 });
  };
  const adapter = new ClaudeCodeAdapter(
    ClaudeRuntimeConfigSchema.parse({ bin, sandbox: 'required', authMode: 'default' }),
    paths,
    {
      home,
      providers: { getBackend: (id: string) => (id === 'vertex' ? config : undefined) },
      googleToken: { fetch },
    } as never,
  );
  const savedPolicy = process.env.AOM_RUNNER_POLICY_DIR;
  process.env.AOM_RUNNER_POLICY_DIR = policy;
  process.env.AOM_CLAUDE_SMOKE = '1';
  try {
    const s = await adapter.start({
      shiftId: '019e3f6a-7b1c-7a2d-8c3e-0123456789c3',
      prompt: 'go',
      instructionsMarkdown: 'BASE',
      kind: 'devops',
      cwd,
      sandbox: sb,
      agent: {
        agentId: 'a',
        name: 'Forge',
        roleKey: 'devops',
        seniority: 'senior',
        runtime: 'claude-code',
        model: `vertex:${MODEL}`,
        skills: [],
        permissions: BUILTIN_ROLES.find((r) => r.key === 'devops')?.permissions,
        isDevops: true,
      },
      env: { PATH: '/usr/bin:/bin', ...INHERITED },
      addDirs: [],
      readDirs: [],
      maxShiftMinutes: 5,
      boxRequestId: requestId,
      ceilingRoots: [],
      ...(level === 'inner'
        ? { devopsBox: true }
        : {
            devopsGuard: {
              sessionRef: 's',
              shiftKind: 'devops',
              protectedBranches: [],
              approvedCommands: [],
              access: { allowInstall: false, allowDocker: false, allowedPaths: [] },
            },
          }),
    } as never);
    return { s, home, paths, mints: () => mints };
  } finally {
    delete process.env.AOM_CLAUDE_SMOKE;
    if (savedPolicy === undefined) delete process.env.AOM_RUNNER_POLICY_DIR;
    else process.env.AOM_RUNNER_POLICY_DIR = savedPolicy;
  }
}

describe('the guard: a DevOps box on Vertex AI holds no Google credential (AC 2)', () => {
  for (const level of ['inner', 'outer'] as const)
    it(`${level} box: none in the environment, the launch arguments or the files written for it; no key file`, async () => {
      const r = await startVertexBox(level);
      // the token was minted once, outside the box, before the launch
      expect(r.mints()).toBe(1);
      expect(launched).toHaveLength(1);
      expect(spawned).toHaveLength(1);
      const cmd = launched[0]?.command;
      const spec = spawned[0];
      if (!cmd || !spec) throw new Error('no box launched');
      expect(spec.inheritEnv).toBe(false);
      expect(spec.args).toEqual(cmd.args);
      for (const env of [cmd.env, spec.env]) {
        expect(Object.keys(env).filter((k) => CRED_KEY.test(k))).toEqual([]);
        expect(env.CLAUDE_CODE_USE_VERTEX).toBe('1');
        expect(env.CLAUDE_CODE_SKIP_VERTEX_AUTH).toBe('1');
        expect(env.ANTHROPIC_VERTEX_PROJECT_ID).toBe('my-proj-1');
        expect(env.CLOUD_ML_REGION).toBe('us-east5');
        expect(env.ANTHROPIC_VERTEX_BASE_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/vertex$/);
        expect(env.ANTHROPIC_AUTH_TOKEN).toMatch(/^sk-ant-vx-box-/);
        expect(env.ANTHROPIC_API_KEY).toBeUndefined();
      }
      const argv = JSON.stringify([cmd.bin, ...cmd.args]);
      const env = JSON.stringify([cmd.env, spec.env]);
      for (const v of [...VALUES, '/sentinel/']) {
        expect(argv, `argv holds ${v}`).not.toContain(v);
        expect(env, `env holds ${v}`).not.toContain(v);
      }
      expect(cmd.args.filter((a) => CRED_KEY.test(a))).toEqual([]);
      // no key file in the secrets folder, and no file the runner wrote holds a credential value
      expect(files(r.paths.secrets).filter((f) => /vertex-/.test(f.path))).toEqual([]);
      const written = files(r.home);
      expect(written.some((f) => f.path.endsWith('settings.json'))).toBe(true);
      if (level === 'outer') expect(written.some((f) => /\.guard\//.test(f.path))).toBe(true);
      for (const f of written)
        for (const v of VALUES) expect(f.text.includes(v), `${f.path} holds ${v}`).toBe(false);
    });

  for (const level of ['inner', 'outer'] as const)
    it(`${level} box: claude gets the Vertex AI model id as --model, never the runner's vertex: name (GWP-560)`, async () => {
      await startVertexBox(level);
      const args = launched[0]?.command.args ?? [];
      const at = args.indexOf('--model');
      expect(at).toBeGreaterThan(-1);
      expect(args[at + 1]).toBe(MODEL);
      expect(args.filter((a) => a.includes('vertex:'))).toEqual([]);
    });

  it('a key Google refuses stops the start before anything is launched, with a clear reason and no credential', async () => {
    const err = (await startVertexBox('inner', { tokenStatus: 403 }).catch((e: unknown) => e)) as Error;
    expect(err.message).toContain(
      'could not start the DevOps box on Vertex AI: Google refused the service account (403)',
    );
    for (const v of VALUES) expect(err.message).not.toContain(v);
    expect(launched).toHaveLength(0);
  });
});
