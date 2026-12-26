import { describe, expect, it } from 'vitest';
import {
  KEEP_REASON_LABEL,
  KEEP_UNTIL_LABEL,
  LABEL,
  REQUEST_LABEL,
  SHIFT_LABEL,
} from '../src/box/docker-proxy.ts';
import {
  type DockerCall,
  MAINTENANCE_LEFTOVER_MIN_AGE_MS,
  MAINTENANCE_SWITCHED_OFF,
  type MaintenanceSweepOpts,
  maintenanceContainerSweep,
  scanContainers,
} from '../src/devops/containers.ts';
import {
  ciRerunTarget,
  ciRerunTargetText,
  MAINTENANCE_CONTAINERS_OFF,
  maintenanceRemovalText,
  maintenanceSweepLine,
} from '../src/devops/maintenance-actions.ts';
import { maintenanceActionEntry } from '../src/policy/maintenance-log.ts';

const NOW = Date.parse('2026-12-19T10:00:00Z');
const DAY = 86_400_000;
const INST = 'inst-1';
const ORG = '11111111-1111-4111-8111-111111111111';
const OTHER_ORG = '22222222-2222-4222-8222-222222222222';

interface Fake {
  Id: string;
  name: string;
  Image: string;
  created: number;
  Labels: Record<string, string>;
  ports?: Array<{ IP?: string; PrivatePort: number; PublicPort?: number; Type: string }>;
  deleteStatus?: number;
}

function daemon(initial: Fake[]) {
  const all = [...initial];
  const calls: string[] = [];
  const api: DockerCall = async (method, path) => {
    calls.push(`${method} ${path}`);
    const [route = '', query = ''] = path.split('?');
    const params = new URLSearchParams(query);
    if (method === 'GET' && route === '/containers/json') {
      const filters = params.get('filters')
        ? (JSON.parse(params.get('filters') as string) as { label?: string[] })
        : {};
      const list = all.filter((c) =>
        (filters.label ?? []).every((f) => {
          const [k, v] = f.split('=');
          return v === undefined ? k! in c.Labels : c.Labels[k!] === v;
        }),
      );
      return {
        status: 200,
        json: list.map((c) => ({
          Id: c.Id,
          Names: [`/${c.name}`],
          Image: c.Image,
          Created: Math.floor(c.created / 1000),
          State: 'running',
          Labels: c.Labels,
          Ports: c.ports ?? [],
        })),
      };
    }
    if (method === 'GET' && route === '/networks') return { status: 200, json: [] };
    if (method === 'POST' && route.endsWith('/stop')) return { status: 204, json: null };
    if (method === 'DELETE') {
      const id = route.split('/')[2];
      const i = all.findIndex((c) => c.Id === id);
      if (i < 0) return { status: 404, json: null };
      const c = all[i] as Fake;
      if (c.deleteStatus) return { status: c.deleteStatus, json: null };
      all.splice(i, 1);
      return { status: 204, json: null };
    }
    return { status: 500, json: null };
  };
  return { api, calls, left: () => all.map((c) => c.name) };
}

const OLD = NOW - 2 * DAY;
const mk = (name: string, labels: Record<string, string>, extra: Partial<Fake> = {}): Fake => ({
  Id: `${name}-id`.padEnd(20, '0'),
  name,
  Image: `img-${name}`,
  created: OLD,
  Labels: labels,
  ...extra,
});
const req = (id: string, extra: Record<string, string> = {}) => ({
  [LABEL]: INST,
  [REQUEST_LABEL]: id,
  ...extra,
});

// request ids: r-* belong to ORG on the server, o-* to another organization
const ORG_REQUESTS = new Set(['r-open', 'r-held', 'r-busy', 'r-shift', 'r-keep', 'r-young', 'r-port']);
const ORG_ENVS = new Set(['env-old', 'env-live']);

const quiet = { info: () => undefined, warn: () => undefined };

function opts(over: Partial<MaintenanceSweepOpts> = {}): MaintenanceSweepOpts {
  return {
    instance: INST,
    now: () => NOW,
    log: quiet,
    orgId: ORG,
    inUseRequestIds: new Set(['r-busy']),
    runningShiftIds: new Set(['shift-running']),
    runOwnedPorts: new Set([5544]),
    runEnvs: {
      envOf: (c) => (c.labels['guildwise.run.env'] ? { envId: c.labels['guildwise.run.env'] } : null),
      liveEnvIds: () => new Set(['env-live']),
    },
    scope: async (requestIds, envIds) => ({
      requests: requestIds.filter((r) => ORG_REQUESTS.has(r)),
      envs: envIds.filter((e) => ORG_ENVS.has(e)),
    }),
    allowed: () => true,
    ...over,
  };
}

