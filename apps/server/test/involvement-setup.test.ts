import { randomUUID } from 'node:crypto';
import { NEW_ORG_INVOLVEMENT, streamId } from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { applyComputerInvolvementChoice, chooseFirstInvolvement } from '../src/ceo/involvement-setup.ts';
import { ceoProvisionEvents } from '../src/ceo/provision.ts';
import { loadCeo } from '../src/ceo/state.ts';
import { orgScope, userActor } from '../src/commands/common.ts';
import { setupOffersFor } from '../src/commands/setup-offers.ts';
import { getSetupChecklist } from '../src/queries/setup-checklist.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { createWorld, ok, type World } from './helpers/world.ts';

/** The Owner's first answer to "How involved do you want to be?" (GWP-418): once, only while nobody has chosen. */
let w: World;
let org: string;

const owner = (method: string, url: string, body?: unknown) =>
  w.t.req(method, url, { cookie: w.owner.cookie, body });
const stored = async () => (await ok<any>(owner('GET', '/api/ceo/policy'))).policy.involvement;
const versions = async () =>
  (await q(`SELECT payload FROM events WHERE type='CeoPolicyChanged' AND payload->>'orgId'=$1`, [org]))
    .length;

beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false' } });
  org = (
    await q(`SELECT id FROM organizations WHERE owner_user_id=$1 ORDER BY created_at LIMIT 1`, [w.owner.id])
  )[0]?.id as string;
});
afterAll(async () => {
  await w.t.close();
  await closeAdminPool();
});

/** Put the organization in the state a new one starts in (Check-ins, nobody has chosen), or without a block. */
async function freshOrg(block: 'new' | 'none' = 'new') {
  const ceo = await loadCeo(w.t.app.ctx.pool, org);
  if (!ceo) {
    await w.t.app.ctx.store.append(
      await ceoProvisionEvents(w.t.app.ctx.pool, w.t.app.ctx, org, w.owner.id, { newOrg: true }),
    );
  }
  const cur = (await loadCeo(w.t.app.ctx.pool, org))!;
  const { involvement: _drop, ...rest } = cur.policy;
  const policy =
    block === 'new'
      ? { ...rest, involvement: { ...NEW_ORG_INVOLVEMENT, chosen: false }, version: cur.policyVersion + 1 }
      : { ...rest, version: cur.policyVersion + 1 };
  await w.t.app.ctx.store.append([
    {
      streamId: streamId.ceo(org),
      event: {
        type: 'CeoPolicyChanged',
        payload: {
          orgId: org,
          version: cur.policyVersion + 1,
          previousVersion: cur.policyVersion,
          policy,
          by: w.owner.id,
        },
      },
      actor: userActor(w.owner.id),
      scope: orgScope(org),
    },
  ]);
}

describe('chooseFirstInvolvement', () => {
  it('a new organization is on Check-ins and nobody has chosen', async () => {
    await freshOrg();
    // The provisioning of a new organization writes this block.
    const prov = await ceoProvisionEvents(w.t.app.ctx.pool, w.t.app.ctx, randomUUID(), w.owner.id, {
      newOrg: true,
    });
    expect(JSON.stringify(prov)).toContain('"chosen":false');
    const inv = await stored();
    expect(inv.level).toBe('check_ins');
    expect(inv.chosen).toBe(false);
  });

  it('Hands-off stores the preset once, records the loosening as confirmed, and a second answer changes nothing', async () => {
    const before = await versions();
    const first = await ok<any>(owner('POST', '/api/ceo/involvement/first', { level: 'hands_off' }));
    expect(first).toEqual({ applied: true, level: 'hands_off' });
    const inv = await stored();
    expect(inv.level).toBe('hands_off');
    expect(inv.chosen).toBe(true);
    expect(inv.kinds.release_production).toBe('owner');
    expect(await versions()).toBe(before + 1);
    const event = (
      await q(
        `SELECT payload FROM events WHERE type='CeoPolicyChanged' AND payload->>'orgId'=$1 ORDER BY seq DESC LIMIT 1`,
        [org],
      )
    )[0]!.payload;
    expect(event.note).toBe('chosen during setup');
    expect(event.confirmedInvolvement).toContain('level:hands_off');
    const again = await ok<any>(owner('POST', '/api/ceo/involvement/first', { level: 'hands_on' }));
    expect(again).toEqual({ applied: false, level: 'hands_off' });
    expect((await stored()).level).toBe('hands_off');
    expect(await versions()).toBe(before + 1);
  });

  it.each([
    ['check_ins', 'check_ins'],
    ['hands_on', 'hands_on'],
  ])('answer %s stores that level', async (level, expected) => {
    await freshOrg();
    const res = await ok<any>(owner('POST', '/api/ceo/involvement/first', { level }));
    expect(res).toEqual({ applied: true, level: expected });
    expect((await stored()).level).toBe(expected);
  });

  it('a kinds override is kept and marked as set by hand', async () => {
    await freshOrg();
    await ok(owner('POST', '/api/ceo/involvement/first', { level: 'check_ins', kinds: { hiring: 'ada' } }));
    const inv = await stored();
    expect(inv.kinds.hiring).toBe('ada');
    expect(inv.handSet).toEqual(['hiring']);
  });

  it('release to production cannot go to Ada', async () => {
    await freshOrg();
    const res = await owner('POST', '/api/ceo/involvement/first', {
      level: 'hands_off',
      kinds: { release_production: 'ada' },
    });
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toContain('release_production_owner_only');
    expect((await stored()).chosen).toBe(false);
  });

  it('an organization without an involvement block (created before levels) is never asked or changed', async () => {
    await freshOrg('none');
    const before = await versions();
    const res = await chooseFirstInvolvement(w.t.app.ctx, w.owner.id, org, { level: 'hands_off' });
    expect(res.applied).toBe(false);
    expect(res.level).toBe('hands_on');
    expect(await versions()).toBe(before);
  });

  it('only the Owner may answer', async () => {
    await expect(
      chooseFirstInvolvement(w.t.app.ctx, randomUUID(), org, { level: 'hands_off' }),
    ).rejects.toMatchObject({ status: 403 });
  });
});

