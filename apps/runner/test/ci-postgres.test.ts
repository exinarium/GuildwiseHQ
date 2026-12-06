import type { CiJob } from '@aom/shared';
import { describe, expect, it, vi } from 'vitest';
import { LABEL } from '../src/box/docker-proxy.ts';
import type { TestServicesPlan } from '../src/box/test-services.ts';
import {
  type CiPostgresDeps,
  ciPostgresUp,
  ciServiceKey,
  resolvePostgresImage,
  sweepCiServices,
} from '../src/ci/postgres.ts';
import { redact, registeredSecretCount, unregisterSecret } from '../src/secrets/redact.ts';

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

describe('the job password in the redact set', () => {
  it('is masked while the job runs and dropped by release, back to the size before', async () => {
    const before = registeredSecretCount();
    const s = await ciPostgresUp(deps().d, job, 0);
    const pw = s.env.PGPASSWORD as string;
    expect(redact(`x ${pw} y`)).toBe('x *** y');
    expect(registeredSecretCount()).toBe(before + 1);
    s.release?.();
    expect(redact(pw)).toBe(pw);
    expect(registeredSecretCount()).toBe(before);
  });

  it('a failed start masks the error first, then drops the password', async () => {
    const before = registeredSecretCount();
    let seen = '';
    const { d } = deps({
      run: async (_s, p) => {
        seen = String(
          ((p.services[0]?.body.Env ?? []) as string[]).find((e) => e.startsWith('POSTGRES_PASSWORD=')),
        );
        throw new Error(`create failed: ${seen}`);
      },
    });
    const err = await ciPostgresUp(d, job, 0).catch((e: Error) => e);
    const pw = seen.slice('POSTGRES_PASSWORD='.length);
    expect(pw.length).toBeGreaterThan(10);
    expect((err as Error).message).toBe('create failed: POSTGRES_PASSWORD=***');
    expect(registeredSecretCount()).toBe(before);
  });

  it('a readiness timeout drops the password too', async () => {
    const before = registeredSecretCount();
    const api = vi.fn(async (method: string, path: string) => {
      if (method === 'POST' && path.endsWith('/exec')) return { status: 201, json: { Id: 'e1' } };
      if (path === '/exec/e1/json') return { status: 200, json: { ExitCode: 2 } };
      return { status: 200, json: {} };
    });
    await expect(ciPostgresUp(deps({ api, readyTimeoutMs: 0 }).d, job, 0)).rejects.toThrow(/not ready/);
    expect(registeredSecretCount()).toBe(before);
  });
});

describe('sweepCiServices', () => {
  const INSTANCE = '0123456789abcdef';
  const ciKey = ciServiceKey(RUN, 1);
  function docker() {
    const deleted: string[] = [];
    const paths: string[] = [];
    const api = vi.fn(async (method: string, path: string) => {
      paths.push(path);
      if (method === 'DELETE') {
        deleted.push(path.split('?')[0] as string);
        return { status: 204, json: null };
      }
      if (path.startsWith('/containers/json'))
        return {
          status: 200,
          json: [
            {
              Id: 'svc',
              Names: [`/gw-01234567-${ciKey}-postgres`],
              Labels: { [LABEL]: INSTANCE, 'guildwise.project': ciKey },
            },
            {
              Id: 'bridge',
              Names: [`/gw-01234567-${ciKey}-bridge`],
              Labels: { [LABEL]: INSTANCE, 'guildwise.role': 'port-bridge' },
            },
            {
              Id: 'cicd',
              Names: ['/gw-01234567-cicd-postgres'],
              Labels: { [LABEL]: INSTANCE, 'guildwise.project': 'cicd' },
            },
            { Id: 'citools', Labels: { [LABEL]: INSTANCE, 'guildwise.project': 'ci-tools' } },
            {
              Id: 'recipe-bridge',
              Names: ['/gw-01234567-acme-bridge'],
              Labels: { [LABEL]: INSTANCE, 'guildwise.role': 'port-bridge' },
            },
            {
              Id: 'other-instance-bridge',
              Names: [`/gw-ffffffff-${ciKey}-bridge`],
              Labels: { [LABEL]: INSTANCE, 'guildwise.role': 'port-bridge' },
            },
          ],
        };
      if (path.startsWith('/networks'))
        return {
          status: 200,
          json: [
            { Id: 'ci-net', Labels: { [LABEL]: INSTANCE, 'guildwise.project': ciKey } },
            { Id: 'cicd-net', Labels: { [LABEL]: INSTANCE, 'guildwise.project': 'cicd' } },
          ],
        };
      return { status: 200, json: {} };
    });
    return { api, deleted, paths };
  }

  it("removes only this instance's CI services, its CI bridge and its CI network", async () => {
    const { api, deleted, paths } = docker();
    const n = await sweepCiServices(api, INSTANCE, LABEL);
    expect(n).toBe(2);
    expect(deleted).toEqual(['/containers/svc', '/containers/bridge', '/networks/ci-net']);
    const filter = JSON.parse(decodeURIComponent((paths[0] as string).split('filters=')[1] as string));
    expect(filter).toEqual({ label: [`guildwise.runner=${INSTANCE}`] });
  });

  it('a failed delete does not stop the sweep', async () => {
    const { api } = docker();
    const failing = vi.fn(async (method: string, path: string) =>
      method === 'DELETE' ? Promise.reject(new Error('busy')) : api(method, path),
    );
    expect(await sweepCiServices(failing, INSTANCE, LABEL)).toBe(2);
  });
});
