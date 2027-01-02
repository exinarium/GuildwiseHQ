import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { type CeoPolicy, involvementPreset } from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { detectTriageNeeds, TRIAGE_INSTALL_MIGRATION } from '../src/ceo/backlog-triage.ts';
import { addBacklogItemIn, reopenBacklogItem } from '../src/commands/backlog.ts';
import { withAppendTx } from '../src/db/tx.ts';
import { rebuildProjections } from '../src/projections/rebuild.ts';
import { appoint, keepOnline } from './helpers/ceo.ts';
import { closeAdminPool, inRolledBackTransaction, q } from './helpers/db.ts';
import { addMember } from './helpers/members.ts';
import { createWorld, ok, type World } from './helpers/world.ts';

/**
 * Backlog triage follow-ups: only releases made after the feature was installed on this database start a release
 * triage, and reopening a dropped item clears its triage verdict.
 */
let w: World;
let org: string;
let second: string;
let installedAt: Date;
let agent: { id: string; name: string };
beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false', AOM_MOCK_UI: 'true' } });
  await w.connectRunner({ capabilities: ['ceo:1'] });
  await appoint(w, 'Ada Prime');
  const ben = await w.hire('Ben', 'ba', 'senior');
  agent = { id: ben.agent?.id ?? ben.id, name: 'Ben' };
  org = w.owner.id;
  await keepOnline(w);
  const p = await ok<any>(
    w.t.req('POST', '/api/projects', { cookie: w.owner.cookie, body: { key: 'TWO', name: 'Two' } }),
    201,
  );
  second = p.project.id;
  installedAt = (
    (
      await q(`SELECT applied_at FROM schema_migrations WHERE version=$1`, [TRIAGE_INSTALL_MIGRATION])
    )[0] as any
  ).applied_at;
});
afterAll(async () => {
  await w.t.close();
  await closeAdminPool();
});

const pool = () => w.t.app.ctx.pool;
const pass = async (minutes = 6) => {
  w.t.clock.advance(minutes * 60_000);
  await w.t.app.ctx.services.signals.run();
};
const releaseNeeds = async () =>
  (await detectTriageNeeds(pool(), org, w.t.clock.now())).filter((n) => n.trigger === 'release');
const count = async (sql: string, args: unknown[] = []) => Number(((await q(sql, args))[0] as any).n);
const runs = () => count(`SELECT count(*) AS n FROM backlog_triage_runs WHERE org_id=$1`, [org]);

/** An open item written through its event (so a projection rebuild keeps it), from an agent. */
const item = async (projectId: string, title: string) => {
  const dto = await withAppendTx(pool(), (tx) =>
    addBacklogItemIn(
      w.t.app.ctx,
      tx,
      { kind: 'agent', agentId: agent.id, agentName: agent.name, shiftId: randomUUID() },
      projectId,
      { title, description: '', priority: 'normal', tags: [], flagged: false },
    ),
  );
  w.t.clock.advance(1000);
  return dto.id;
};
const release = async (projectId: string, version: string, at: Date) => {
  const id = randomUUID();
  await q(
    `INSERT INTO release_ships (id, org_id, project_id, repo_id, version, tag, release_date, payload, status, tagged_at, created_at, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,'{}','tagged',$8,$8,$8)`,
    [id, org, projectId, w.repoId, version, `v${version}`, at.toISOString().slice(0, 10), at],
  );
  return id;
};
const before = (days: number) => new Date(installedAt.getTime() - days * 86_400_000);

