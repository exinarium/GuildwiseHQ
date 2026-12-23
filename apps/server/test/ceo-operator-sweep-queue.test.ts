import { randomUUID } from 'node:crypto';
import { type CeoPolicy, involvementPreset } from '@aom/shared';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { detectTriageNeeds, TRIAGE_INSTALL_MIGRATION } from '../src/ceo/backlog-triage.ts';
import { uniqueEmail } from './helpers/app.ts';
import { appoint, keepOnline } from './helpers/ceo.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import { createWorld, ok, type World } from './helpers/world.ts';

/** Titles whose verdict throws: makes one sweep run fail without touching the triage module itself. */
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
 * The weekly backlog sweep starts one run per organization at a time. Start order of waiting projects: the one that has
 * waited longest (never triaged first, then the oldest last triage run), then the most untriaged open items, then the
 * project key A to Z. A failed or cancelled sweep frees the slot; release triage is not limited and holds no slot.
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
const keyOf = (id: string) => Object.entries(projects).find(([, v]) => v === id)?.[0];
const project = async (key: string, cookie = w.owner.cookie) => {
  const p = await ok<any>(w.t.req('POST', '/api/projects', { cookie, body: { key, name: key } }), 201);
  projects[key] = p.project.id;
  return p.project.id as string;
};
/** `n` open, untriaged items with unrelated titles (no duplicates), the first `low` of them low priority. */
const items = async (orgId: string, projectId: string, n: number, low = 0) => {
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    const id = randomUUID();
    const now = w.t.clock.now();
    await q(
      `INSERT INTO backlog_items (id, org_id, project_id, title, priority, tags, source_kind, status, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,'{}','agent','open',$6,$6)`,
      [id, orgId, projectId, `Task ${randomUUID()}`, i < low ? 'low' : 'normal', now],
    );
    ids.push(id);
  }
  w.t.clock.advance(1000);
  return ids;
};
const sweeps = async () =>
  (await q(
    `SELECT run_key, project_id, started_at, completed_at, counts FROM backlog_triage_runs
      WHERE org_id=$1 AND trigger='sweep' ORDER BY started_at, run_key`,
    [org],
  )) as any[];
const openSweeps = async () => (await sweeps()).filter((s) => !s.completed_at);
/** Puts a run back in progress, as a run held back by a limit looks: open, and its operator row `in_progress`. */
const reopen = async (runKey: string) => {
  await q(`UPDATE backlog_triage_runs SET completed_at=NULL WHERE run_key=$1`, [runKey]);
  await q(
    `UPDATE ceo_operator_log SET outcome='in_progress' WHERE org_id=$1 AND key=$2 AND status='open' AND outcome='acted'`,
    [org, `backlog:${runKey}`],
  );
};
const sweepNeeds = async (orgId: string) =>
  (await detectTriageNeeds(pool(), orgId, w.t.clock.now())).filter((n) => n.trigger === 'sweep');

