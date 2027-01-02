import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { BUILTIN_ROLES } from '@aom/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ClaudeCodeAdapter } from '../src/adapters/claude-code.ts';
import type { LaunchedHarness } from '../src/adapters/harness-session.ts';
import type { ProcessSpec } from '../src/adapters/process-session.ts';
import { ClaudeRuntimeConfigSchema } from '../src/config.ts';
import type { BackendConfig } from '../src/direct/store.ts';
import { runnerPaths } from '../src/paths.ts';
import { ensureSandbox } from '../src/sandbox/sandbox.ts';
import { boxEmptyFile, refusedCredentialKeys, sizeOnDisk } from './aws-box-files.ts';
import { cleanupTmp, tmp } from './helpers.ts';

/**
 * GWP-521, the guard (AC 2): a DevOps box on Bedrock, started through the adapter as a request shift is (inner and outer
 * level), holds no AWS credential in its environment, its launch arguments or any file the runner wrote for it. The runner's
 * credential values are sentinels, also put into the runner's own environment and the shift's, to show nothing is inherited.
 * Only the machine probes, the proxy's socket and the spawn are stubbed: the box plan, settings, launch file, guard and the
 * bubblewrap command are the adapter's own. The real bubblewrap run is in `bedrock-box-guard-real.test.ts`.
 */

const launched: LaunchedHarness[] = [];
const spawned: ProcessSpec[] = [];
const proxyOptions: Array<Record<string, unknown>> = [];