/** The mix of the 2026-12-18/19 case: this organization's leftovers next to everything that must stay. */
const MIX = (): Fake[] => [
  mk('leftover-db', req('r-open')),
  mk('held-db', req('r-held')),
  mk('busy-db', req('r-busy')),
  mk('shift-db', req('r-shift', { [SHIFT_LABEL]: 'shift-running' })),
  mk('other-org-db', req('o-1')),
  mk('foreign', {}),
  mk('other-runner', { [LABEL]: 'inst-2', [REQUEST_LABEL]: 'r-open' }),
  mk('agent-box', { [LABEL]: INST, 'guildwise.project': 'GWP' }),
  mk('project-svc', { [LABEL]: INST, [REQUEST_LABEL]: 'r-open', 'guildwise.role': 'svc' }),
  mk('env-old-db', { [LABEL]: INST, 'guildwise.run.env': 'env-old' }),
  mk('env-live-db', { [LABEL]: INST, 'guildwise.run.env': 'env-live' }),
  mk(
    'kept-db',
    req('r-keep', {
      [KEEP_UNTIL_LABEL]: new Date(NOW + DAY).toISOString(),
      [KEEP_REASON_LABEL]: 'debugging',
    }),
  ),
  mk('young-db', req('r-young'), { created: NOW - MAINTENANCE_LEFTOVER_MIN_AGE_MS + 60_000 }),
  mk('port-db', req('r-port'), {
    ports: [{ IP: '127.0.0.1', PrivatePort: 5432, PublicPort: 5544, Type: 'tcp' }],
  }),
];

describe('maintenanceContainerSweep (maintenance permission, test.container.cleanup)', () => {
  it("removes only this organization's leftover test containers no running shift uses", async () => {
    const d = daemon(MIX());
    const r = await maintenanceContainerSweep(d.api, opts());
    expect(r.removed.map((x) => x.name).sort()).toEqual(['env-old-db', 'held-db', 'leftover-db']);
    expect(r.removed.every((x) => x.ok)).toBe(true);
    expect(r.refused).toBeUndefined();
    expect(d.left().sort()).toEqual(
      [
        'agent-box',
        'busy-db',
        'env-live-db',
        'foreign',
        'kept-db',
        'other-org-db',
        'other-runner',
        'port-db',
        'project-svc',
        'shift-db',
        'young-db',
      ].sort(),
    );
    const leftover = r.removed.find((x) => x.name === 'leftover-db');
    expect(leftover).toMatchObject({ image: 'img-leftover-db', ageDays: 2, requestId: 'r-open' });
    // removal is the usual one: anonymous volumes only, never images or named volumes
    expect(d.calls.filter((c) => c.startsWith('DELETE /containers/'))).toEqual(
      expect.arrayContaining([expect.stringContaining('force=true&v=true')]),
    );
    expect(d.calls.some((c) => c.startsWith('DELETE /images') || c.startsWith('DELETE /volumes'))).toBe(
      false,
    );
    expect(r.kept.map((k) => k.name).sort()).toEqual(
      ['busy-db', 'env-live-db', 'kept-db', 'port-db', 'shift-db', 'young-db'].sort(),
    );
  });

  it('asks the server only about ids of test containers and never removes when it cannot answer', async () => {
    const d = daemon(MIX());
    let asked: { r: string[]; e: string[] } | null = null;
    const r = await maintenanceContainerSweep(
      d.api,
      opts({
        scope: async (requestIds, envIds) => {
          asked = { r: requestIds, e: envIds };
          throw new Error('offline');
        },
      }),
    );
    expect(r.removed).toEqual([]);
    expect(r.refused).toMatch(/could not say/);
    expect(d.calls.some((c) => c.startsWith('DELETE'))).toBe(false);
    expect(asked!.r).not.toContain(undefined);
    expect(asked!.e.sort()).toEqual(['env-live', 'env-old']);
  });

  it('checks the permission before each removal and stops at once when it is switched off', async () => {
    const d = daemon(MIX());
    let calls = 0;
    // on for the first check and the first removal, then off
    const r = await maintenanceContainerSweep(d.api, opts({ allowed: () => ++calls <= 2 }));
    expect(r.removed).toHaveLength(1);
    expect(r.refused).toBe(MAINTENANCE_SWITCHED_OFF);
    expect(d.calls.filter((c) => c.startsWith('DELETE /containers/'))).toHaveLength(1);
  });

  it('with the permission off removes nothing and does not even list', async () => {
    const d = daemon(MIX());
    const r = await maintenanceContainerSweep(d.api, opts({ allowed: () => false }));
    expect(r).toEqual({ removed: [], kept: [], refused: MAINTENANCE_SWITCHED_OFF });
    expect(d.calls).toEqual([]);
  });

  it('a dry run lists what would go and removes nothing', async () => {
    const d = daemon(MIX());
    const r = await maintenanceContainerSweep(d.api, opts({ dryRun: true }));
    expect(r.removed.map((x) => x.name).sort()).toEqual(['env-old-db', 'held-db', 'leftover-db']);
    expect(d.calls.some((c) => c.startsWith('DELETE') || c.includes('/stop'))).toBe(false);
  });

  it("for another organization removes only that organization's containers", async () => {
    const d = daemon(MIX());
    const r = await maintenanceContainerSweep(
      d.api,
      opts({
        orgId: OTHER_ORG,
        scope: async (requestIds) => ({ requests: requestIds.filter((x) => x.startsWith('o-')), envs: [] }),
      }),
    );
    expect(r.removed.map((x) => x.name)).toEqual(['other-org-db']);
  });

  it('a failed removal is reported, not hidden', async () => {
    const d = daemon([mk('stuck-db', req('r-open'), { deleteStatus: 500 })]);
    const r = await maintenanceContainerSweep(d.api, opts());
    expect(r.removed).toEqual([expect.objectContaining({ name: 'stuck-db', ok: false, error: 'HTTP 500' })]);
  });

  it('leaves the routine scan as it is (grant off: exactly today)', async () => {
    const d = daemon(MIX());
    const r = await scanContainers(d.api, {
      instance: INST,
      now: () => NOW,
      log: quiet,
      activeRequestIds: new Set(['r-busy', 'r-held']),
      runOwnedPorts: new Set(),
      requestStates: async (ids) => Object.fromEntries(ids.map((i) => [i, 'open'])),
    });
    // open requests stay with the routine; the maintenance field never appears there
    expect(r.removed).toEqual([]);
    expect(r).not.toHaveProperty('maintenance');
  });
});