describe('one weekly backlog sweep per organization at a time', () => {
  let lowItems: string[] = [];

  it('starts one sweep for five large projects, the next only after it ends, each once, in the documented order', async () => {
    // Never triaged, so the order is: most untriaged items (19, 18, 17, 17, 16), then key (SWC before SWD).
    for (const [key, n] of [
      ['SWA', 16],
      ['SWB', 19],
      ['SWC', 17],
      ['SWD', 17],
      ['SWE', 18],
    ] as const) {
      const ids = await items(org, await project(key), n, key === 'SWB' ? 2 : 0);
      if (key === 'SWB') lowItems = ids.slice(0, 2);
    }
    // Below the threshold: never swept, even with the slot free.
    await items(org, await project('SWF'), 14);

    await pass();
    let all = await sweeps();
    expect(all).toHaveLength(1);
    expect(keyOf(all[0].project_id)).toBe('SWB');

    // The verdicts are the same as before: low priority parked, normal priority next batch.
    const verdicts = (await q(
      `SELECT b.priority, v.verdict FROM backlog_triage_verdicts v JOIN backlog_items b ON b.id = v.item_id
        WHERE v.run_key=$1`,
      [all[0].run_key],
    )) as any[];
    expect(verdicts).toHaveLength(19);
    for (const v of verdicts) expect(v.verdict).toBe(v.priority === 'low' ? 'park' : 'next_batch');
    expect(lowItems).toHaveLength(2);

    // While it is in progress no other sweep starts in the organization.
    await reopen(all[0].run_key);
    expect((await sweepNeeds(org)).map((n) => n.runKey)).toEqual([all[0].run_key]);
    await pass();
    expect(await sweeps()).toHaveLength(1);

    // Then one after the other, never two open at once.
    for (let i = 0; i < 20 && (await sweeps()).length < 5; i++) {
      await pass();
      expect((await openSweeps()).length).toBeLessThanOrEqual(1);
    }
    for (let i = 0; i < 3; i++) await pass();
    all = await sweeps();
    expect(all.map((s) => keyOf(s.project_id))).toEqual(['SWB', 'SWE', 'SWC', 'SWD', 'SWA']);
    expect(all.every((s) => s.completed_at)).toBe(true);
  });

  it('ends a failed sweep as failed and starts the next waiting project on a later pass', async () => {
    const [first] = await items(org, await project('SWG'), 15);
    failOn.add(((await q(`SELECT title FROM backlog_items WHERE id=$1`, [first]))[0] as any).title);
    await items(org, await project('SWH'), 15);

    await pass();
    let all = await sweeps();
    const failed = all.find((s) => keyOf(s.project_id) === 'SWG');
    expect(failed.completed_at).toBeTruthy();
    expect(failed.counts.ended).toBe('failed');
    expect(all.some((s) => keyOf(s.project_id) === 'SWH')).toBe(false);
    const log = (await q(`SELECT outcome FROM ceo_operator_log WHERE org_id=$1 AND key=$2`, [
      org,
      `backlog:${failed.run_key}`,
    ])) as any[];
    expect(log.map((l) => l.outcome)).toEqual(['failed']);

    await pass();
    all = await sweeps();
    expect(all.some((s) => keyOf(s.project_id) === 'SWH')).toBe(true);
    for (let i = 0; i < 3; i++) await pass();
    expect((await sweeps()).filter((s) => keyOf(s.project_id) === 'SWG')).toHaveLength(1);
    failOn.clear();
  });

  it('ends the sweep of a project archived meanwhile as cancelled and starts the next one', async () => {
    await items(org, await project('SWI'), 15);
    await pass();
    const run = (await sweeps()).find((s) => keyOf(s.project_id) === 'SWI');
    expect(run).toBeTruthy();
    await reopen(run.run_key);
    await items(org, await project('SWJ'), 15);
    await q(`UPDATE projects SET status='archived' WHERE id=$1`, [projects.SWI]);

    await pass();
    const ended = (await sweeps()).find((s) => s.run_key === run.run_key);
    expect(ended.completed_at).toBeTruthy();
    expect(ended.counts.ended).toBe('cancelled');
    expect((await sweeps()).some((s) => keyOf(s.project_id) === 'SWJ')).toBe(false);

    await pass();
    expect((await sweeps()).some((s) => keyOf(s.project_id) === 'SWJ')).toBe(true);
  });

  it('starts a release triage while a sweep runs, and the release run holds no sweep slot', async () => {
    const swj = (await sweeps()).find((s) => keyOf(s.project_id) === 'SWJ');
    await reopen(swj.run_key);
    await items(org, w.projectId, 2);
    await items(org, await project('SWK'), 15);
    const ship = randomUUID();
    const now = w.t.clock.now();
    await q(
      `INSERT INTO release_ships (id, org_id, project_id, repo_id, version, tag, release_date, payload, status, tagged_at, created_at, updated_at)
       VALUES ($1,$2,$3,$4,'2.0.0','v2.0.0',$5,'{}','tagged',$6,$6,$6)`,
      [ship, org, w.projectId, w.repoId, now.toISOString().slice(0, 10), now],
    );

    await pass(31);
    const release = (await q(`SELECT * FROM backlog_triage_runs WHERE run_key=$1`, [
      `release:${ship}`,
    ])) as any[];
    expect(release).toHaveLength(1);
    expect(release[0].trigger).toBe('release');
    // The sweep held the slot on that pass: no new sweep started.
    expect((await sweeps()).some((s) => keyOf(s.project_id) === 'SWK')).toBe(false);

    // An open release run does not hold the sweep slot.
    await q(`UPDATE backlog_triage_runs SET completed_at=NULL WHERE run_key=$1`, [`release:${ship}`]);
    expect(await openSweeps()).toHaveLength(0);
    const needs = await detectTriageNeeds(pool(), org, w.t.clock.now());
    expect(needs.filter((n) => n.trigger === 'release').map((n) => n.runKey)).toEqual([`release:${ship}`]);
    expect(needs.filter((n) => n.trigger === 'sweep').map((n) => n.projectKey)).toEqual(['SWK']);
    await pass();
    expect((await sweeps()).some((s) => keyOf(s.project_id) === 'SWK')).toBe(true);
  });

  it('keeps organizations independent: a running sweep in one does not delay another', async () => {
    const other = await w.t.userSession(uniqueEmail('other'));
    const p = await ok<any>(
      w.t.req('POST', '/api/projects', { cookie: other.cookie, body: { key: 'OTH', name: 'Other' } }),
      201,
    );
    await items(other.id, p.project.id, 15);
    const swk = (await sweeps()).find((s) => keyOf(s.project_id) === 'SWK');
    await reopen(swk.run_key);
    await items(org, await project('SWL'), 15);

    // This organization only continues its open sweep; the other one gets a new sweep at the same time.
    expect((await sweepNeeds(org)).map((n) => n.runKey)).toEqual([swk.run_key]);
    const theirs = await sweepNeeds(other.id);
    expect(theirs.map((n) => n.projectId)).toEqual([p.project.id]);
    expect(theirs[0]?.runKey).toMatch(/^sweep:/);
    await pass();
    await pass();
    expect((await sweeps()).some((s) => keyOf(s.project_id) === 'SWL')).toBe(true);
  });

  it('on the first start triages no release made before the install and starts at most one sweep', async () => {
    for (let i = 0; i < 3; i++) await pass();
    expect(await openSweeps()).toHaveLength(0);
    const installedAt = (
      (
        await q(`SELECT applied_at FROM schema_migrations WHERE version=$1`, [TRIAGE_INSTALL_MIGRATION])
      )[0] as any
    ).applied_at as Date;
    const old = new Date(installedAt.getTime() - 2 * 86_400_000);
    const before = (await sweeps()).length;
    for (const key of ['SWM', 'SWN']) {
      const id = await project(key);
      await items(org, id, 15);
      await q(
        `INSERT INTO release_ships (id, org_id, project_id, repo_id, version, tag, release_date, payload, status, tagged_at, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,'{}','tagged',$8,$8,$8)`,
        [randomUUID(), org, id, w.repoId, `0.9.${key}`, `v0.9.${key}`, old.toISOString().slice(0, 10), old],
      );
    }

    await pass(31);
    const runs = (await q(
      `SELECT trigger, project_id FROM backlog_triage_runs WHERE project_id = ANY($1::uuid[])`,
      [[projects.SWM, projects.SWN]],
    )) as any[];
    expect(runs.filter((r) => r.trigger === 'release')).toHaveLength(0);
    expect(runs.map((r) => keyOf(r.project_id))).toEqual(['SWM']);
    expect((await sweeps()).length).toBe(before + 1);
    // The project below the threshold was never swept.
    expect((await sweeps()).some((s) => keyOf(s.project_id) === 'SWF')).toBe(false);
  });
});
