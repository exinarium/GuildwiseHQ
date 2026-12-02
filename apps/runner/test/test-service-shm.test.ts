import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  HOST_PORT_LABEL,
  isPostgresImage,
  MIN_POSTGRES_SHM_BYTES,
  POSTGRES_SHM_BYTES,
} from '../src/box/postgres-shm.ts';
import {
  declaredPorts,
  readShmContainers,
  type ShmContainer,
  shmDoctorLines,
  shmSockets,
} from '../src/box/test-service-shm.ts';
import { parseRecipe, planTestServices } from '../src/box/test-services.ts';
import type { TestServicesSeen } from '../src/sandbox/test-services.ts';
import { cleanupTmp, tmp } from './helpers.ts';

cleanupTmp();

const dg = (c: string) => `sha256:${c.repeat(64)}`;
const MB = 1024 * 1024;

describe('isPostgresImage', () => {
  it('recognises Postgres images by their last path segment, with or without tag and digest', () => {
    for (const img of [
      'postgres',
      'postgres:18',
      `postgres@${dg('a')}`,
      `docker.io/library/postgres:16-alpine@${dg('b')}`,
      'postgis/postgis:16-3.4',
      'pgvector/pgvector:pg16',
      'timescale/timescaledb:latest-pg16',
      'timescale/timescaledb-ha:pg16',
      'bitnami/postgresql:16',
      'supabase/postgres:15.1',
      'registry.local:5000/team/postgres:18',
    ])
      expect(isPostgresImage(img), img).toBe(true);
    for (const img of [
      'redis:7',
      'axllent/mailpit:latest',
      `node@${dg('c')}`,
      'postgres-exporter',
      'mypostgres:1',
      '',
    ])
      expect(isPostgresImage(img), img).toBe(false);
  });

  it('threshold is 512 MB and the runner gives 1 GB', () => {
    expect(MIN_POSTGRES_SHM_BYTES).toBe(536870912);
    expect(POSTGRES_SHM_BYTES).toBe(1073741824);
  });
});

describe('planTestServices shared memory', () => {
  const recipeText = JSON.stringify({
    services: [
      { name: 'db', image: `postgres@${dg('a')}`, port: 5432, hostPort: 25432 },
      { name: 'cache', image: `redis@${dg('b')}`, port: 6379, hostPort: 26379 },
    ],
  });
  const plan = planTestServices({
    instance: 'abcdef0123456789',
    projectKey: 'TOY',
    recipe: parseRecipe(recipeText),
    recipeText,
    bridgeImage: `node@${dg('d')}`,
    ceilingEgress: false,
  });

  it('gives a Postgres service 1 GB of /dev/shm and the host-port label', () => {
    const db = plan.services.find((s) => s.name.endsWith('-db'))?.body as {
      HostConfig: { ShmSize?: number };
      Labels: Record<string, string>;
    };
    expect(db.HostConfig.ShmSize).toBe(1073741824);
    expect(db.HostConfig.ShmSize).toBeGreaterThanOrEqual(MIN_POSTGRES_SHM_BYTES);
    expect(db.Labels[HOST_PORT_LABEL]).toBe('25432');
  });

  it('leaves other services exactly as before', () => {
    const cache = plan.services.find((s) => s.name.endsWith('-cache'))?.body as Record<string, unknown>;
    expect(cache).toEqual({
      Image: `redis@${dg('b')}`,
      Env: [],
      Labels: { 'guildwise.runner': 'abcdef0123456789', 'guildwise.project': 'TOY' },
      HostConfig: { NetworkMode: plan.network.Name, CapDrop: ['ALL'], ReadonlyRootfs: false },
    });
  });
});

const seen = (
  decisions: Array<{ name: string; host?: string; port: number }>,
): Record<string, TestServicesSeen> => ({
  GWP: {
    at: '2026-12-02T10:00:00.000Z',
    decisions: decisions.map(
      (d) =>
        ({
          name: d.name,
          host: d.host ?? '127.0.0.1',
          port: d.port,
          state: 'allowed',
        }) as TestServicesSeen['decisions'][number],
    ),
  },
});

const pg = (o: Partial<ShmContainer> = {}): ShmContainer => ({
  id: 'c1',
  name: 'aom-postgres',
  image: 'postgres:18',
  labels: {},
  publicPorts: [5433],
  ...o,
});

