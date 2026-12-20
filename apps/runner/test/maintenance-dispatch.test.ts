import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { boxRefusal } from '../src/devops/requests.ts';
import type { ShiftIpcHandler } from '../src/ipc/server.ts';
import { IpcServer } from '../src/ipc/server.ts';
import { MAINTENANCE_RPC } from '../src/maintenance/rpc.ts';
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

function setup(on: boolean) {
  const paths = runnerPaths(tmp());
  mkdirSync(paths.logs, { recursive: true });
  const state = { on };
  const handled: Array<{ method: string; orgId: string; requestId: string }> = [];
  const requestDirs: Array<string | null | undefined> = [];
  const forwarded: string[] = [];
  const sup = new ShiftSupervisor({
    paths,
    adapters: new Map(),
    ipc: new IpcServer(),
    maintenance: {
      allowed: (orgId: string) => state.on && orgId === ORG,
      handle: async (s: { orgId: string; requestId: string; requestDir?: string | null }, method: string) => {
        handled.push({ method, orgId: s.orgId, requestId: s.requestId });
        requestDirs.push(s.requestDir);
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
  }): ShiftIpcHandler =>
    (sup as unknown as { handlerFor(s: unknown): ShiftIpcHandler }).handlerFor({
      ...(o.sandboxRoot ? { sandbox: { root: o.sandboxRoot } } : {}),
      msg: {
        shiftId: SHIFT,
        kind: o.kind ?? 'devops',
        orgId: o.orgId ?? ORG,
        agent: { agentId: AGENT, isDevops: o.isDevops ?? true, roleKey: 'devops', permissions: {} },
        brief: {},
        devops: { requestId: 'req-1', card: { ref: 'GWP-1', title: 't' } },
      },
      devopsMode: o.mode,
    });
  return { state, handled, requestDirs, forwarded, handler };
}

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
