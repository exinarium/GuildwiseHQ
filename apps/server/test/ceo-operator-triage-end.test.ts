import { randomUUID } from 'node:crypto';
import { type CeoPolicy, involvementPreset } from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { detectTriageNeeds, endTriageRun, runBacklogTriage } from '../src/ceo/backlog-triage.ts';
import { loadCeo } from '../src/ceo/state.ts';
import { appoint, keepOnline } from './helpers/ceo.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { createWorld, ok, type World } from './helpers/world.ts';

/** Titles whose verdict throws: makes one triage run fail without touching the triage module itself. */
const failOn = new Set<string>();
vi.mock('@aom/shared', async (orig) => {
  const real = await orig<typeof import('@aom/shared')>();
  return {
    ...real,
    triageVerdict: (item: Parameters<typeof real.triageVerdict>[0], now: Date) => {
      if (failOn.has(item.title)) throw new Error('verdict failed');
      return real.triageVerdict(item, now);
    },
  };
});

/**
 * A triage run of any trigger that cannot finish gets an end state, as the weekly sweep does: one that throws ends as
 * failed (the error recorded, the rest of the operator pass goes on, never retried), and one on a project archived
 * meanwhile ends as cancelled (never picked up again).
 */
let w: World;
let org: string;
beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false', AOM_MOCK_UI: 'true' } });
  await w.connectRunner({ capabilities: ['ceo:1'] });
  await appoint(w, 'Ada Prime');
  await w.hire('Ben', 'ba', 'senior');
  org = w.owner.id;
  await keepOnline(w);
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
const projects: Record<string, string> = {};
const project = async (key: string) => {
  const p = await ok<any>(
    w.t.req('POST', '/api/projects', { cookie: w.owner.cookie, body: { key, name: key } }),
    201,
  );
  projects[key] = p.project.id;
  return p.project.id as string;
};
/** `n` open, untriaged items (below the sweep threshold, so no sweep gets in the way); returns their titles. */
const items = async (projectId: string, n: number) => {
  const titles: string[] = [];
  for (let i = 0; i < n; i++) {
    const title = `Task ${randomUUID()}`;
    const now = w.t.clock.now();
    await q(
      `INSERT INTO backlog_items (id, org_id, project_id, title, priority, tags, source_kind, status, created_at, updated_at)
       VALUES ($1,$2,$3,$4,'normal','{}','agent','open',$5,$5)`,
      [randomUUID(), org, projectId, title, now],
    );
    titles.push(title);
  }
  w.t.clock.advance(1000);
  return titles;
};
/** A release tagged now on `projectId`; its triage starts after 30 quiet minutes. */
const release = async (projectId: string, version: string) => {
  const ship = randomUUID();
  const now = w.t.clock.now();
  await q(
    `INSERT INTO release_ships (id, org_id, project_id, repo_id, version, tag, release_date, payload, status, tagged_at, created_at, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,'{}','tagged',$8,$8,$8)`,
    [ship, org, projectId, w.repoId, version, `v${version}`, now.toISOString().slice(0, 10), now],
  );
  return `release:${ship}`;
};
const runOf = async (runKey: string) =>
  (await q(`SELECT * FROM backlog_triage_runs WHERE run_key=$1`, [runKey])) as any[];
const logOf = async (runKey: string) =>
  (await q(`SELECT outcome, why, status FROM ceo_operator_log WHERE org_id=$1 AND key=$2`, [
    org,
    `backlog:${runKey}`,
  ])) as any[];
/** Puts a run back in progress, as a run held back by a limit looks: open, and its operator row `in_progress`. */
const reopen = async (runKey: string) => {
  await q(`UPDATE backlog_triage_runs SET completed_at=NULL WHERE run_key=$1`, [runKey]);
  await q(
    `UPDATE ceo_operator_log SET outcome='in_progress' WHERE org_id=$1 AND key=$2 AND status='open' AND outcome='acted'`,
    [org, `backlog:${runKey}`],
  );
};
const listed = async (runKey: string) =>
  (await detectTriageNeeds(pool(), org, w.t.clock.now())).some((n) => n.runKey === runKey);