describe('release triage only for releases made after the install', () => {
  it('names a migration that exists', () => {
    expect(existsSync(new URL(`../migrations/${TRIAGE_INSTALL_MIGRATION}`, import.meta.url))).toBe(true);
    expect(installedAt).toBeInstanceOf(Date);
  });

  it('old releases start nothing on the first pass', async () => {
    await item(w.projectId, 'Export to CSV');
    await item(w.projectId, 'Dark mode');
    await item(second, 'Keyboard shortcuts');
    await release(w.projectId, '0.9.0', before(3));
    await release(w.projectId, '1.0.0', before(1));
    await release(second, '2.0.0', before(2));
    w.t.clock.advance(31 * 60_000);
    expect(await releaseNeeds()).toEqual([]);
    await pass(1);
    expect(await runs()).toBe(0);
    expect(
      await count(`SELECT count(*) AS n FROM ceo_operator_log WHERE org_id=$1 AND kind='release_backlog'`, [
        org,
      ]),
    ).toBe(0);
    expect(await count(`SELECT count(*) AS n FROM backlog_triage_verdicts WHERE org_id=$1`, [org])).toBe(0);
    expect(
      await count(`SELECT count(*) AS n FROM desk_items WHERE org_id=$1 AND subkind='backlog_triage'`, [org]),
    ).toBe(0);
  });

  it('later passes and a fresh read (as after a restart) still start nothing', async () => {
    await pass(6 * 60);
    await pass(3 * 24 * 60);
    expect(await runs()).toBe(0);
    const { default: pg } = await import('pg');
    const fresh = new pg.Pool({ connectionString: process.env.DATABASE_URL });
    try {
      const needs = await detectTriageNeeds(fresh, org, w.t.clock.now());
      expect(needs.filter((n) => n.trigger === 'release')).toEqual([]);
    } finally {
      await fresh.end();
    }
  });

  it('without the install row no release starts a triage', async () => {
    const ship = await release(second, '2.1.0', w.t.clock.now());
    w.t.clock.advance(31 * 60_000);
    await inRolledBackTransaction(async (tx) => {
      await tx.query(`DELETE FROM schema_migrations WHERE version=$1`, [TRIAGE_INSTALL_MIGRATION]);
      const needs = await detectTriageNeeds(tx, org, w.t.clock.now());
      expect(needs.filter((n) => n.trigger === 'release')).toEqual([]);
    });
    await q(`DELETE FROM release_ships WHERE id=$1`, [ship]);
  });

  it('a release after the install starts one triage, also for a project with only old releases before', async () => {
    const at = w.t.clock.now();
    const ship = await release(second, '2.2.0', at);
    w.t.clock.advance(31 * 60_000);
    const needs = await releaseNeeds();
    expect(needs).toHaveLength(1);
    expect(needs[0]).toMatchObject({
      projectId: second,
      runKey: `release:${ship}`,
      releaseLabel: 'TWO v2.2.0',
      releaseAt: at,
    });
    await pass(1);
    const started = (await q(`SELECT project_id, run_key FROM backlog_triage_runs WHERE org_id=$1`, [
      org,
    ])) as any[];
    expect(started).toEqual([{ project_id: second, run_key: `release:${ship}` }]);
  });

  it('a project with a release run: a later release counts once, none without one', async () => {
    for (let i = 0; i < 4; i++) await pass(10);
    expect(await count(`SELECT count(*) AS n FROM backlog_triage_runs WHERE completed_at IS NULL`)).toBe(0);
    expect(await releaseNeeds()).toEqual([]);
    const ship = await release(second, '2.3.0', w.t.clock.now());
    w.t.clock.advance(31 * 60_000);
    const needs = await releaseNeeds();
    expect(needs.map((n) => [n.projectId, n.runKey])).toEqual([[second, `release:${ship}`]]);
  });
});