describe('shmDoctorLines', () => {
  const declared = seen([{ name: 'postgres-test', port: 5433 }]);

  it('warns on a 64 MB container with the service, the size and the fix', () => {
    const lines = shmDoctorLines(declared, [pg({ shmSize: 64 * MB })]);
    expect(lines).toHaveLength(1);
    const [l] = lines;
    expect(l?.ok).toBe('warn');
    expect(l?.name).toBe('test service shm');
    expect(l?.detail).toContain('GWP postgres-test 127.0.0.1:5433');
    expect(l?.detail).toContain('aom-postgres');
    expect(l?.detail).toContain('64 MB');
    expect(l?.detail).toContain('shm_size: 1g');
    expect(l?.detail).toContain('--shm-size=1g');
    expect(l?.detail).toContain('--force-recreate postgres');
    expect(l?.detail).toContain('Local test services');
  });

  it('prints an ok line with the size for a healthy container', () => {
    const lines = shmDoctorLines(declared, [pg({ shmSize: 1024 * MB })]);
    expect(lines).toEqual([
      {
        ok: true,
        name: 'test service shm',
        detail: 'GWP postgres-test 127.0.0.1:5433 shared memory 1024 MB (container aom-postgres)',
      },
    ]);
    expect(shmDoctorLines(declared, [pg({ shmSize: 512 * MB })])[0]?.ok).toBe(true);
  });

  it('finds a recipe container by its host-port label and ignores the port bridge', () => {
    const containers = [
      pg({
        id: 'b',
        name: 'gw-bridge',
        image: 'node:22',
        labels: { 'guildwise.role': 'port-bridge' },
        publicPorts: [5433],
      }),
      pg({
        id: 'd',
        name: 'gw-db',
        publicPorts: [],
        labels: { [HOST_PORT_LABEL]: '5433' },
        shmSize: 64 * MB,
      }),
    ];
    const lines = shmDoctorLines(declared, containers);
    expect(lines).toHaveLength(1);
    expect(lines[0]?.ok).toBe('warn');
    expect(lines[0]?.detail).toContain('gw-db');
  });

  it('never warns when the size cannot be determined', () => {
    const undetermined: Array<ShmContainer[] | null> = [
      null, // no daemon readable
      [], // stopped: not in the running list
      [pg({ shmSize: 0 })],
      [pg({})],
      [pg({ shmSize: 64 * MB, ipcMode: 'host' })],
      [pg({ shmSize: 64 * MB, ipcMode: 'container:abc' })],
      [pg({ shmSize: 64 * MB, shmMounted: true })],
    ];
    for (const c of undetermined) {
      const lines = shmDoctorLines(declared, c);
      expect(
        lines.some((l) => l.ok !== true),
        JSON.stringify(c),
      ).toBe(false);
      expect(lines).toHaveLength(1);
      expect(lines[0]?.detail).toContain('not checked');
    }
  });

  it('prints nothing for a non-Postgres container or a service that does not look like Postgres', () => {
    const mail = seen([{ name: 'mailpit', port: 1025 }]);
    expect(shmDoctorLines(mail, null)).toEqual([]);
    expect(
      shmDoctorLines(mail, [pg({ image: 'axllent/mailpit', publicPorts: [1025], shmSize: 64 * MB })]),
    ).toEqual([]);
    expect(shmDoctorLines(declared, [pg({ image: 'redis:7', shmSize: 64 * MB })])).toEqual([]);
    expect(shmDoctorLines(undefined, [pg({ shmSize: 64 * MB })])).toEqual([]);
    expect(shmDoctorLines({}, null)).toEqual([]);
  });

  it('skips services that are not on loopback', () => {
    const remote = seen([{ name: 'postgres-test', host: '10.0.0.5', port: 5433 }]);
    expect(shmDoctorLines(remote, [pg({ shmSize: 64 * MB })])).toEqual([]);
    expect(declaredPorts(remote).size).toBe(0);
    expect([...declaredPorts(declared)]).toEqual([5433]);
  });
});

