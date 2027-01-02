import { ORG_FACTS_CAPABILITY, OrgFactsWireSchema, streamId } from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ceoProvisionEvents } from '../src/ceo/provision.ts';
import { loadCeo } from '../src/ceo/state.ts';
import { orgScope, userActor } from '../src/commands/common.ts';
import { ceoName } from '../src/push/ceo-name.ts';
import { orgFactsFor } from '../src/runner-gateway/org-facts.ts';
import { uniqueEmail } from './helpers/app.ts';
import { appoint } from './helpers/ceo.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { FakeRunner } from './helpers/fake-runner.ts';
import { createWorld, MOCK_RUNTIME, ok, pairWorkstation, type World } from './helpers/world.ts';

/**
 * org.facts: the hello values (organisation name, role, DevOps helper, involvement level, CEO name) are pushed to every
 * computer that serves the organisation when one of them changes; queued while away, latest wins, capable runners only.
 */
let w: World;
let other: { workstationId: string; runnerToken: string };
let orgId: string;
const open: FakeRunner[] = [];

beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false' } });
  const stranger = await w.t.userSession(uniqueEmail('stranger'));
  other = await pairWorkstation(w.t, stranger, 'Elsewhere');
  orgId = (await q('SELECT org_id FROM projects WHERE id=$1', [w.projectId]))[0]?.org_id as string;
  await appoint(w, 'Ada');
});
afterAll(async () => {
  for (const r of open) r.close();
  await w.t.close();
  await closeAdminPool();
});

const connect = async (
  world: { runnerToken: string } = w,
  capabilities: string[] = [ORG_FACTS_CAPABILITY],
) => {
  const r = await FakeRunner.connect(w.baseUrl, world.runnerToken);
  r.hello({ runtimes: MOCK_RUNTIME, capabilities });
  await r.waitFor('welcome');
  open.push(r);
  return r;
};
const settle = async (r: FakeRunner) => {
  await r.barrier();
  await w.t.app.ctx.notifier.flush();
  await r.barrier();
};
const commands = (r: FakeRunner) => r.of('command').filter((c) => c.command === 'org.facts');
const rowsOf = (world: { workstationId: string }) =>
  q(
    `SELECT status, payload FROM runner_commands WHERE workstation_id=$1 AND type='org.facts' ORDER BY created_at`,
    [world.workstationId],
  ) as unknown as Promise<Array<{ status: string; payload: { orgs: Array<Record<string, unknown>> } }>>;
const mine = (p: { orgs: Array<Record<string, unknown>> }) => p.orgs.find((o) => o.orgId === orgId)!;
const owner = (method: string, url: string, body?: unknown) =>
  w.t.req(method, url, { cookie: w.owner.cookie, body });
const rename = (name: string) => owner('PUT', '/api/ceo/name', { name });
const lastPayload = (r: FakeRunner) =>
  commands(r).at(-1)!.payload as { orgs: Array<Record<string, unknown>> };