describe('a backlog triage run that cannot finish gets an end state, whatever started it', () => {
  it('a release triage that throws ends as failed, the error is recorded, the pass goes on and it is not retried', async () => {
    const rea = await project('REA');
    const reb = await project('REB');
    await items(rea, 2);
    await items(reb, 2);
    const runA = await release(rea, '1.0.0-rea');
    await pass(31);
    expect((await runOf(runA))[0]?.completed_at).toBeTruthy();

    // REA's run is open again (listed before any new run) and one of its items makes the verdict throw
    await reopen(runA);
    const [bad] = await items(rea, 1);
    failOn.add(bad as string);
    const runB = await release(reb, '1.0.0-reb');

    await pass(31);
    const [a] = await runOf(runA);
    expect(a.completed_at).toBeTruthy();
    expect(a.counts.ended).toBe('failed');
    const log = await logOf(runA);
    expect(log.map((l) => l.outcome)).toEqual(['failed']);
    expect(log[0].why).toContain('verdict failed');
    // on the same pass the operator went on to REB's release triage
    const [b] = await runOf(runB);
    expect(b?.trigger).toBe('release');
    expect(b?.completed_at).toBeTruthy();

    // never tried again
    const endedAt = new Date(a.completed_at).getTime();
    for (let i = 0; i < 3; i++) await pass();
    const after = await runOf(runA);
    expect(after).toHaveLength(1);
    expect(new Date(after[0].completed_at).getTime()).toBe(endedAt);
    expect(after[0].counts.ended).toBe('failed');
    expect((await logOf(runA)).map((l) => l.outcome)).toEqual(['failed']);
    expect(await listed(runA)).toBe(false);
    failOn.clear();
  });

  it('a release run ended before its row existed keeps its release time, so the release is not detected again', async () => {
    const red = await project('RED');
    await items(red, 2);
    const runKey = await release(red, '1.0.0-red');
    w.t.clock.advance(31 * 60_000);
    const need = (await detectTriageNeeds(pool(), org, w.t.clock.now())).find((n) => n.runKey === runKey);
    expect(need?.trigger).toBe('release');
    expect(await runOf(runKey)).toHaveLength(0);

    await endTriageRun(pool(), need!, 'check_ins', 'failed', w.t.clock.now());
    const [row] = await runOf(runKey);
    expect(row.completed_at).toBeTruthy();
    expect(row.counts.ended).toBe('failed');
    expect(row.release_label).toBe(need!.releaseLabel);
    expect(new Date(row.release_at).getTime()).toBe(need!.releaseAt!.getTime());
    expect(await listed(runKey)).toBe(false);
  });

  it('a release run on a project archived meanwhile ends as cancelled and is not picked up again', async () => {
    const rec = await project('REC');
    await items(rec, 2);
    const runKey = await release(rec, '1.0.0-rec');
    await pass(31);
    expect((await runOf(runKey))[0]?.completed_at).toBeTruthy();
    await reopen(runKey);
    await q(`UPDATE projects SET status='archived' WHERE id=$1`, [rec]);

    await pass();
    const [ended] = await runOf(runKey);
    expect(ended.completed_at).toBeTruthy();
    expect(ended.counts.ended).toBe('cancelled');
    const endedAt = new Date(ended.completed_at).getTime();
    for (let i = 0; i < 2; i++) await pass();
    const after = await runOf(runKey);
    expect(after).toHaveLength(1);
    expect(new Date(after[0].completed_at).getTime()).toBe(endedAt);
    expect(await listed(runKey)).toBe(false);
  });

  it('an asked run on an archived project ends as cancelled', async () => {
    const ree = await project('REE');
    await items(ree, 2);
    await q(`UPDATE projects SET status='archived' WHERE id=$1`, [ree]);
    const ceo = await loadCeo(pool(), org);
    const runKey = `asked:${randomUUID()}`;
    const r = await runBacklogTriage(
      w.t.app.ctx,
      ceo as NonNullable<typeof ceo>,
      { orgId: org, projectId: ree, projectKey: 'REE', runKey, trigger: 'asked', openItems: 2 },
      w.t.clock.now(),
    );
    expect(r.complete).toBe(true);
    expect(r.did).toBe('Stopped the backlog triage: the project is no longer active.');
    const [row] = await runOf(runKey);
    expect(row.completed_at).toBeTruthy();
    expect(row.counts.ended).toBe('cancelled');
    expect(await listed(runKey)).toBe(false);
  });
});
