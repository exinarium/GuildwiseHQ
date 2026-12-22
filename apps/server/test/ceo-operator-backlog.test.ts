import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { operatorEntriesOfPeriod } from '../src/ceo/operator-log.ts';
import { appoint, keepOnline } from './helpers/ceo.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { createWorld, type World } from './helpers/world.ts';

/** The operator loop (GWP-420) after a release: the open backlog is reported as needing triage, once, and nothing is done. */
let w: World;
let org: string;
beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false', AOM_MOCK_UI: 'true' } });
  await w.connectRunner({ capabilities: ['ceo:1'] });
  await appoint(w, 'Ada Prime');
  org = w.owner.id;
  await keepOnline(w);
});
afterAll(async () => {
  await w.t.close();
  await closeAdminPool();
});

const pass = async () => {
  w.t.clock.advance(6 * 60_000);
  await w.t.app.ctx.services.signals.run();
};
const logRows = () =>
  q(`SELECT * FROM ceo_operator_log WHERE org_id=$1 AND kind='release_backlog'`, [org]) as Promise<any[]>;

describe('the operator loop after a release', () => {
  it('reports the open backlog once and takes no action', async () => {
    const now = w.t.clock.now();
    await q(
      `INSERT INTO release_ships (id, org_id, project_id, repo_id, version, tag, release_date, payload, status, created_at, updated_at)
       VALUES ($1,$2,$3,$4,'1.4.0','v1.4.0',$5,'{}','committed',$6,$6)`,
      [randomUUID(), org, w.projectId, w.repoId, now.toISOString().slice(0, 10), now],
    );
    for (const t of ['One', 'Two', 'Three'])
      await q(
        `INSERT INTO backlog_items (id, org_id, project_id, title, source_kind, created_at, updated_at)
         VALUES ($1,$2,$3,$4,'owner',$5,$5)`,
        [randomUUID(), org, w.projectId, t, now],
      );
    await pass();
    const a = await logRows();
    expect(a).toHaveLength(1);
    expect(a[0].outcome).toBe('reported');
    expect(a[0].saw).toContain('release 1.4.0');
    expect(a[0].saw).toContain('3 backlog items are open');
    await pass();
    expect(await logRows()).toHaveLength(1);
    const entries = await operatorEntriesOfPeriod(
      w.t.app.ctx.pool,
      org,
      new Date(w.t.clock.now().getTime() - 86_400_000),
    );
    expect(entries.some((e) => e.kind === 'release_backlog')).toBe(true);
  });

  it('reports a release that went from committed to published between two passes', async () => {
    const now = w.t.clock.now();
    // merge mode lands, tags and publishes in one transaction: the pass only ever sees the published row
    await q(
      `INSERT INTO release_ships (id, org_id, project_id, repo_id, version, tag, release_date, payload, status, created_at, updated_at)
       VALUES ($1,$2,$3,$4,'1.5.0','v1.5.0',$5,'{}','published',$6,$6)`,
      [randomUUID(), org, w.projectId, w.repoId, now.toISOString().slice(0, 10), now],
    );
    await pass();
    const of15 = async () => (await logRows()).filter((r) => String(r.key).endsWith(':1.5.0'));
    const a = await of15();
    expect(a).toHaveLength(1);
    expect(a[0].outcome).toBe('reported');
    expect(a[0].saw).toContain('release 1.5.0');
    await pass();
    expect(await of15()).toHaveLength(1);
  });
});