describe('org.facts pushed to connected runners', () => {
  it('a renamed CEO reaches a capable runner of the organization, not one of another organization', async () => {
    const r = await connect(w);
    const o = await connect(other);
    await ok(rename('  Max  '));
    await settle(r);
    await settle(o);
    expect(commands(r)).toHaveLength(1);
    expect(mine(lastPayload(r))).toMatchObject({ ceoName: 'Max' });
    expect(commands(o)).toHaveLength(0);
    expect(await rowsOf(other)).toHaveLength(0);
    r.close();
  });

  it('a renamed organization reaches the runner', async () => {
    const r = await connect(w);
    await ok(owner('PATCH', '/api/org', { name: 'Renamed Org' }));
    await settle(r);
    const cmd = await r.waitFor(
      'command',
      (c) => c.command === 'org.facts' && JSON.stringify(c.payload).includes('Renamed Org'),
    );
    expect(mine(cmd.payload as never)).toMatchObject({ orgName: 'Renamed Org' });
    r.close();
  });

  it('a level change reaches the runner', async () => {
    const r = await connect(w);
    const cur = (await loadCeo(w.t.app.ctx.pool, orgId))!;
    const level = cur.policy.involvement?.level === 'hands_off' ? 'hands_on' : 'hands_off';
    await ok(
      owner('PUT', '/api/ceo/policy', {
        policy: { ...cur.policy, involvement: { ...cur.policy.involvement, level, chosen: true } },
        confirmDelegation: true,
      }),
    );
    await settle(r);
    const cmd = await r.waitFor(
      'command',
      (c) => c.command === 'org.facts' && JSON.stringify(c.payload).includes(`"involvementLevel":"${level}"`),
    );
    expect(mine(cmd.payload as never)).toMatchObject({ involvementLevel: level });
    r.close();
  });

  it('a replaced CEO reaches the runner with the new name', async () => {
    const r = await connect(w);
    const from = r.received.length;
    const cur = (await loadCeo(w.t.app.ctx.pool, orgId))!;
    await w.t.app.ctx.store.append([
      {
        streamId: streamId.ceo(orgId),
        event: { type: 'CeoDisabled', payload: { orgId, agentId: cur.agentId!, by: w.owner.id } },
        actor: userActor(w.owner.id),
        scope: orgScope(orgId),
      },
    ]);
    await q(`UPDATE agents SET status='retired' WHERE id=$1`, [cur.agentId]);
    await w.t.app.ctx.store.append(
      await ceoProvisionEvents(w.t.app.ctx.pool, w.t.app.ctx, orgId, w.owner.id),
    );
    await settle(r);
    // the new CEO has the default name (Ada): the command no longer carries the old name
    const cmd = await r.waitFor('command', (c) => c.command === 'org.facts', 5000, from);
    const fact = mine(cmd.payload as never);
    expect(fact).not.toHaveProperty('ceoName');
    expect(fact).toMatchObject({ orgId });
    r.close();
  });

  it('carries exactly the five values and nothing else', async () => {
    const facts = await orgFactsFor(w.t.app.ctx.pool, w.workstationId);
    expect(() => OrgFactsWireSchema.parse(facts)).not.toThrow();
    const allowed = new Set([
      'orgId',
      'orgName',
      'role',
      'devopsAgentId',
      'devopsAgentName',
      'involvementLevel',
      'ceoName',
    ]);
    for (const o of facts.orgs) for (const k of Object.keys(o)) expect(allowed.has(k)).toBe(true);
    expect(
      OrgFactsWireSchema.parse({ orgs: [{ ...facts.orgs[0], secret: 'x', repos: [1] }] }).orgs[0],
    ).not.toHaveProperty('secret');
  });
});

describe('org.facts while away, twice in a row, and for an older runner', () => {
  it('queues while away, keeps one pending command with the latest values, and delivers it on reconnect', async () => {
    const r = await connect(w);
    r.close();
    await r.waitClosed();
    await q(`UPDATE runner_commands SET status='done' WHERE workstation_id=$1 AND type='org.facts'`, [
      w.workstationId,
    ]);
    await ok(rename('Mia'));
    await ok(rename('Zoe'));
    await w.t.app.ctx.notifier.flush();
    const waiting = (await rowsOf(w)).filter((x) => x.status === 'pending');
    expect(waiting).toHaveLength(1);
    expect(mine(waiting[0]!.payload)).toMatchObject({ ceoName: 'Zoe' });

    const back = await connect(w);
    const cmd = await back.waitFor('command', (c) => c.command === 'org.facts');
    expect(mine(cmd.payload as never)).toMatchObject({ ceoName: 'Zoe' });
    expect(commands(back)).toHaveLength(1);
    back.close();
  });

  it('refreshes a waiting command on hello, so it holds the values of now', async () => {
    await q(`UPDATE runner_commands SET status='done' WHERE workstation_id=$1 AND type='org.facts'`, [
      w.workstationId,
    ]);
    await ok(rename('Ann'));
    await w.t.app.ctx.notifier.flush();
    await q(`UPDATE agents SET name='Bob' WHERE id=$1`, [(await loadCeo(w.t.app.ctx.pool, orgId))!.agentId]);
    const back = await connect(w);
    const cmd = await back.waitFor('command', (c) => c.command === 'org.facts');
    expect(mine(cmd.payload as never)).toMatchObject({ ceoName: 'Bob' });
    back.close();
  });

  it('sends nothing to a runner without the capability and does not fail', async () => {
    await q(`UPDATE runner_commands SET status='done' WHERE workstation_id=$1 AND type='org.facts'`, [
      w.workstationId,
    ]);
    const r = await connect(w, []);
    await ok(rename('Old'));
    await settle(r);
    expect(commands(r)).toHaveLength(0);
    expect((await rowsOf(w)).filter((x) => x.status !== 'done')).toHaveLength(0);
    r.close();
    const again = await connect(w, []);
    const welcome = (await again.waitFor('welcome')) as unknown as {
      setupOffers: { orgs: Array<{ orgId: string; ceoName?: string }> };
    };
    expect(welcome.setupOffers.orgs.find((o) => o.orgId === orgId)?.ceoName).toBe('Old');
    again.close();
  });
});