vi.mock('../src/box/bwrap.ts', async (orig) => ({
  ...(await orig<typeof import('../src/box/bwrap.ts')>()),
  probeBwrap: () => ({ ok: true, reason: '' }),
}));
vi.mock('../src/adapters/bin-lookup.ts', async (orig) => ({
  ...(await orig<typeof import('../src/adapters/bin-lookup.ts')>()),
  // the spawn is stubbed: the install's owner check is not what this test is about
  lookupBin: (name: string) => ({ ok: true, path: name, real: name }),
}));
vi.mock('../src/sandbox/egress-proxy.ts', async (orig) => ({
  ...(await orig<typeof import('../src/sandbox/egress-proxy.ts')>()),
  // the socket is never listened on here: the command and the files are what this test reads
  startEgressProxy: async (o: unknown) => {
    proxyOptions.push(o as Record<string, unknown>);
    return { close: async () => {}, denied: () => [] };
  },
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

const MODEL = 'us.anthropic.claude-haiku-4-5-20251001-v1:0';
const SENTINEL = {
  accessKeyId: 'AKIASENTINEL0000',
  secretAccessKey: 'SENTINEL-SECRET-6f1d',
  sessionToken: 'SENTINEL-SESSION-93ab',
  bearerToken: 'SENTINEL-BEARER-27ce',
};
const VALUES = Object.values(SENTINEL);
const CRED_KEY = /^AWS_(ACCESS|SECRET|SESSION|BEARER|PROFILE|SHARED|CONFIG|WEB_IDENTITY|CONTAINER)/;
const INHERITED = {
  AWS_ACCESS_KEY_ID: SENTINEL.accessKeyId,
  AWS_SECRET_ACCESS_KEY: SENTINEL.secretAccessKey,
  AWS_SESSION_TOKEN: SENTINEL.sessionToken,
  AWS_BEARER_TOKEN_BEDROCK: SENTINEL.bearerToken,
  AWS_PROFILE: 'sentinel-profile',
  AWS_SHARED_CREDENTIALS_FILE: '/sentinel/credentials',
  AWS_CONFIG_FILE: '/sentinel/config',
  AWS_WEB_IDENTITY_TOKEN_FILE: '/sentinel/token',
  AWS_CONTAINER_CREDENTIALS_FULL_URI: 'http://169.254.170.2/sentinel',
};

const saved: Record<string, string | undefined> = {};
beforeEach(() => {
  launched.length = 0;
  spawned.length = 0;
  proxyOptions.length = 0;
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

async function startBedrockBox(
  level: 'inner' | 'outer',
  fields: Record<string, string>,
  model = `bedrock:${MODEL}`,
  hostExtra: Record<string, unknown> = {},
) {
  const home = realpathSync(tmp('aom-bbg-home-'));
  const policy = join(home, '.config', 'aom-runner');
  mkdirSync(policy, { recursive: true });
  const root = join(home, '.aom-runner');
  const paths = runnerPaths(root);
  const sb = await ensureSandbox(paths, '019e3f6a-7b1c-7a2d-8c3e-0123456789a1', 'Forge');
  const requestId = '019e3f6a-7b1c-7a2d-8c3e-0123456789b2';
  const cwd = join(sb.root, 'devops', requestId);
  mkdirSync(cwd, { recursive: true });
  const bin = realpathSync('/bin/true');
  const config = { id: 'bedrock', source: 'workstation', fields, models: [] } as unknown as BackendConfig;
  const asked: string[] = [];
  const adapter = new ClaudeCodeAdapter(
    ClaudeRuntimeConfigSchema.parse({ bin, sandbox: 'required', authMode: 'default' }),
    paths,
    {
      home,
      providers: {
        getBackend: (id: string) => {
          asked.push(id);
          return id === 'bedrock' ? config : undefined;
        },
      },
      ...hostExtra,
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
        model,
        skills: [],
        permissions: BUILTIN_ROLES.find((r) => r.key === 'devops')?.permissions,
        isDevops: true,
      },
      // the shift's own environment as if it had inherited the runner's AWS variables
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
    // the runner's own empty file of this box (GWP-665): computed here, never read from the environment
    return { s, home, asked, empty: boxEmptyFile(dirname(sb.home), level, requestId) };
  } finally {
    delete process.env.AOM_CLAUDE_SMOKE;
    if (savedPolicy === undefined) delete process.env.AOM_RUNNER_POLICY_DIR;
    else process.env.AOM_RUNNER_POLICY_DIR = savedPolicy;
  }
}

const CREDENTIALS: Array<[string, Record<string, string>]> = [
  [
    'temporary key pair',
    {
      region: 'us-east-1',
      accessKeyId: SENTINEL.accessKeyId,
      secretAccessKey: SENTINEL.secretAccessKey,
      sessionToken: SENTINEL.sessionToken,
    },
  ],
  ['Bedrock API key', { region: 'us-east-1', bearerToken: SENTINEL.bearerToken }],
];

describe('the guard: a DevOps box on Bedrock holds no AWS credential (AC 2)', () => {
  for (const level of ['inner', 'outer'] as const)
    for (const [what, fields] of CREDENTIALS)
      it(`${level} box, ${what}: none in the environment, the launch arguments or the files written for it`, async () => {
        const r = await startBedrockBox(level, fields);
        expect(r.asked).toContain('bedrock');
        expect(launched).toHaveLength(1);
        expect(spawned).toHaveLength(1);
        const cmd = launched[0]?.command;
        const spec = spawned[0];
        if (!cmd || !spec) throw new Error('no box launched');
        // what is spawned is the launched command, with no inherited environment
        expect(spec.inheritEnv).toBe(false);
        expect(spec.args).toEqual(cmd.args);
        for (const env of [cmd.env, spec.env]) {
          // GWP-665: the two AWS file pins are allowed only as the runner's own empty file (path and size checked)
          expect(refusedCredentialKeys(env, CRED_KEY, r.empty, sizeOnDisk)).toEqual([]);
          expect(env.AWS_CONFIG_FILE).toBe(r.empty);
          expect(env.AWS_SHARED_CREDENTIALS_FILE).toBe(r.empty);
          expect(sizeOnDisk(r.empty)).toBe(0);
          expect(env.CLAUDE_CODE_USE_BEDROCK).toBe('1');
          expect(env.CLAUDE_CODE_SKIP_BEDROCK_AUTH).toBe('1');
          expect(env.AWS_REGION).toBe('us-east-1');
          expect(env.ANTHROPIC_BEDROCK_BASE_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/bedrock$/);
          expect(env.ANTHROPIC_API_KEY).toBeUndefined();
        }
        const argv = JSON.stringify([cmd.bin, ...cmd.args]);
        const env = JSON.stringify([cmd.env, spec.env]);
        for (const v of [...VALUES, 'sentinel-profile', '/sentinel/']) {
          expect(argv, `argv holds ${v}`).not.toContain(v);
          expect(env, `env holds ${v}`).not.toContain(v);
        }
        // no --setenv of a credential variable in the bubblewrap arguments either
        expect(cmd.args.filter((a) => CRED_KEY.test(a))).toEqual([]);
        // every file the runner wrote for this box (config dir, settings, launch file, guard, CLAUDE.md, the runner's
        // whole data root): none holds a credential value
        const written = files(r.home);
        expect(written.some((f) => f.path.endsWith('settings.json'))).toBe(true);
        if (level === 'outer') expect(written.some((f) => /\.guard\//.test(f.path))).toBe(true);
        for (const f of written)
          for (const v of VALUES) expect(f.text.includes(v), `${f.path} holds ${v}`).toBe(false);
      });
});

describe('the AWS file exception is the runner’s own empty file only (GWP-665)', () => {
  const PINS = ['AWS_CONFIG_FILE', 'AWS_SHARED_CREDENTIALS_FILE'] as const;
  const OTHER_NAMES = [
    'AWS_ACCESS_KEY_ID',
    'AWS_SECRET_ACCESS_KEY',
    'AWS_SESSION_TOKEN',
    'AWS_BEARER_TOKEN_BEDROCK',
    'AWS_PROFILE',
    'AWS_WEB_IDENTITY_TOKEN_FILE',
    'AWS_CONTAINER_CREDENTIALS_FULL_URI',
    'AWS_CONFIG_FILE_X',
  ];

  /** The inner box's env with one variable set to `value`, and the runner's empty file of that box. */
  async function boxEnv(): Promise<{ env: Record<string, string>; empty: string }> {
    const r = await startBedrockBox('inner', CREDENTIALS[0]?.[1] ?? {});
    const cmd = launched[0]?.command;
    if (!cmd) throw new Error('no box launched');
    return { env: { ...cmd.env }, empty: r.empty };
  }

  it('the box as launched: the two pins are the runner’s empty file and nothing else is refused', async () => {
    const { env, empty } = await boxEnv();
    expect(sizeOnDisk(empty)).toBe(0);
    for (const k of PINS) expect(env[k]).toBe(empty);
    expect(refusedCredentialKeys(env, CRED_KEY, empty, sizeOnDisk)).toEqual([]);
  });

  it('a pin pointing at another (empty) file is refused, for each of the two names', async () => {
    const { env, empty } = await boxEnv();
    const other = join(tmp('aom-bbg-other-'), 'config');
    writeFileSync(other, '');
    for (const k of PINS)
      expect(refusedCredentialKeys({ ...env, [k]: other }, CRED_KEY, empty, sizeOnDisk), k).toEqual([k]);
  });

  it('a pin at the runner’s file is refused when that file is not empty', async () => {
    const { env, empty } = await boxEnv();
    chmodSync(empty, 0o644);
    writeFileSync(empty, '[default]\naws_access_key_id = AKIAEXAMPLE\n');
    expect(sizeOnDisk(empty)).toBeGreaterThan(0);
    expect(refusedCredentialKeys(env, CRED_KEY, empty, sizeOnDisk)).toEqual([...PINS]);
  });

  it('a pin at the runner’s file is refused when that file is missing', async () => {
    const { env, empty } = await boxEnv();
    rmSync(empty);
    expect(sizeOnDisk(empty)).toBeUndefined();
    expect(refusedCredentialKeys(env, CRED_KEY, empty, sizeOnDisk)).toEqual([...PINS]);
  });

  it('every other credential name is refused, even when its value is the runner’s empty file', async () => {
    const { env, empty } = await boxEnv();
    for (const k of OTHER_NAMES)
      expect(refusedCredentialKeys({ ...env, [k]: empty }, CRED_KEY, empty, sizeOnDisk), k).toEqual([k]);
  });
});

describe('the --model of a box session on Bedrock (GWP-560)', () => {
  for (const level of ['inner', 'outer'] as const)
    it(`${level} box: claude gets the Bedrock model id, never the runner's bedrock: name`, async () => {
      await startBedrockBox(level, CREDENTIALS[0]?.[1] ?? {});
      const args = launched[0]?.command.args ?? [];
      const at = args.indexOf('--model');
      expect(at).toBeGreaterThan(-1);
      expect(args[at + 1]).toBe(MODEL);
      expect(args.filter((a) => a.includes('bedrock:'))).toEqual([]);
    });
});

describe('the proxy test hook of a box (GWP-560: the real-binary test stops on a refused model path)', () => {
  it('its onDeny reaches the egress proxy; without the hook the box passes none', async () => {
    const onDeny = (_host: string) => {};
    await startBedrockBox('inner', CREDENTIALS[0]?.[1] ?? {}, undefined, {
      proxyTest: { allowPrivate: true, onDeny },
    });
    expect(proxyOptions).toHaveLength(1);
    expect(proxyOptions[0]?.onDeny).toBe(onDeny);
    expect(proxyOptions[0]?.allowPrivate).toBe(true);
    proxyOptions.length = 0;
    launched.length = 0;
    await startBedrockBox('inner', CREDENTIALS[0]?.[1] ?? {});
    expect(proxyOptions).toHaveLength(1);
    expect(proxyOptions[0]?.onDeny).toBeUndefined();
    expect(proxyOptions[0]?.allowPrivate).toBeUndefined();
  });
});

describe('the box check of a request shift is made for the agent’s model (AC 1)', () => {
  it('an inner box on Bedrock starts on a computer with no Claude key (the cases above have none)', async () => {
    await expect(startBedrockBox('inner', CREDENTIALS[1]?.[1] ?? {})).resolves.toBeTruthy();
  });

  it('an inner box on a Claude model still needs this computer’s Claude key, as before', async () => {
    await expect(startBedrockBox('inner', {}, 'claude-opus-5-5')).rejects.toThrow(
      /safety box for DevOps cannot start on this computer: needs an API key/,
    );
    expect(launched).toHaveLength(0);
  });

  it('an inner box on Vertex AI not set up here is refused before anything is launched', async () => {
    await expect(startBedrockBox('inner', {}, 'vertex:m')).rejects.toThrow(/vertex is not set up/);
    expect(launched).toHaveLength(0);
  });
});
