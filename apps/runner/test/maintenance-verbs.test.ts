import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MAINTENANCE_CI_OFF, MAINTENANCE_CONTAINERS_OFF } from '../src/devops/maintenance-actions.ts';
import { scanRpcRefusal } from '../src/devops/requests.ts';
import { KIND_OF, MAINTENANCE_RPC } from '../src/maintenance/rpc.ts';
import { ShiftSupervisor } from '../src/shifts/supervisor.ts';

const ORG = '11111111-1111-4111-8111-111111111111';

type Sent = Array<{ type: string; body: unknown }>;
type Rpc = Array<{ method: string; params: Record<string, unknown> }>;

/** The supervisor's maintenance verbs with only the deps they read (no shift is started). */
function harness(o: { allowed?: boolean; noDeps?: boolean; serverTakes?: boolean; rpcOk?: boolean } = {}) {
  const logs = mkdtempSync(join(tmpdir(), 'maint-'));
  const sent: Sent = [];
  const rpcs: Rpc = [];
  const deps: Record<string, unknown> = {
    paths: { logs },
    transport: { send: (type: string, body: unknown) => sent.push({ type, body }) },
    rpc: async (_shift: string, method: string, params: Record<string, unknown>) => {
      rpcs.push({ method, params });
      return o.rpcOk === false
        ? { ok: false, error: 'not found' }
        : { ok: true, result: { message: 'CI re-run of GWP test at abc1234: started' } };
    },
    serverTakesMaintenance: () => o.serverTakes !== false,
  };
  if (!o.noDeps) {
    deps.maintenanceAllowed = (org: string, kind: string) => o.allowed === true && org === ORG && !!kind;
    deps.maintenanceRefusal = () =>
      o.allowed ? null : 'the maintenance permission is off for this organization on this computer';
  }
  const sup = Object.create(ShiftSupervisor.prototype) as Record<string, any>;
  sup.deps = deps;
  const shift = (kind = 'devops', isDevops = true, orgId: string | null = ORG) => ({
    msg: { kind, shiftId: 'shift-1', ...(orgId ? { orgId } : {}), agent: { isDevops } },
  });
  const local = () => {
    try {
      return readFileSync(join(logs, 'devops-audit.jsonl'), 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l));
    } catch {
      return [];
    }
  };
  return { sup, sent, rpcs, shift, local };
}

describe('aom maintenance ci-rerun', () => {
  it('with the permission off is refused before anything goes to the server, and the refusal is logged', async () => {
    const h = harness({ allowed: false });
    const r = await h.sup.maintenanceCiRerunRpc(h.shift(), { env: 'test', project: 'GWP' });
    expect(r).toEqual({ ok: false, error: MAINTENANCE_CI_OFF });
    expect(h.rpcs).toEqual([]);
    expect(h.local()).toEqual([
      expect.objectContaining({
        kind: 'maintenance',
        orgId: ORG,
        decision: 'refused',
        rule: 'maintenance:ci.rerun',
      }),
    ]);
    expect(h.sent).toEqual([
      { type: 'devops.audit', body: { entries: [expect.objectContaining({ decision: 'refused' })] } },
    ]);
  });

  it('without the permission check wired (older setup, test doubles) counts as off', async () => {
    const h = harness({ noDeps: true });
    const r = await h.sup.maintenanceCiRerunRpc(h.shift(), { env: 'test' });
    expect(r.ok).toBe(false);
    expect(h.rpcs).toEqual([]);
  });

  it("with the permission on asks the server for the shift's own organization and keeps a local line", async () => {
    const h = harness({ allowed: true });
    const r = await h.sup.maintenanceCiRerunRpc(h.shift(), { env: 'test', project: 'GWP' });
    expect(r.ok).toBe(true);
    expect(h.rpcs).toEqual([
      { method: 'maintenance.ci_rerun', params: { target: 'env', env: 'test', project: 'GWP' } },
    ]);
    expect(h.local()).toEqual([
      expect.objectContaining({ decision: 'allowed', rule: 'maintenance:ci.rerun', orgId: ORG }),
    ]);
    // the server writes its own entry of the request: the runner does not send a second one
    expect(h.sent).toEqual([]);
  });

  it('only a DevOps request shift may use it', async () => {
    const h = harness({ allowed: true });
    expect((await h.sup.maintenanceCiRerunRpc(h.shift('card', false), { env: 'test' })).ok).toBe(false);
    expect((await h.sup.maintenanceCiRerunRpc(h.shift('devops', true, null), { env: 'test' })).ok).toBe(
      false,
    );
    expect(h.rpcs).toEqual([]);
  });
});

