import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { boxRefusal, scanRpcRefusal } from '../src/devops/requests.ts';
import type { ShiftIpcHandler } from '../src/ipc/server.ts';
import { IpcServer } from '../src/ipc/server.ts';
import { MaintenanceService } from '../src/maintenance/handler.ts';
import { isMaintenanceChangeRpc, KIND_OF, MAINTENANCE_RPC } from '../src/maintenance/rpc.ts';
import { maintenanceNoteSection } from '../src/maintenance/words.ts';
import { runnerPaths } from '../src/paths.ts';
import { ShiftSupervisor } from '../src/shifts/supervisor.ts';
import { tmp } from './helpers.ts';

/** The `aom maintenance` verbs at the supervisor: answered by the runner only with the permission on; else as today. */

const AGENT = '019e3f6a-7b1c-7a2d-8c3e-0123456789c2';
const SHIFT = '019e3f6a-7b1c-7a2d-8c3e-0123456789c3';
const ORG = '019e3f6a-7b1c-7a2d-8c3e-0123456789a1';
const OTHER = '019e3f6a-7b1c-7a2d-8c3e-0123456789a2';
const VERBS = Object.values(MAINTENANCE_RPC);

type Maintenance = {
  allowed: (orgId: string, method: string) => boolean;
  handle: (s: never, method: string, params: Record<string, unknown>) => Promise<unknown>;
};