describe("an answer relayed by the Owner's computer (desktop app, terminal installer)", () => {
  const offer = async () =>
    (await setupOffersFor(w.t.app.ctx.pool, w.workstationId)).orgs.find((o) => o.orgId === org);

  it('the offer asks while nobody has chosen, and stops asking after the answer', async () => {
    await freshOrg();
    expect((await offer())?.involvement).toEqual({ level: 'check_ins', ask: true });
    const r = await applyComputerInvolvementChoice(w.t.app.ctx, w.workstationId, {
      orgId: org,
      level: 'hands_off',
    });
    expect(r).toEqual({ applied: true, level: 'hands_off' });
    expect((await offer())?.involvement).toEqual({ level: 'hands_off', ask: false });
    expect((await stored()).level).toBe('hands_off');
  });

  it('each level is stored as chosen, and a second answer changes nothing', async () => {
    for (const level of ['check_ins', 'hands_on', 'hands_off'] as const) {
      await freshOrg();
      const r = await applyComputerInvolvementChoice(w.t.app.ctx, w.workstationId, { orgId: org, level });
      expect(r).toEqual({ applied: true, level });
      const n = await versions();
      const again = await applyComputerInvolvementChoice(w.t.app.ctx, w.workstationId, {
        orgId: org,
        level: level === 'hands_on' ? 'hands_off' : 'hands_on',
      });
      expect(again).toEqual({ applied: false, level });
      expect(await versions()).toBe(n);
    }
  });

  it('an organization that already chose, or has no block, is not asked', async () => {
    await freshOrg('none');
    expect((await offer())?.involvement).toEqual({ level: 'hands_on', ask: false });
    const r = await applyComputerInvolvementChoice(w.t.app.ctx, w.workstationId, {
      orgId: org,
      level: 'hands_off',
    });
    expect(r).toEqual({ applied: false, level: 'hands_on' });
  });

  it('a computer that does not serve the organization, or a simulated one, changes nothing', async () => {
    await freshOrg();
    const n = await versions();
    expect(
      (
        await applyComputerInvolvementChoice(w.t.app.ctx, w.workstationId, {
          orgId: randomUUID(),
          level: 'hands_off',
        })
      ).applied,
    ).toBe(false);
    await q(`UPDATE workstations SET simulation_org_id=$2 WHERE id=$1`, [w.workstationId, org]);
    try {
      const r = await applyComputerInvolvementChoice(w.t.app.ctx, w.workstationId, {
        orgId: org,
        level: 'hands_off',
      });
      expect(r).toEqual({ applied: false, level: 'check_ins' });
    } finally {
      await q(`UPDATE workstations SET simulation_org_id=NULL WHERE id=$1`, [w.workstationId]);
    }
    expect(await versions()).toBe(n);
  });

  it('release to production cannot go to Ada through the relay', async () => {
    await freshOrg();
    const r = await applyComputerInvolvementChoice(w.t.app.ctx, w.workstationId, {
      orgId: org,
      level: 'hands_off',
      kinds: { release_production: 'ada' },
    });
    expect(r.applied).toBe(false);
    expect((await stored()).chosen).toBe(false);
  });
});

describe('the setup hub step', () => {
  it('is todo until a level is chosen, then done with the level; absent for non-owners', async () => {
    await freshOrg();
    const todo = (await getSetupChecklist(w.t.app.ctx, w.owner.id, org, 'owner'))!.hub!.steps.find(
      (s) => s.id === 'involvement',
    );
    expect(todo?.state).toBe('todo');
    expect(todo?.optional).toBe(true);
    const admin = (await getSetupChecklist(w.t.app.ctx, w.owner.id, org, 'admin'))!.hub!.steps;
    expect(admin.find((s) => s.id === 'involvement')).toBeUndefined();
    await ok(owner('POST', '/api/ceo/involvement/first', { level: 'hands_off' }));
    const done = (await getSetupChecklist(w.t.app.ctx, w.owner.id, org, 'owner'))!.hub!.steps.find(
      (s) => s.id === 'involvement',
    );
    expect(done?.state).toBe('done');
    expect(done?.values.involvementLevel).toBe('hands_off');
  });
});