describe('reopening a dropped item clears its triage verdict', () => {
  const ids: Record<string, string> = {};
  const id = (k: string) => ids[k] as string;
  const list = async (cookie = w.owner.cookie) =>
    (await ok<any>(w.t.req('GET', `/api/projects/${w.projectId}/backlog?status=open,dropped`, { cookie })))
      .items as any[];
  const dto = async (itemId: string) => (await list()).find((i) => i.id === itemId);

  it('an item Ada dropped is back without a verdict; others keep theirs; history stays', async () => {
    await q(`UPDATE backlog_triage_runs SET completed_at = COALESCE(completed_at, $1)`, [w.t.clock.now()]);
    const cur = (await ok<any>(w.t.req('GET', '/api/ceo/policy', { cookie: w.owner.cookie })))
      .policy as CeoPolicy;
    await ok<any>(
      w.t.req('PUT', '/api/ceo/policy', {
        cookie: w.owner.cookie,
        body: {
          policy: { ...cur, involvement: involvementPreset('check_ins') },
          confirmDelegation: true,
          confirmInvolvement: true,
        },
      }),
    );
    ids.old = await item(w.projectId, 'Retry login on rare DNS error');
    await ok(
      w.t.req('POST', `/api/backlog/${id('old')}/drop`, {
        cookie: w.owner.cookie,
        body: { reason: 'not worth a fix' },
      }),
    );
    ids.d = await item(w.projectId, 'Retry login when DNS fails (rare)');
    await release(w.projectId, '1.1.0', w.t.clock.now());
    await pass(31);
    for (let i = 0; i < 3; i++) await pass(10);
    const d = await dto(id('d'));
    expect(d.status).toBe('dropped');
    expect(d.triage?.verdict).toBe('drop');
    const others = (await list()).filter((i) => i.status === 'open' && i.triage);
    expect(others.length).toBeGreaterThan(0);
    const otherVerdicts = Object.fromEntries(others.map((i) => [i.id, i.triage]));

    const action = (await q(
      `SELECT id FROM ceo_actions WHERE org_id=$1 AND subject_id=$2 AND mode='decided' ORDER BY created_at DESC LIMIT 1`,
      [org, id('d')],
    )) as any[];
    expect(action).toHaveLength(1);
    await ok(w.t.req('POST', `/api/ceo/actions/${action[0].id}/undo`, { cookie: w.owner.cookie }));

    const after = await dto(id('d'));
    expect(after.status).toBe('open');
    expect(after.triage).toBeNull();
    const row = (await q(`SELECT * FROM backlog_items WHERE id=$1`, [id('d')]))[0] as any;
    expect([row.triage_verdict, row.triage_reason, row.triage_state, row.triaged_at]).toEqual([
      null,
      null,
      null,
      null,
    ]);
    for (const [otherId, triage] of Object.entries(otherVerdicts))
      expect((await dto(otherId)).triage).toEqual(triage);
    expect(
      await count(`SELECT count(*) AS n FROM backlog_triage_verdicts WHERE item_id=$1 AND verdict='drop'`, [
        id('d'),
      ]),
    ).toBe(1);
  });

  it('a projection rebuild keeps it cleared', async () => {
    await rebuildProjections(pool(), w.t.app.ctx.store, w.t.clock.now());
    const after = await dto(id('d'));
    expect(after.status).toBe('open');
    expect(after.triage).toBeNull();
  });

  it('the reopen returns the item without a verdict; a Member may not reopen', async () => {
    ids.e = await item(w.projectId, 'Compact table density');
    await q(
      `UPDATE backlog_items SET status='dropped', triage_verdict='drop', triage_state='acted', triage_reason='rare',
         triage_run_key='release:x', triaged_at=now() WHERE id=$1`,
      [id('e')],
    );
    const m = await addMember(w);
    await expect(
      reopenBacklogItem(w.t.app.ctx, { id: m.id, displayName: 'Member' } as any, id('e'), 'try'),
    ).rejects.toMatchObject({ status: 403 });
    const back = await reopenBacklogItem(
      w.t.app.ctx,
      { id: w.owner.id, displayName: 'Owner' } as any,
      id('e'),
      'undo',
    );
    expect(back.status).toBe('open');
    expect(back.triage).toBeNull();
  });

  it('a later triage run gives the reopened item a new verdict', async () => {
    await release(w.projectId, '1.2.0', w.t.clock.now());
    await pass(31);
    for (let i = 0; i < 3; i++) await pass(10);
    const v = (await q(
      `SELECT run_key FROM backlog_triage_verdicts WHERE item_id=$1 ORDER BY created_at DESC LIMIT 1`,
      [id('d')],
    )) as any[];
    expect(v[0].run_key).toMatch(/^release:/);
    expect(await count(`SELECT count(*) AS n FROM backlog_triage_verdicts WHERE item_id=$1`, [id('d')])).toBe(
      2,
    );
    expect((await dto(id('d'))).triage).not.toBeNull();
  });
});
