import { describe, expect, it } from 'vitest';
import { KEEP_REASON_LABEL, KEEP_UNTIL_LABEL, LABEL, REQUEST_LABEL } from '../src/box/docker-proxy.ts';
import {
  DEVOPS_CONTAINER_REPORT_AGE_MS,
  type DockerCall,
  expireKeptContainers,
  requestContainers,
  scanContainers,
  teardownRequest,
} from '../src/devops/containers.ts';

const NOW = Date.parse('2026-12-09T10:00:00Z');
const DAY = 86_400_000;
const INST = 'inst-1';

interface Fake {
  Id: string;
  name: string;
  Image: string;
  created: number;
  Labels: Record<string, string>;
  ports?: Array<{ IP?: string; PrivatePort: number; PublicPort?: number; Type: string }>;
  restart?: string;
  /** removal fails with this status */
  deleteStatus?: number;
}

/** A tiny Docker daemon: lists with label filters, stops, and deletes (force only for restart policies). */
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
      if (c.restart && params.get('force') !== 'true') return { status: 409, json: null };
      all.splice(i, 1);
      return { status: 204, json: null };
    }
    return { status: 500, json: null };
  };
  return { api, calls, left: () => all.map((c) => c.name) };
}

const mk = (name: string, requestId: string | null, extra: Partial<Fake> = {}): Fake => ({
  Id: `${name}-id`.padEnd(20, '0'),
  name,
  Image: `img-${name}`,
  created: NOW - 60_000,
  Labels: requestId ? { [LABEL]: INST, [REQUEST_LABEL]: requestId } : {},
  ...extra,
});
const keepLabels = (until: number, reason = 'test site'): Record<string, string> => ({
  [KEEP_UNTIL_LABEL]: new Date(until).toISOString(),
  [KEEP_REASON_LABEL]: reason,
});
const logger = () => {
  const lines: string[] = [];
  return { lines, log: { info: (m: string) => lines.push(m), warn: (m: string) => lines.push(`WARN ${m}`) } };
};

describe('GWP-183: teardown at the end of a request', () => {
  it.each(['done', 'failed', 'cancelled'])(
    'a request that ends as %s leaves no container behind, restart=unless-stopped included',
    async (status) => {
      const d = daemon([mk('site', 'req-a', { restart: 'unless-stopped' }), mk('db', 'req-a')]);
      const { log, lines } = logger();
      const r = await teardownRequest(d.api, {
        instance: INST,
        requestId: 'req-a',
        reason: `request ${status}`,
        now: () => NOW,
        log,
      });
      expect(r.removed.map((x) => x.name).sort()).toEqual(['db', 'site']);
      expect(d.left()).toEqual([]);
      // every removal is logged with the container, the request and the reason
      expect(
        lines.some((l) => l.includes('site') && l.includes('req-a') && l.includes(`request ${status}`)),
      ).toBe(true);
    },
  );

  it("never touches another request's containers, other runners, or unlabelled (run manager) ones", async () => {
    const d = daemon([
      mk('mine', 'req-a'),
      mk('other-request', 'req-b'),
      mk('run-manager', null, {
        ports: [{ IP: '127.0.0.1', PrivatePort: 3000, PublicPort: 4710, Type: 'tcp' }],
      }),
      { ...mk('other-runner', 'req-a'), Labels: { [LABEL]: 'inst-2', [REQUEST_LABEL]: 'req-a' } },
    ]);
    await teardownRequest(d.api, {
      instance: INST,
      requestId: 'req-a',
      reason: 'r',
      now: () => NOW,
      log: logger().log,
    });
    expect(d.left().sort()).toEqual(['other-request', 'other-runner', 'run-manager']);
  });

  it('a container that is already gone is not an error', async () => {
    const d = daemon([mk('gone', 'req-a')]);
    const api: DockerCall = async (m, p, b) =>
      m === 'DELETE' ? { status: 404, json: null } : d.api(m, p, b);
    const r = await teardownRequest(api, {
      instance: INST,
      requestId: 'req-a',
      reason: 'r',
      now: () => NOW,
      log: logger().log,
    });
    expect(r.failed).toEqual([]);
    expect(r.removed).toHaveLength(1);
  });

  it('a failed removal is reported and logged, never thrown', async () => {
    const d = daemon([mk('stuck', 'req-a', { deleteStatus: 500 })]);
    const { log, lines } = logger();
    const r = await teardownRequest(d.api, {
      instance: INST,
      requestId: 'req-a',
      reason: 'r',
      now: () => NOW,
      log,
    });
    expect(r.failed.map((x) => x.name)).toEqual(['stuck']);
    expect(lines.some((l) => l.startsWith('WARN') && l.includes('stuck'))).toBe(true);
  });

  it('a daemon that cannot be listed does not throw', async () => {
    const api: DockerCall = async () => {
      throw new Error('no daemon');
    };
    await expect(
      teardownRequest(api, {
        instance: INST,
        requestId: 'req-a',
        reason: 'r',
        now: () => NOW,
        log: logger().log,
      }),
    ).resolves.toEqual({ removed: [], kept: [], failed: [] });
  });
});