describe('aom maintenance containers', () => {
  it('with the permission off removes nothing and says so in plain words', async () => {
    const h = harness({ allowed: false });
    h.sup.deps.dockerGate = () => {
      throw new Error('must not be reached');
    };
    const r = await h.sup.maintenanceContainersRpc(h.shift(), {});
    expect(r).toEqual({ ok: false, error: MAINTENANCE_CONTAINERS_OFF });
    // nothing asked of the server (no container scope), so nothing can be removed
    expect(h.rpcs).toEqual([]);
    expect(h.local()).toEqual([
      expect.objectContaining({ decision: 'refused', rule: 'maintenance:test.container.cleanup' }),
    ]);
  });

  it('with the permission on and no Docker here reports why and removes nothing', async () => {
    const h = harness({ allowed: true });
    h.sup.deps.dockerGate = () => null;
    h.sup.deps.dockerUnavailable = () => 'Docker is off on this computer';
    const r = await h.sup.maintenanceContainersRpc(h.shift(), {});
    expect(r.ok).toBe(true);
    expect(r.result).toMatchObject({ removed: [], refused: 'Docker is off on this computer' });
  });
});

describe('a change verb asked by a read-only scan', () => {
  const START = MAINTENANCE_RPC.benchmarkStart;
  /** The permission must not be read: any read throws. */
  const noGrantRead = (h: ReturnType<typeof harness>) => {
    h.sup.deps.maintenanceAllowed = () => {
      throw new Error('the permission was read');
    };
    h.sup.deps.maintenanceRefusal = () => {
      throw new Error('the permission was read');
    };
  };

  it('is refused, logged locally and sent to a server that stores maintenance entries, without reading the permission', () => {
    const h = harness({ allowed: true, serverTakes: true });
    noGrantRead(h);
    const r = h.sup.refuseMaintenanceInScan(h.shift(), START);
    expect(r).toEqual({ ok: false, error: scanRpcRefusal(START) });
    expect(r.error).toContain(START);
    expect(r.error).toContain('read-only scan');
    const entry = expect.objectContaining({
      kind: 'maintenance',
      orgId: ORG,
      decision: 'refused',
      rule: `maintenance:${KIND_OF[START]}`,
      command: expect.stringContaining('read-only scan'),
    });
    expect(h.local()).toEqual([entry]);
    expect(h.sent).toEqual([{ type: 'devops.audit', body: { entries: [entry] } }]);
    expect(h.rpcs).toEqual([]);
  });

  it('keeps only the local line when the server does not store maintenance entries', () => {
    const h = harness({ allowed: true, serverTakes: false });
    noGrantRead(h);
    const r = h.sup.refuseMaintenanceInScan(h.shift(), MAINTENANCE_RPC.restore);
    expect(r).toEqual({ ok: false, error: scanRpcRefusal(MAINTENANCE_RPC.restore) });
    expect(h.local()).toEqual([
      expect.objectContaining({
        decision: 'refused',
        rule: `maintenance:${KIND_OF[MAINTENANCE_RPC.restore]}`,
      }),
    ]);
    expect(h.sent).toEqual([]);
  });

  it('without an organization refuses and writes no line', () => {
    const h = harness({ allowed: true });
    noGrantRead(h);
    expect(h.sup.refuseMaintenanceInScan(h.shift('devops', true, null), START)).toEqual({
      ok: false,
      error: scanRpcRefusal(START),
    });
    expect(h.local()).toEqual([]);
    expect(h.sent).toEqual([]);
  });
});

describe('recordMaintenance', () => {
  it('writes the local DevOps log, and sends the entry only to a server that stores maintenance entries', () => {
    const h = harness({ serverTakes: false });
    h.sup.recordMaintenance({
      orgId: ORG,
      kind: 'test.container.cleanup',
      sessionRef: 'shift-1',
      decision: 'allowed',
      command: 'removed leftover test container a (i, 3 days old)',
    });
    expect(h.local()).toHaveLength(1);
    expect(h.sent).toEqual([]);
    const on = harness({ serverTakes: true });
    on.sup.recordMaintenance({
      orgId: ORG,
      kind: 'test.container.cleanup',
      sessionRef: 'shift-1',
      decision: 'allowed',
      command: 'removed leftover test container a (i, 3 days old)',
    });
    expect(on.sent).toEqual([
      {
        type: 'devops.audit',
        body: {
          entries: [
            expect.objectContaining({
              kind: 'maintenance',
              orgId: ORG,
              rule: 'maintenance:test.container.cleanup',
              command: 'removed leftover test container a (i, 3 days old)',
            }),
          ],
        },
      },
    ]);
  });
});