describe('shmSockets', () => {
  it('lists the policy socket, a unix DOCKER_HOST, the rootless and the system socket, deduplicated and existing only', () => {
    const exist = new Set(['/p.sock', '/h.sock', '/run/user/1000/docker.sock', '/var/run/docker.sock']);
    expect(
      shmSockets({
        policySocket: '/p.sock',
        env: { DOCKER_HOST: 'unix:///h.sock' },
        uid: 1000,
        exists: (p) => exist.has(p),
      }),
    ).toEqual(['/p.sock', '/h.sock', '/run/user/1000/docker.sock', '/var/run/docker.sock']);
    expect(
      shmSockets({
        policySocket: '/var/run/docker.sock',
        env: { DOCKER_HOST: 'tcp://1.2.3.4:2375' },
        uid: null,
        exists: (p) => p === '/var/run/docker.sock',
      }),
    ).toEqual(['/var/run/docker.sock']);
  });
});

describe('readShmContainers without a daemon', () => {
  it('returns null, without throwing, when no socket answers', async () => {
    const missing = join(tmp('aom-shm-'), 'nope.sock');
    expect(await readShmContainers([missing], new Set([5433]), 500)).toBeNull();
    expect(await readShmContainers([], new Set([5433]), 500)).toBeNull();
  });
});

/** Some sandboxes refuse to listen on a Unix socket (EPERM): the fake daemon tests need one. */
async function canListenUnix(): Promise<boolean> {
  const s = createServer();
  const ok = await new Promise<boolean>((r) => {
    s.once('error', () => r(false));
    s.listen(join(tmp('aom-shm-'), 'probe.sock'), () => r(true));
  });
  if (ok) await new Promise<void>((r) => s.close(() => r()));
  return ok;
}
const unixOk = await canListenUnix();

describe.skipIf(!unixOk)('readShmContainers against a fake daemon', () => {
  const servers: Server[] = [];
  afterEach(async () => {
    for (const s of servers.splice(0)) {
      s.closeAllConnections();
      await new Promise<void>((r) => s.close(() => r()));
    }
  });

  const listen = async (handler: Parameters<typeof createServer>[1]): Promise<string> => {
    const sock = join(tmp('aom-shm-'), 'docker.sock');
    const s = createServer(handler);
    servers.push(s);
    await new Promise<void>((r) => s.listen(sock, () => r()));
    return sock;
  };

  it('reads the matching container with GET requests only', async () => {
    const methods: string[] = [];
    const sock = await listen((req, res) => {
      methods.push(`${req.method} ${req.url}`);
      res.setHeader('content-type', 'application/json');
      if (req.url === '/v1.43/containers/json')
        return res.end(
          JSON.stringify([
            {
              Id: 'abc',
              Names: ['/aom-postgres'],
              Image: 'postgres:18',
              Labels: {},
              Ports: [{ PublicPort: 5433, Type: 'tcp' }],
            },
            {
              Id: 'zzz',
              Names: ['/other'],
              Image: 'nginx',
              Labels: {},
              Ports: [{ PublicPort: 8080, Type: 'tcp' }],
            },
          ]),
        );
      if (req.url === '/v1.43/containers/abc/json')
        return res.end(JSON.stringify({ HostConfig: { ShmSize: 67108864, IpcMode: 'private' }, Mounts: [] }));
      res.statusCode = 404;
      res.end('{}');
    });
    const got = await readShmContainers([sock], new Set([5433]), 2000);
    expect(got).toEqual([
      {
        id: 'abc',
        name: 'aom-postgres',
        image: 'postgres:18',
        labels: {},
        publicPorts: [5433],
        shmSize: 67108864,
        ipcMode: 'private',
      },
    ]);
    expect(methods.every((m) => m.startsWith('GET '))).toBe(true);
    expect(methods).toEqual(['GET /v1.43/containers/json', 'GET /v1.43/containers/abc/json']);
  });

  it('resolves null within the timeout when the daemon never answers', async () => {
    const sock = await listen(() => {
      // never answers
    });
    const t0 = performance.now();
    expect(await readShmContainers([sock], new Set([5433]), 200)).toBeNull();
    expect(performance.now() - t0).toBeLessThan(2000);
  });

  it('skips a missing socket next to one that answers', async () => {
    const missing = join(tmp('aom-shm-'), 'nope.sock');
    const sock = await listen((_req, res) => res.end('[]'));
    expect(await readShmContainers([missing, sock], new Set([5433]), 500)).toEqual([]);
  });
});
