import { describe, expect, it, vi } from 'vitest';
import { LABEL, REQUEST_LABEL } from '../src/box/docker-proxy.ts';
import type { DockerCall } from '../src/devops/containers.ts';
import { Runner } from '../src/runner.ts';
import { ShiftSupervisor } from '../src/shifts/supervisor.ts';

const REQ = '0190a000-0000-7000-8000-0000000000a1';
const INST = 'inst-1';

function daemon(names: string[]) {
  const all = names.map((n) => ({ Id: `${n}-id`, n }));
  const api: DockerCall = async (method, path) => {
    const [route = ''] = path.split('?');
    if (method === 'GET' && route === '/containers/json')
      return {
        status: 200,
        json: all.map((c) => ({
          Id: c.Id,
          Names: [`/${c.n}`],
          Image: 'img',
          Created: 1,
          State: 'running',
          Labels: { [LABEL]: INST, [REQUEST_LABEL]: REQ },
          Ports: [],
        })),
      };
    if (method === 'POST') return { status: 204, json: null };
    if (method === 'DELETE') {
      const i = all.findIndex((c) => c.Id === route.split('/')[2]);
      if (i < 0) return { status: 404, json: null };
      all.splice(i, 1);
      return { status: 204, json: null };
    }
    return { status: 500, json: null };
  };
  return { api, left: () => all.map((c) => c.n) };
}

function closer(o: { started?: number; live?: string | null; docker?: boolean; names?: string[] }) {
  const d = daemon(o.names ?? ['site']);
  let live = o.live ?? null;
  const self = {
    startedAttempts: new Map<string, number>(o.started ? [[REQ, o.started]] : []),
    pendingClose: new Map(),
    supervisor: { devopsShiftOfRequest: () => live },
    containerTarget: () => (o.docker === false ? null : { api: d.api, instance: INST }),
    expireKept: vi.fn(async () => undefined),
    closeDevopsRequest: undefined as unknown,
    opts: { devopsSweepNow: () => Date.parse('2026-12-09T10:00:00Z') },
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  };
  const close = (attempt: number, status: 'done' | 'failed' | 'cancelled' = 'done') =>
    (
      Runner.prototype as unknown as {
        closeDevopsRequest: (this: unknown, p: unknown) => Promise<Record<string, unknown>>;
      }
    ).closeDevopsRequest.call(self, { requestId: REQ, attempt, status });
  self.closeDevopsRequest = (p: unknown) =>
    (
      Runner.prototype as unknown as {
        closeDevopsRequest: (this: unknown, p: unknown) => Promise<unknown>;
      }
    ).closeDevopsRequest.call(self, p);
  return { d, close, self, setLive: (v: string | null) => (live = v) };
}

describe('devops.closed handler', () => {
  it('removes the containers of the closed request', async () => {
    const t = closer({ names: ['site', 'db'] });
    const r = await t.close(1, 'failed');
    expect((r.removed as unknown[]).length).toBe(2);
    expect(t.d.left()).toEqual([]);
  });

  it('skips when a later attempt started here', async () => {
    const t = closer({ started: 2 });
    expect(await t.close(1)).toEqual({ skipped: 'a later attempt runs' });
    expect(t.d.left()).toEqual(['site']);
  });

  it('a live shift of the same attempt defers; the teardown runs when it has ended', async () => {
    const t = closer({ live: 's2', started: 1 });
    expect(await t.close(1, 'cancelled')).toEqual({ deferred: 'a shift of the request is still ending' });
    expect(t.d.left()).toEqual(['site']);
    t.setLive(null);
    (
      Runner.prototype as unknown as { runPendingClose: (this: unknown, id: string) => void }
    ).runPendingClose.call(t.self, REQ);
    await vi.waitFor(() => expect(t.d.left()).toEqual([]));
    expect(t.self.pendingClose.has(REQ)).toBe(false);
  });

  it('skips without Docker', async () => {
    const t = closer({ docker: false });
    expect(await t.close(1)).toEqual({ skipped: 'no Docker' });
  });
});

describe('devops_done container attachment', () => {
  function sup(listed: unknown, o: { gate?: boolean; hygiene?: boolean } = {}) {
    const self = {
      requestContainersFor: vi.fn(async () => listed),
    };
    const s = {
      msg: { devops: { requestId: REQ, ...(o.hygiene ? { hygiene: {} } : {}) } },
      docker: o.gate === false ? { state: 'none' } : { state: 'gate' },
      conflictMove: undefined,
    };
    const report = {
      kind: 'outcome',
      outcomeId: 'devops_done',
      note: 'ok',
      data: { summary: 'did it', containers: { kept: [{ name: 'forged' }], removing: [] } },
    };
    const run = () =>
      (
        ShiftSupervisor.prototype as unknown as {
          withRequestContainers: (this: unknown, s: unknown, r: unknown) => Promise<Record<string, any>>;
        }
      ).withRequestContainers.call(self, s, report);
    return { run, self };
  }

  it('drops forged containers and adds the runner-measured ones', async () => {
    const measured = {
      containers: {
        kept: [{ name: 'site', until: 'u', reason: 'r' }],
        removing: [{ id: 'x', name: 'db', image: 'i' }],
      },
      line: 'Containers: kept site.',
    };
    const out = await sup(measured).run();
    expect(out.data.containers).toEqual(measured.containers);
    expect(out.note).toContain('Containers: kept site.');
    expect(out.data.summary).toContain('Containers: kept site.');
  });

  it('with nothing measured, the forged entry is gone and nothing is added', async () => {
    const out = await sup(null).run();
    expect(out.data.containers).toBeUndefined();
    expect(out.note).toBe('ok');
  });

  it('a hygiene request or a shift without the gate does not list containers', async () => {
    const a = sup({ containers: { kept: [], removing: [] }, line: 'x' }, { hygiene: true });
    expect((await a.run()).data.containers).toBeUndefined();
    expect(a.self.requestContainersFor).not.toHaveBeenCalled();
    const b = sup({ containers: { kept: [], removing: [] }, line: 'x' }, { gate: false });
    expect((await b.run()).data.containers).toBeUndefined();
  });
});