describe('rename CEO', () => {
  const nameOf = async () =>
    (await q(`SELECT name FROM agents WHERE id=$1`, [(await loadCeo(w.t.app.ctx.pool, orgId))!.agentId]))[0]!
      .name as string;

  it('an owner renames the CEO; the name is trimmed and shown on /me', async () => {
    const res = await ok<{ name: string }>(rename('  Nova  '));
    expect(res.name).toBe('Nova');
    expect(await nameOf()).toBe('Nova');
    const me = await ok<any>(owner('GET', '/api/auth/me'));
    expect(me.activeOrg.ceoName).toBe('Nova');
  });

  it('records who renamed and when, and no event for the same name', async () => {
    await ok(rename('Nova'));
    const ev = await q(
      `SELECT actor_kind, actor_id, created_at, payload FROM events WHERE type='CeoRenamed' ORDER BY seq DESC LIMIT 5`,
    );
    expect(ev.filter((e) => (e.payload as any).name === 'Nova')).toHaveLength(1);
    expect(ev[0]).toMatchObject({ actor_kind: 'user', actor_id: w.owner.id });
  });

  it('refuses empty, blank, too long, control characters and a name taken in the organization', async () => {
    for (const name of ['', '   ', 'x'.repeat(61), 'bad\u001bname']) {
      const res = await owner('PUT', '/api/ceo/name', { name });
      expect(res.status).toBe(400);
      expect(JSON.stringify(res.body)).toContain('invalid_name');
    }
    await w.hire('Taken', 'builder', 'junior');
    const res = await rename('taken');
    expect(res.status).toBe(409);
    expect(await nameOf()).toBe('Nova');
  });

  it('a case-only change of its own name is allowed', async () => {
    await ok(rename('NOVA'));
    expect(await nameOf()).toBe('NOVA');
  });

  it('refuses an admin and a member', async () => {
    for (const role of ['admin', 'member'] as const) {
      const s = await w.t.userSession(uniqueEmail(`rename-${role}`));
      await w.t.addOrgMember(orgId, s.id, role);
      const res = await w.t.req('PUT', '/api/ceo/name', {
        cookie: s.cookie,
        headers: { 'x-aom-org': orgId },
        body: { name: 'Hacked' },
      });
      expect(res.status).toBe(403);
    }
    expect(await nameOf()).toBe('NOVA');
  });

  it('texts written before keep the name, texts built after use the new one', async () => {
    await ok(rename('First'));
    const before = `Hello from ${await ceoName(w.t.app.ctx.pool, orgId)}`;
    await ok(rename('Second'));
    const after = `Hello from ${await ceoName(w.t.app.ctx.pool, orgId)}`;
    expect(before).toBe('Hello from First');
    expect(after).toBe('Hello from Second');
    // nothing rewrites what was stored: no stored message or desk item carries the new name by the rename
    const rewritten = await q(
      `SELECT 1 FROM thread_messages WHERE body LIKE '%First%' AND body LIKE '%Second%'`,
    );
    expect(rewritten).toHaveLength(0);
  });
});
