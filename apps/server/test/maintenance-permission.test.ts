import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { applyDevopsAudit } from '../src/commands/runner-telemetry.ts';
import type { Tx } from '../src/db/tx.ts';
import { createTestApp, type TestApp, uniqueEmail } from './helpers/app.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { ok, pairWorkstation } from './helpers/world.ts';

/**
 * The maintenance permission on a computer, as the server sees it: the runner's switch entries land in the computer's
 * and (only when the computer serves it) the organization's DevOps log; the organization's Owner reads the state per
 * computer, read-only.
 */

let t: TestApp;
beforeAll(async () => {
  t = await createTestApp();
});
afterAll(async () => {
  await t.close();
  await closeAdminPool();
});

const as = (cookie: string, method: string, url: string, body?: unknown, org?: string) =>
  t.req(method, url, { cookie, body, ...(org ? { headers: { 'x-aom-org': org } } : {}) });

const entry = (orgId: string, command: string) => ({
  at: new Date().toISOString(),
  sessionRef: 'maintenance',
  kind: 'maintenance' as const,
  orgId,
  decision: 'allowed' as const,
  rule: 'maintenance.on',
  command,
});

describe('maintenance permission: log entries and the per-computer state', () => {
  let owner: { id: string; email: string; cookie: string };
  let other: { id: string; email: string; cookie: string };
  let ws: string;
  let ws2: string;

  beforeAll(async () => {
    owner = await t.userSession(uniqueEmail('mnt-owner'));
    other = await t.userSession(uniqueEmail('mnt-other'));
    ws = (await pairWorkstation(t, owner, 'Maint box')).workstationId;
    ws2 = (await pairWorkstation(t, other, 'Other box')).workstationId;
    // both computers serve the owner's organization; neither serves the other one's
    for (const w of [ws, ws2])
      await q(
        `INSERT INTO workstation_org_serving (workstation_id, org_id, serving, set_at) VALUES ($1,$2,true,now())
         ON CONFLICT (workstation_id, org_id) DO UPDATE SET serving=true`,
        [w, owner.id],
      );
    await q(`DELETE FROM workstation_org_serving WHERE workstation_id=$1 AND org_id=$2`, [ws, other.id]);
    const tx = t.app.ctx.pool as unknown as Tx;
    await applyDevopsAudit(tx, { id: ws, userId: owner.id }, {
      type: 'devops.audit',
      entries: [
        entry(owner.id, 'Maintenance permission switched on (in Settings, with the approval passkey)'),
        entry(other.id, 'Maintenance permission switched on for a foreign organization'),
      ],
    } as never);
    await q(`UPDATE workstations SET safety_state=$2::jsonb WHERE id=$1`, [
      ws,
      JSON.stringify({ maintenance: { [owner.id]: true } }),
    ]);
    await q(`UPDATE workstations SET safety_state=NULL WHERE id=$1`, [ws2]);
  });

  it('stores the organization only when the computer serves it', async () => {
    const r = await q(
      `SELECT org_id, command FROM devops_audit WHERE workstation_id=$1 AND kind='maintenance' ORDER BY command`,
      [ws],
    );
    const byCommand = Object.fromEntries(r.map((x: any) => [x.command, x.org_id]));
    expect(byCommand['Maintenance permission switched on (in Settings, with the approval passkey)']).toBe(
      owner.id,
    );
    expect(byCommand['Maintenance permission switched on for a foreign organization']).toBeNull();
  });

  it("the computer's own log shows both entries to its owner", async () => {
    const r = await ok<any>(as(owner.cookie, 'GET', `/api/workstations/${ws}/devops-audit`));
    const m = r.entries.filter((e: any) => e.kind === 'maintenance');
    expect(m).toHaveLength(2);
    expect(m.find((e: any) => e.orgId === owner.id)).toBeDefined();
  });

  it("the organization's log has its own maintenance rows and never another organization's", async () => {
    const mine = await ok<any>(as(owner.cookie, 'GET', '/api/org/devops-audit', undefined, owner.id));
    expect(mine.entries.map((e: any) => e.command)).toEqual([
      'Maintenance permission switched on (in Settings, with the approval passkey)',
    ]);
    const theirs = await ok<any>(as(other.cookie, 'GET', '/api/org/devops-audit', undefined, other.id));
    expect(JSON.stringify(theirs)).not.toContain('Maintenance permission');
  });

  it('GET /api/org/maintenance: per serving computer, read-only, for the Owner only', async () => {
    const r = await ok<any>(as(owner.cookie, 'GET', '/api/org/maintenance', undefined, owner.id));
    const byId = Object.fromEntries(r.computers.map((c: any) => [c.workstationId, c]));
    expect(byId[ws]).toMatchObject({ name: 'Maint box', on: true, ownedByMe: true });
    expect(byId[ws2]).toMatchObject({ name: 'Other box', on: null, ownedByMe: false });
    // the other organization sees only the computer serving it, never the owner's
    const theirs = (await ok<any>(as(other.cookie, 'GET', '/api/org/maintenance', undefined, other.id)))
      .computers;
    expect(theirs.map((c: any) => c.workstationId)).toEqual([ws2]);
    // an Admin gets 404; there is no write route
    await t.addOrgMember(owner.id, other.id, 'admin');
    expect((await as(other.cookie, 'GET', '/api/org/maintenance', undefined, owner.id)).status).toBe(404);
    for (const method of ['PUT', 'POST', 'PATCH', 'DELETE'])
      expect((await as(owner.cookie, method, '/api/org/maintenance', { on: true }, owner.id)).status).toBe(
        404,
      );
  });
});