describe('GWP-183: keeping a container', () => {
  it('a valid keep survives the end of the request and is listed; one without labels goes', async () => {
    const d = daemon([
      mk('site', 'req-a', { Labels: { [LABEL]: INST, [REQUEST_LABEL]: 'req-a', ...keepLabels(NOW + DAY) } }),
      mk('scratch', 'req-a', {
        Labels: { [LABEL]: INST, [REQUEST_LABEL]: 'req-a', 'guildwise.keep.rejected': 'no reason' },
      }),
    ]);
    const listed = await requestContainers(d.api, { instance: INST, requestId: 'req-a', now: () => NOW });
    expect(listed.kept.map((k) => k.name)).toEqual(['site']);
    expect(listed.kept[0]?.reason).toBe('test site');
    expect(listed.removing).toEqual([
      expect.objectContaining({ name: 'scratch', keepRejected: 'no reason' }),
    ]);
    const r = await teardownRequest(d.api, {
      instance: INST,
      requestId: 'req-a',
      reason: 'r',
      now: () => NOW,
      log: logger().log,
    });
    expect(r.kept.map((k) => k.name)).toEqual(['site']);
    expect(d.left()).toEqual(['site']);
  });

  it('a kept container is removed at its expiry, and the next expiry is reported before that', async () => {
    const until = NOW + DAY;
    const d = daemon([
      mk('site', 'req-a', { Labels: { [LABEL]: INST, [REQUEST_LABEL]: 'req-a', ...keepLabels(until) } }),
    ]);
    const before = await expireKeptContainers(d.api, { instance: INST, now: () => NOW, log: logger().log });
    expect(before.removed).toEqual([]);
    expect(before.nextExpiry).toBe(until);
    expect(d.left()).toEqual(['site']);
    // a restarted runner knows nothing: the labels on the daemon are all it has
    const { log, lines } = logger();
    const after = await expireKeptContainers(d.api, { instance: INST, now: () => until + 1000, log });
    expect(after.removed.map((x) => x.name)).toEqual(['site']);
    expect(d.left()).toEqual([]);
    expect(lines.some((l) => l.includes('keep expired: test site') && l.includes('req-a'))).toBe(true);
  });
});

describe('GWP-183: hygiene lists what is left', () => {
  const scan = (d: ReturnType<typeof daemon>, states: Record<string, string | null> = {}) =>
    scanContainers(d.api, {
      instance: INST,
      now: () => NOW,
      log: logger().log,
      activeRequestIds: new Set(),
      runOwnedPorts: new Set([4710]),
      requestStates: async () => states,
    });

  it('reports an old unlabelled container and never removes it; a younger one is not listed', async () => {
    const d = daemon([
      mk('old-site', null, {
        created: NOW - 14 * DAY,
        ports: [{ PrivatePort: 3000, PublicPort: 4725, Type: 'tcp' }],
      }),
      mk('young', null, { created: NOW - DEVOPS_CONTAINER_REPORT_AGE_MS + 3_600_000 }),
    ]);
    const r = await scan(d);
    expect(r.findings.map((f) => [f.name, f.why])).toEqual([['old-site', 'unlabelled']]);
    expect(r.findings[0]?.ports).toEqual(['4725->3000/tcp']);
    expect(r.removed).toEqual([]);
    expect(d.calls.some((c) => c.startsWith('DELETE'))).toBe(false);
    expect(d.left().sort()).toEqual(['old-site', 'young']);
  });

  it('leaves run-manager ports, CI services, other runners and live requests alone', async () => {
    const d = daemon([
      mk('run-env', null, {
        created: NOW - 9 * DAY,
        ports: [{ PrivatePort: 3000, PublicPort: 4710, Type: 'tcp' }],
      }),
      {
        ...mk('ci-pg', null, { created: NOW - 9 * DAY }),
        Labels: { [LABEL]: INST, 'guildwise.project': 'p' },
      },
      { ...mk('theirs', null, { created: NOW - 9 * DAY }), Labels: { [LABEL]: 'inst-2' } },
      mk('live', 'req-live', { created: NOW - 9 * DAY }),
    ]);
    const r = await scanContainers(d.api, {
      instance: INST,
      now: () => NOW,
      log: logger().log,
      activeRequestIds: new Set(['req-live']),
      runOwnedPorts: new Set([4710]),
      requestStates: async () => ({}),
    });
    expect(r.findings).toEqual([]);
    expect(d.left()).toHaveLength(4);
  });

  it('removes containers of a finished request and expired keeps through the teardown, and lists what it cannot remove', async () => {
    const d = daemon([
      mk('left', 'req-done'),
      mk('expired', 'req-open', {
        Labels: { [LABEL]: INST, [REQUEST_LABEL]: 'req-open', ...keepLabels(NOW - 1000) },
      }),
      mk('stuck', 'req-failed', { deleteStatus: 500 }),
      mk('running', 'req-open'),
    ]);
    const r = await scan(d, { 'req-done': 'done', 'req-open': 'queued', 'req-failed': 'failed' });
    expect(r.removed.map((x) => x.name).sort()).toEqual(['expired', 'left']);
    expect(r.findings.map((f) => [f.name, f.why])).toEqual([['stuck', 'request_ended']]);
    expect(d.left().sort()).toEqual(['running', 'stuck']);
  });

  it('leaves a request container alone when the server did not say its state', async () => {
    const d = daemon([mk('unknown', 'req-x')]);
    const r = await scan(d, {});
    expect(r.removed).toEqual([]);
    expect(d.left()).toEqual(['unknown']);
  });
});