function setup(on: boolean, service?: Maintenance) {
  const paths = runnerPaths(tmp());
  mkdirSync(paths.logs, { recursive: true });
  const state = { on };
  const handled: Array<{ method: string; orgId: string; requestId: string }> = [];
  const requestDirs: Array<string | null | undefined> = [];
  const workingBranches: Array<string | null | undefined> = [];
  const forwarded: string[] = [];
  const allowedCalls: string[] = [];
  const sup = new ShiftSupervisor({
    paths,
    adapters: new Map(),
    ipc: new IpcServer(),
    maintenance: service
      ? {
          allowed: (orgId: string, method: string) => {
            allowedCalls.push(method);
            return service.allowed(orgId, method);
          },
          handle: service.handle,
        }
      : {
          allowed: (orgId: string, method: string) => {
            allowedCalls.push(method);
            return state.on && orgId === ORG;
          },
          handle: async (
            s: {
              orgId: string;
              requestId: string;
              requestDir?: string | null;
              workingBranch?: string | null;
            },
            method: string,
          ) => {
            handled.push({ method, orgId: s.orgId, requestId: s.requestId });
            requestDirs.push(s.requestDir);
            workingBranches.push(s.workingBranch);
            return { ok: true, result: { handled: method } };
          },
        },
    rpc: async (_id: string, method: string) => {
      forwarded.push(method);
      return { ok: true, result: { server: method } };
    },
  } as never);
  const handler = (o: {
    kind?: string;
    isDevops?: boolean;
    mode?: 'box' | 'outside';
    orgId?: string;
    sandboxRoot?: string;
    scan?: boolean;
    scanKind?: string;
    workingBranch?: string;
  }): ShiftIpcHandler =>
    (sup as unknown as { handlerFor(s: unknown): ShiftIpcHandler }).handlerFor({
      ...(o.sandboxRoot ? { sandbox: { root: o.sandboxRoot } } : {}),
      msg: {
        shiftId: SHIFT,
        kind: o.kind ?? 'devops',
        orgId: o.orgId ?? ORG,
        agent: { agentId: AGENT, isDevops: o.isDevops ?? true, roleKey: 'devops', permissions: {} },
        brief: {},
        devops: {
          requestId: 'req-1',
          card: { ref: 'GWP-1', title: 't', ...(o.workingBranch ? { workingBranch: o.workingBranch } : {}) },
          ...(o.scan ? { scan: true } : {}),
          ...(o.scanKind ? { scanKind: o.scanKind } : {}),
        },
      },
      devopsMode: o.mode,
    });
  const local = (): Array<Record<string, unknown>> => {
    const file = join(paths.logs, 'devops-audit.jsonl');
    if (!existsSync(file)) return [];
    return readFileSync(file, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
  };
  return { state, handled, requestDirs, workingBranches, forwarded, allowedCalls, handler, local };
}

const CHANGE_VERBS = [MAINTENANCE_RPC.benchmarkStart, MAINTENANCE_RPC.restore];
const READ_VERBS = [MAINTENANCE_RPC.benchmarkStatus, MAINTENANCE_RPC.restoreList];
const MODES = ['box', 'outside', undefined] as const;

describe('maintenance dispatch in a read-only scan', () => {
  it('lists every verb as a change except benchmark status and restore points (fail closed)', () => {
    expect(CHANGE_VERBS.every(isMaintenanceChangeRpc)).toBe(true);
    expect(READ_VERBS.some(isMaintenanceChangeRpc)).toBe(false);
    expect(isMaintenanceChangeRpc('maintenance.containers')).toBe(false);
    expect(isMaintenanceChangeRpc('setup.propose')).toBe(false);
  });

  it('with the permission on, benchmark start and restore are refused before the permission is looked up', async () => {
    const t = setup(true);
    for (const mode of MODES)
      for (const m of CHANGE_VERBS)
        expect(await t.handler({ mode, scan: true }).rpc({ method: m, params: {} })).toEqual({
          ok: false,
          error: scanRpcRefusal(m),
        });
    expect(t.allowedCalls).toEqual([]);
    expect(t.handled).toEqual([]);
    expect(t.forwarded).toEqual([]);
    const log = t.local();
    expect(log).toHaveLength(MODES.length * CHANGE_VERBS.length);
    for (const [i, e] of log.entries()) {
      const m = CHANGE_VERBS[i % CHANGE_VERBS.length] as string;
      expect(e).toMatchObject({
        kind: 'maintenance',
        decision: 'refused',
        orgId: ORG,
        rule: `maintenance:${KIND_OF[m]}`,
      });
      expect(e.command).toContain(m);
      expect(e.command).toContain('read-only scan');
    }
  });

  it('the refusal names the verb and says it is not available in a read-only scan', () => {
    expect(scanRpcRefusal(MAINTENANCE_RPC.benchmarkStart)).toBe(
      '`maintenance.benchmark.start` is not available in a read-only scan',
    );
  });

  it('a scan request by its kind counts as a scan too', async () => {
    const t = setup(true);
    for (const m of CHANGE_VERBS)
      expect(await t.handler({ mode: 'box', scanKind: 'run_scan' }).rpc({ method: m, params: {} })).toEqual({
        ok: false,
        error: scanRpcRefusal(m),
      });
    expect(t.allowedCalls).toEqual([]);
    expect(t.handled).toEqual([]);
  });

  it('with the permission off, the change verbs get the scan refusal and are logged, the permission still unread', async () => {
    const t = setup(false);
    for (const m of CHANGE_VERBS)
      expect(await t.handler({ mode: 'outside', scan: true }).rpc({ method: m, params: {} })).toEqual({
        ok: false,
        error: scanRpcRefusal(m),
      });
    expect(t.allowedCalls).toEqual([]);
    expect(t.forwarded).toEqual([]);
    expect(t.local()).toHaveLength(CHANGE_VERBS.length);
  });

  it('with a real maintenance service and a valid grant, no benchmark job starts and no folder is restored', async () => {
    const calls: string[] = [];
    const spy =
      (name: string, ret: unknown = { ok: true }) =>
      (..._a: unknown[]) => {
        calls.push(name);
        return ret;
      };
    const service = new MaintenanceService({
      allowed: spy('service.allowed', true) as never,
      log: spy('service.log') as never,
      benchmark: { start: spy('benchmark.start'), status: spy('benchmark.status') } as never,
      points: { find: spy('points.find'), restore: spy('points.restore'), list: () => [] } as never,
      busy: () => null,
      withNoWriter: (fn) => fn(),
      excludeOf: () => [],
      afterRestore: spy('afterRestore') as never,
    });
    const t = setup(true, {
      allowed: (o, m) => service.allowed(o, m),
      handle: (s, m, p) => service.handle(s, m, p),
    });
    const h = t.handler({ mode: 'box', scan: true });
    expect(await h.rpc({ method: MAINTENANCE_RPC.benchmarkStart, params: {} })).toEqual({
      ok: false,
      error: scanRpcRefusal(MAINTENANCE_RPC.benchmarkStart),
    });
    expect(
      await h.rpc({ method: MAINTENANCE_RPC.restore, params: { folder: '/opt/tool', point: 'p1' } }),
    ).toEqual({ ok: false, error: scanRpcRefusal(MAINTENANCE_RPC.restore) });
    expect(calls).toEqual([]);
    expect(t.allowedCalls).toEqual([]);
    expect(t.local()).toHaveLength(2);
  });

  it('with the permission on, benchmark status and restore points still reach the runner', async () => {
    const t = setup(true);
    for (const m of READ_VERBS)
      expect(await t.handler({ mode: 'box', scan: true }).rpc({ method: m, params: {} })).toEqual({
        ok: true,
        result: { handled: m },
      });
    expect(t.handled.map((x) => x.method)).toEqual(READ_VERBS);
    expect(t.allowedCalls).toEqual(READ_VERBS);
    expect(t.local()).toEqual([]);
  });

  it('with the permission off, benchmark status and restore points get the scan refusal as today', async () => {
    const t = setup(false);
    for (const m of READ_VERBS)
      expect(await t.handler({ mode: 'outside', scan: true }).rpc({ method: m, params: {} })).toEqual({
        ok: false,
        error: scanRpcRefusal(m),
      });
    expect(t.handled).toEqual([]);
    expect(t.forwarded).toEqual([]);
    expect(t.local()).toEqual([]);
  });

  it('a shift that is not a scan writes no log line through the dispatch, permission on or off', async () => {
    const on = setup(true);
    const off = setup(false);
    for (const m of VERBS) {
      await on.handler({ mode: 'box' }).rpc({ method: m, params: {} });
      await off.handler({ mode: 'box' }).rpc({ method: m, params: {} });
    }
    expect(on.handled.map((x) => x.method)).toEqual(VERBS);
    expect(on.local()).toEqual([]);
    expect(off.local()).toEqual([]);
  });
});

describe('maintenance dispatch', () => {
  it('with the permission off, the box refuses every verb exactly as today', async () => {
    const t = setup(false);
    for (const m of VERBS)
      expect(await t.handler({ mode: 'box' }).rpc({ method: m, params: {} })).toEqual({
        ok: false,
        error: boxRefusal(m),
      });
    expect(t.handled).toEqual([]);
  });

  it('with the permission off, outside the box every verb goes to the server unchanged', async () => {
    const t = setup(false);
    for (const m of VERBS)
      expect(await t.handler({ mode: 'outside' }).rpc({ method: m, params: {} })).toEqual({
        ok: true,
        result: { server: m },
      });
    expect(t.forwarded).toEqual(VERBS);
    expect(t.handled).toEqual([]);
  });

  it('with the permission on, a DevOps shift of that organization reaches the runner, in the box too', async () => {
    const t = setup(true);
    for (const m of VERBS)
      expect(await t.handler({ mode: 'box' }).rpc({ method: m, params: {} })).toEqual({
        ok: true,
        result: { handled: m },
      });
    expect(t.handled[0]).toEqual({ method: VERBS[0], orgId: ORG, requestId: 'req-1' });
    expect(t.forwarded).toEqual([]);
  });

  it("passes the shift's request folder to the runner side (the benchmark output is copied there)", async () => {
    const t = setup(true);
    const method = MAINTENANCE_RPC.benchmarkStart;
    await t.handler({ mode: 'box', sandboxRoot: '/sb' }).rpc({ method, params: {} });
    await t.handler({ mode: 'box' }).rpc({ method, params: {} });
    expect(t.requestDirs).toEqual([join('/sb', 'devops', 'req-1'), null]);
  });

  it("passes the card repository's working branch to the runner side, and null when the server sent none", async () => {
    const t = setup(true);
    const method = MAINTENANCE_RPC.benchmarkStart;
    await t.handler({ mode: 'box', workingBranch: 'development' }).rpc({ method, params: {} });
    await t.handler({ mode: 'box' }).rpc({ method, params: {} });
    expect(t.workingBranches).toEqual(['development', null]);
  });

  it('another organization, or a shift that is not DevOps, takes today path', async () => {
    const t = setup(true);
    expect(
      await t
        .handler({ mode: 'box', orgId: OTHER })
        .rpc({ method: MAINTENANCE_RPC.benchmarkStart, params: {} }),
    ).toEqual({ ok: false, error: boxRefusal(MAINTENANCE_RPC.benchmarkStart) });
    await t.handler({ kind: 'card', isDevops: false }).rpc({ method: MAINTENANCE_RPC.restore, params: {} });
    expect(t.handled).toEqual([]);
    expect(t.forwarded).toEqual([MAINTENANCE_RPC.restore]);
  });

  it('switching off between two calls sends the second the today path', async () => {
    const t = setup(true);
    const h = t.handler({ mode: 'box' });
    expect((await h.rpc({ method: MAINTENANCE_RPC.restoreList, params: {} })).ok).toBe(true);
    t.state.on = false;
    expect(await h.rpc({ method: MAINTENANCE_RPC.restoreList, params: {} })).toEqual({
      ok: false,
      error: boxRefusal(MAINTENANCE_RPC.restoreList),
    });
  });

  it('the note section names both verbs and the organization', () => {
    const s = maintenanceNoteSection('Acme');
    expect(s).toContain('# Maintenance permission on this computer');
    expect(s).toContain('for Acme only');
    expect(s).toContain('aom maintenance benchmark');
    expect(s).toContain('aom maintenance restore --folder');
  });
});
