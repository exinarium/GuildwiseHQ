import type { CiJob } from '@aom/shared';
import { describe, expect, it, vi } from 'vitest';
import type { TestServicesPlan } from '../src/box/test-services.ts';
import { type CiPostgresDeps, ciPostgresUp, ciServiceKey, resolvePostgresImage } from '../src/ci/postgres.ts';
import { unregisterSecret } from '../src/secrets/redact.ts';

const RUN = '0b6c9c3e-6e2b-4a8f-9a6e-1f0f3b2a1c11';
const BRIDGE = `guildwise/bridge@sha256:${'b'.repeat(64)}`;
const PG = `postgres@sha256:${'c'.repeat(64)}`;
const job: CiJob = {
  name: 'db',
  services: [{ kind: 'postgres', version: '16', database: 'app', urlEnv: 'DATABASE_URL' }],
  secrets: [],
  steps: [{ name: 'a', run: 'true' }],
};

function deps(over: Partial<CiPostgresDeps> = {}) {
  const plans: TestServicesPlan[] = [];
  const downs: TestServicesPlan[] = [];
  const api = vi.fn(async (method: string, path: string) => {
    if (method === 'POST' && path.endsWith('/exec')) return { status: 201, json: { Id: 'e1' } };
    if (path === '/exec/e1/json') return { status: 200, json: { ExitCode: 0 } };
    return { status: 200, json: {} };
  });
  const d: CiPostgresDeps = {
    runId: RUN,
    instance: 'inst12345678',
    socket: '/var/run/docker.sock',
    dockerAllowed: true,
    bridgeImage: BRIDGE,
    images: { '16': PG },
    api,
    run: async (_s, p) => {
      plans.push(p);
    },
    down: async (_s, p) => {
      downs.push(p);
    },
    freePort: async () => 54321,
    sleep: async () => {},
    ...over,
  };
  return { d, plans, downs, api };
}

describe('ciPostgresUp', () => {
  it('plans a per-job unique, internal (no egress) Postgres and gives the job its URL and forward', async () => {
    const { d, plans, downs } = deps();
    const s = await ciPostgresUp(d, job, 1);
    const plan = plans[0] as TestServicesPlan;
    expect(plan.network.Internal).toBe(true);
    expect(plan.egress).toBe(false);
    expect(plan.network.Name).toContain(ciServiceKey(RUN, 1));
    expect(plan.services[0]?.body.Image).toBe(PG);
    const pw = s.env.PGPASSWORD as string;
    try {
      expect(s.env.DATABASE_URL).toBe(`postgres://postgres:${pw}@127.0.0.1:54321/app`);
      expect(s.env.PGPORT).toBe('54321');
      expect(s.forwards).toEqual([{ name: 'postgres', host: '127.0.0.1', port: 54321 }]);
      expect(s.report).toEqual([{ kind: 'postgres', version: '16', image: PG }]);
      await s.down();
      expect(downs[0]).toBe(plan);
    } finally {
      unregisterSecret(pw);
    }
  });

  it('two jobs of one run get different plan names', async () => {
    const { d, plans } = deps();
    await ciPostgresUp(d, job, 0);
    await ciPostgresUp(d, job, 1);
    expect(plans[0]?.network.Name).not.toBe(plans[1]?.network.Name);
  });

  it('refuses without Docker or without the bridge image', async () => {
    await expect(ciPostgresUp(deps({ socket: null }).d, job, 0)).rejects.toThrow(/needs Docker/);
    await expect(ciPostgresUp(deps({ dockerAllowed: false }).d, job, 0)).rejects.toThrow(/needs Docker/);
    await expect(ciPostgresUp(deps({ bridgeImage: null }).d, job, 0)).rejects.toThrow(
      /testServicesBridgeImage/,
    );
  });

  it('a failed readiness check tears the services down and throws', async () => {
    const api = vi.fn(async (method: string, path: string) => {
      if (method === 'POST' && path.endsWith('/exec')) return { status: 201, json: { Id: 'e1' } };
      if (path === '/exec/e1/json') return { status: 200, json: { ExitCode: 2 } };
      return { status: 200, json: {} };
    });
    const { d, downs } = deps({ api, readyTimeoutMs: 0 });
    await expect(ciPostgresUp(d, job, 0)).rejects.toThrow(/not ready/);
    expect(downs).toHaveLength(1);
  });

  it('a job without services gets nothing', async () => {
    const { d, plans } = deps();
    const s = await ciPostgresUp(d, { ...job, services: [] }, 0);
    expect(s.env).toEqual({});
    expect(plans).toHaveLength(0);
  });
});

describe('resolvePostgresImage', () => {
  it('pulls the official tag and reads back its digest when none is configured', async () => {
    const api = vi.fn(async (method: string, path: string) => {
      if (method === 'GET' && path.startsWith('/images/postgres'))
        return { status: 200, json: { RepoDigests: [`postgres@sha256:${'d'.repeat(64)}`] } };
      return { status: 200, json: {} };
    });
    expect(await resolvePostgresImage(api, '17')).toBe(`postgres@sha256:${'d'.repeat(64)}`);
    expect(api).toHaveBeenCalledWith('POST', '/images/create?fromImage=postgres&tag=17');
  });

  it('refuses a configured image that is not a digest', async () => {
    await expect(resolvePostgresImage(vi.fn(), '16', { '16': 'postgres:16' })).rejects.toThrow(/digest/);
  });
});
