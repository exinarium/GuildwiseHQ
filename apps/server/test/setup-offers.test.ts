import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setupOffersFor } from '../src/commands/setup-offers.ts';
import { ceoName } from '../src/push/ceo-name.ts';
import { appoint } from './helpers/ceo.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { createWorld, ok, type World } from './helpers/world.ts';

/**
 * easy-runner-setup: the pair response and every `welcome` carry `setupOffers`, the names the installer's one screen
 * shows (organisations, the user's role, the DevOps helper hired for this workstation, the repositories). Never a grant.
 */
let w: World;
beforeAll(async () => {
  w = await createWorld();
});
afterAll(async () => {
  await w.t.close();
  await closeAdminPool();
});

describe('setup offers', () => {
  it('the pair response carries organisation, role and DevOps helper names, and the repositories', async () => {
    const { t, owner } = w;
    const { code } = await ok<{ code: string }>(
      t.req('POST', '/api/workstations/pairing-codes', { cookie: owner.cookie }),
      201,
    );
    const r = await ok<{
      workstationId: string;
      setupOffers: {
        orgs: Array<{
          orgId: string;
          orgName: string;
          role: string;
          devopsAgentId?: string;
          devopsAgentName?: string;
        }>;
        repos: Array<{ name: string }>;
      };
    }>(
      t.req('POST', '/api/runner/pair', {
        body: { code, name: 'Second', platform: 'linux', hostname: 'h2', runnerVersion: '1.10.0' },
      }),
    );
    expect(r.setupOffers.orgs).toHaveLength(1);
    const o = r.setupOffers.orgs[0] as (typeof r.setupOffers.orgs)[number];
    const org = await q(
      'SELECT o.id, o.name FROM organizations o JOIN projects p ON p.org_id = o.id WHERE p.id=$1',
      [w.projectId],
    );
    expect(o).toMatchObject({ orgId: org[0]!.id, orgName: org[0]!.name, role: 'Owner' });
    const agent = await q('SELECT id, name FROM agents WHERE workstation_id=$1 AND is_devops AND status=$2', [
      r.workstationId,
      'active',
    ]);
    expect(o.devopsAgentId).toBe(agent[0]!.id);
    expect(o.devopsAgentName).toBe(agent[0]!.name);
    expect(r.setupOffers.repos.map((x) => x.name)).toContain('toy');
  });

  it('welcome refreshes them', async () => {
    const r = await w.connectRunner();
    try {
      const welcome = (await r.waitFor('welcome')) as unknown as {
        setupOffers: { orgs: Array<{ role: string; devopsAgentName?: string }>; repos: unknown[] };
      };
      expect(welcome.setupOffers.orgs[0]?.role).toBe('Owner');
      expect(welcome.setupOffers.orgs[0]?.devopsAgentName).toEqual(expect.any(String));
      expect(welcome.setupOffers.repos.length).toBeGreaterThan(0);
    } finally {
      r.close();
    }
  });
});

describe("setup offers: the CEO's name", () => {
  const orgId = async () =>
    (
      await q(`SELECT id FROM organizations WHERE owner_user_id=$1 ORDER BY created_at LIMIT 1`, [w.owner.id])
    )[0]!.id as string;
  const offered = async () => {
    const org = await orgId();
    return (await setupOffersFor(w.t.app.ctx.pool, w.workstationId)).orgs.find((o) => o.orgId === org);
  };
  const welcomeOffer = async () => {
    const org = await orgId();
    const r = await w.connectRunner();
    try {
      const welcome = (await r.waitFor('welcome')) as unknown as {
        setupOffers: { orgs: Array<{ orgId: string; ceoName?: string }> };
      };
      return welcome.setupOffers.orgs.find((o) => o.orgId === org);
    } finally {
      r.close();
    }
  };

  it('carries the name the organization gave its CEO, the same as ceoName()', async () => {
    await appoint(w, 'Max');
    expect((await offered())?.ceoName).toBe('Max');
    expect((await offered())?.ceoName).toBe(await ceoName(w.t.app.ctx.pool, await orgId()));
    expect((await welcomeOffer())?.ceoName).toBe('Max');
  });

  it('the pair response carries it too', async () => {
    await appoint(w, 'Max');
    const { code } = await ok<{ code: string }>(
      w.t.req('POST', '/api/workstations/pairing-codes', { cookie: w.owner.cookie }),
      201,
    );
    const r = await ok<{ setupOffers: { orgs: Array<{ ceoName?: string }> } }>(
      w.t.req('POST', '/api/runner/pair', {
        body: { code, name: 'Third', platform: 'linux', hostname: 'h3', runnerVersion: '1.10.0' },
      }),
    );
    expect(r.setupOffers.orgs.map((o) => o.ceoName)).toEqual(['Max']);
  });

  it('a rename reaches the computer on the next welcome, without pairing again', async () => {
    await appoint(w, 'Max');
    await q(`UPDATE agents SET name='Rex' WHERE org_id=$1 AND role_key='ceo'`, [await orgId()]);
    expect((await welcomeOffer())?.ceoName).toBe('Rex');
  });

  it('is left out when the CEO is called Ada, has no name or there is no CEO', async () => {
    await appoint(w, 'Ada');
    const a = await offered();
    expect(a).toBeDefined();
    expect(a).not.toHaveProperty('ceoName');
    expect(await welcomeOffer()).not.toHaveProperty('ceoName');
    await q(`UPDATE agents SET name='   ' WHERE org_id=$1 AND role_key='ceo'`, [await orgId()]);
    expect(await offered()).not.toHaveProperty('ceoName');
    await q(`UPDATE ceo_settings SET agent_id=NULL WHERE org_id=$1`, [await orgId()]);
    expect(await offered()).not.toHaveProperty('ceoName');
  });

  it('a name that would not pass the wire schema is left out, the offer stays', async () => {
    await appoint(w, 'Max');
    await q(`UPDATE agents SET name=$2 WHERE org_id=$1 AND role_key='ceo'`, [await orgId(), 'Max\u001b[31m']);
    const o = await offered();
    expect(o?.orgName).toEqual(expect.any(String));
    expect(o).not.toHaveProperty('ceoName');
  });
});