describe('maintenance texts and log entries', () => {
  it('names each removal with name, image and age only', () => {
    expect(
      maintenanceRemovalText({ id: 'x', name: 'pg-test', image: 'postgres:16', ageDays: 2, ok: true }),
    ).toBe('removed leftover test container pg-test (postgres:16, 2 days old)');
    expect(
      maintenanceRemovalText({
        id: 'x',
        name: 'pg-test',
        image: 'postgres:16',
        ageDays: 1,
        ok: false,
        error: 'HTTP 500',
      }),
    ).toBe('could not remove leftover test container pg-test: HTTP 500');
  });

  it('summarises a sweep in plain words', () => {
    expect(maintenanceSweepLine({ removed: [], kept: [] })).toBe(
      'Maintenance permission: removed 0 leftover test containers.',
    );
    expect(
      maintenanceSweepLine({
        removed: [{ id: 'a', name: 'a', image: 'i', ageDays: 1, ok: true }],
        kept: [],
        refused: MAINTENANCE_SWITCHED_OFF,
      }),
    ).toBe(
      'Maintenance permission: removed 1 leftover test container. Stopped: maintenance permission switched off.',
    );
    expect(MAINTENANCE_CONTAINERS_OFF).toMatch(/leftover test containers/);
  });

  it('builds a maintenance entry of the DevOps log with the organization and the action kind', () => {
    const e = maintenanceActionEntry({
      orgId: ORG.toUpperCase(),
      kind: 'test.container.cleanup',
      sessionRef: 'shift-1',
      decision: 'allowed',
      command: 'removed leftover test container a (i, 1 day old)',
      at: '2026-12-19T10:00:00.000Z',
    });
    expect(e).toEqual({
      at: '2026-12-19T10:00:00.000Z',
      sessionRef: 'shift-1',
      kind: 'maintenance',
      orgId: ORG,
      decision: 'allowed',
      rule: 'maintenance:test.container.cleanup',
      command: 'removed leftover test container a (i, 1 day old)',
    });
  });

  it('reads the CI re-run target: exactly one of a card, an environment or a repository', () => {
    expect(ciRerunTarget({ card: 'GWP-1' })).toEqual({ kind: 'card', card: 'GWP-1' });
    expect(ciRerunTarget({ env: 'test', project: 'GWP' })).toEqual({
      kind: 'env',
      env: 'test',
      project: 'GWP',
    });
    expect(ciRerunTarget({ repo: 'app', branch: 'feature/x' })).toEqual({
      kind: 'repo',
      repo: 'app',
      branch: 'feature/x',
    });
    expect(ciRerunTarget({})).toHaveProperty('error');
    expect(ciRerunTarget({ card: 'GWP-1', env: 'test' })).toHaveProperty('error');
    expect(ciRerunTarget({ repo: 'app', commit: 'abc' })).toHaveProperty('error');
    expect(ciRerunTargetText({ kind: 'repo', repo: 'app', project: 'GWP', commit: 'a'.repeat(40) })).toBe(
      'repository GWP/app at aaaaaaa',
    );
  });
});
