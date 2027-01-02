import { randomUUID } from 'node:crypto';
import { REGRESSION_SCOPE_DEFAULT, SUITE_JOB_CAPABILITY, SUITE_JOB_SCOPE_CAPABILITY } from '@aom/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { suiteJobPass } from '../src/commands/suite-jobs.ts';
import { closeAdminPool, q } from './helpers/db.ts';
import type { FakeRunner } from './helpers/fake-runner.ts';
import { addMember } from './helpers/members.ts';
import { eventsOfType } from './helpers/pipeline.ts';
import { freshState } from './helpers/shifts.ts';
import { createWorld, ok, until, type World } from './helpers/world.ts';

let w: World;
let r: FakeRunner;
beforeAll(async () => {
  w = await createWorld({ env: { AOM_FIRST_RUN_HIRE_CAP: 'false' } });
  r = await w.connectRunner({ capabilities: ['runs:1', SUITE_JOB_CAPABILITY, SUITE_JOB_SCOPE_CAPABILITY] });
});
afterAll(async () => {
  r.close();
  await w.t.close();
  await closeAdminPool();
});
beforeEach(async () => {
  await freshState();
  await q('DELETE FROM suite_jobs');
  await q('DELETE FROM regression_catalogs');
  await q('UPDATE projects SET regression_scope=NULL WHERE id=$1', [w.projectId]);
});

const put = (scope: unknown, cookie = w.owner.cookie, status = 200) =>
  ok<any>(
    w.t.req('PUT', `/api/projects/${w.projectId}/regression-scope`, { cookie, body: { scope } }),
    status,
  );
const detail = () => ok<any>(w.t.req('GET', `/api/projects/${w.projectId}`, { cookie: w.owner.cookie }));
const catalog = (areas: string[]) =>
  q(
    `INSERT INTO regression_catalogs (project_id, repo_id, commit, source, areas, listed_at)
     SELECT $1, id, 'abc', 'playwright', $2::jsonb, now() FROM project_repos WHERE project_id=$1 LIMIT 1`,
    [w.projectId, JSON.stringify({ areas: areas.map((name) => ({ name, part: 'e2e', dependencies: [] })) })],
  );

describe('project setting: what the regression runs', () => {
  it('a project that never set it gets the defaults', async () => {
    const d = await detail();
    expect(d.project.regressionScope).toEqual(REGRESSION_SCOPE_DEFAULT);
    expect(d.project.regressionScopeChanged).toBeNull();
    expect(d.regressionCatalogs).toEqual([]);
  });

  it('the owner changes it; the change is recorded with who and when; an equal save is a no-op', async () => {
    await catalog(['billing']);
    const scope = { ...REGRESSION_SCOPE_DEFAULT, e2eAreasOff: ['billing'], units: true };
    const d = await put(scope);
    expect(d.project.regressionScope).toEqual(scope);
    expect(d.project.regressionScopeChanged.byName).toBeTruthy();
    const events = await eventsOfType('ProjectRegressionScopeSet');
    expect(events).toHaveLength(1);
    expect(events[0]?.by).toBe(w.owner.id);
    await put(scope);
    expect(await eventsOfType('ProjectRegressionScopeSet')).toHaveLength(1);
    expect((await detail()).regressionCatalogs[0]?.areas[0]?.name).toBe('billing');
  });

  it('a member who is not owner or admin gets forbidden and nothing changes', async () => {
    const manager = await addMember(w, 'mgr');
    await put({ ...REGRESSION_SCOPE_DEFAULT, units: true }, manager.cookie, 403);
    expect((await detail()).project.regressionScope.units).toBe(false);
  });

  it('refuses an area that is in no listed catalog, and asks for a run first when none is listed', async () => {
    const none = await put({ ...REGRESSION_SCOPE_DEFAULT, e2eAreasOff: ['x'] }, w.owner.cookie, 422);
    expect(JSON.stringify(none)).toMatch(/no E2E areas listed yet/);
    await catalog(['billing']);
    const unknown = await put({ ...REGRESSION_SCOPE_DEFAULT, e2eAreasOff: ['nope'] }, w.owner.cookie, 422);
    expect(JSON.stringify(unknown)).toMatch(/unknown area/);
  });

  it('refuses a project name over 120 characters with a clear 422; 120 characters works as before', async () => {
    const edge = 'b'.repeat(120);
    await q(
      `INSERT INTO regression_catalogs (project_id, repo_id, commit, source, areas, listed_at)
       SELECT $1, id, 'abc', 'playwright', $2::jsonb, now() FROM project_repos WHERE project_id=$1 LIMIT 1`,
      [
        w.projectId,
        JSON.stringify({
          areas: [
            { name: 'a'.repeat(120), part: 'e2e', dependencies: [], nameTooLong: true },
            { name: edge, part: 'e2e', dependencies: [] },
          ],
          warnings: [],
        }),
      ],
    );
    const listed = (await detail()).regressionCatalogs[0];
    expect(listed.areas[0]).toMatchObject({ nameTooLong: true });
    expect(listed.areas[1].nameTooLong).toBeUndefined();

    const over = await put(
      { ...REGRESSION_SCOPE_DEFAULT, e2eAreasOff: ['a'.repeat(121)] },
      w.owner.cookie,
      422,
    );
    expect(JSON.stringify(over)).toContain('"code":"area_name_too_long"');
    expect(JSON.stringify(over)).toMatch(/over 120 characters/);
    const flagged = await put(
      { ...REGRESSION_SCOPE_DEFAULT, e2eAreasOff: ['a'.repeat(120)] },
      w.owner.cookie,
      422,
    );
    expect(JSON.stringify(flagged)).toContain('"code":"area_name_too_long"');
    expect(JSON.stringify(flagged)).toMatch(/shorten it to run it/);
    expect((await detail()).project.regressionScope.e2eAreasOff).toEqual([]);

    const d = await put({ ...REGRESSION_SCOPE_DEFAULT, e2eAreasOff: [edge] });
    expect(d.project.regressionScope.e2eAreasOff).toEqual([edge]);
  });

  it('a suite card keeps the scope it was created with and the job gets it with the server exclusions', async () => {
    await catalog(['billing']);
    await put({ ...REGRESSION_SCOPE_DEFAULT, e2eAreasOff: ['billing'] });
    const from = r.received.length;
    const card = await w.card({ title: `Regression ${randomUUID().slice(0, 4)}` });
    await q(
      `UPDATE cards SET card_type='regression', origin='full_suite', stage='test', status='queued', claim_id=NULL,
              fields = fields || $2::jsonb WHERE id=$1`,
      [
        card.id,
        JSON.stringify({ regressionScope: { ...REGRESSION_SCOPE_DEFAULT, e2eAreasOff: ['billing'] } }),
      ],
    );
    // the setting changes after the card exists: the card keeps its own
    await put({ ...REGRESSION_SCOPE_DEFAULT, e2eAreasOff: [] });
    await q(`UPDATE projects SET integration_tests = $2::jsonb WHERE id=$1`, [
      w.projectId,
      JSON.stringify({
        mode: 'local',
        suites: [
          {
            name: 'core',
            repoId: (await q('SELECT id FROM project_repos WHERE project_id=$1 LIMIT 1', [w.projectId]))[0]
              ?.id,
            cmd: ['pnpm', 'test'],
            kind: 'unit',
            confirmed: true,
          },
        ],
      }),
    ]);
    expect(await suiteJobPass(w.t.app.ctx)).toBe(1);
    const cmd = await r.waitFor('command', (f) => f.command === 'suite.run', 5000, from);
    expect((cmd.payload as any).scope.e2eAreasOff).toEqual(['billing']);
    expect((cmd.payload as any).excluded[0]).toMatchObject({
      name: 'core',
      part: 'units',
      reasonKind: 'off_in_setting',
    });
  });

  it('every new suite card carries the snapshot of the setting', async () => {
    await catalog(['billing']);
    await put({ ...REGRESSION_SCOPE_DEFAULT, e2eAreasOff: ['billing'] });
    const res = await ok<any>(
      w.t.req('POST', `/api/projects/${w.projectId}/full-suite`, { cookie: w.owner.cookie, body: {} }),
      201,
    );
    const row = (await q('SELECT fields FROM cards WHERE id=$1', [res.cardId]))[0];
    expect(row?.fields.regressionScope.e2eAreasOff).toEqual(['billing']);
  });

  it('a result without a scope report is stored as not applied; a catalog in the result is kept', async () => {
    const from = r.received.length;
    const card = await w.card({ title: `Regression ${randomUUID().slice(0, 4)}` });
    await q(
      `UPDATE cards SET card_type='regression', origin='full_suite', stage='test', status='queued', claim_id=NULL WHERE id=$1`,
      [card.id],
    );
    await suiteJobPass(w.t.app.ctx);
    const cmd = await r.waitFor('command', (f) => f.command === 'suite.run', 5000, from);
    const jobId = cmd.payload.jobId as string;
    const repoId = (await q('SELECT id FROM project_repos WHERE project_id=$1 LIMIT 1', [w.projectId]))[0]
      ?.id;
    const counts = { passed: 3, failed: 0, skipped: 0, notRun: 0, timedOut: 0, total: 3 };
    const base = {
      jobId,
      commit: 'abc',
      branch: 'development',
      status: 'done',
      verdict: 'passed',
      wallMs: 10,
      startedAt: 1,
      finishedAt: 2,
      counts,
      batches: [],
      notRun: [],
      excluded: [],
      docker: { available: true, reason: null },
      prepare: [],
    };
    r.send('command.result', {
      commandId: cmd.commandId,
      ok: true,
      result: {
        jobId,
        status: 'done',
        commit: 'abc',
        reason: null,
        reasonKind: null,
        summary: {
          ...base,
          catalog: {
            repoId,
            commit: 'abc',
            listedAt: new Date().toISOString(),
            source: 'playwright',
            areas: [{ name: 'cards', part: 'e2e', dependencies: [] }],
          },
        },
        tests: [],
        resultsSha256: null,
      },
    });
    await until(
      async () => (await q('SELECT status FROM suite_jobs WHERE id=$1', [jobId]))[0]?.status === 'done',
      5000,
      'finished',
    );
    const stored = (await q('SELECT summary FROM suite_jobs WHERE id=$1', [jobId]))[0]?.summary;
    expect(stored?.scopeReport.notApplied).toMatch(/too old to apply/);
    const cat = await q('SELECT areas FROM regression_catalogs WHERE project_id=$1', [w.projectId]);
    expect(cat[0]?.areas.areas[0].name).toBe('cards');
  });
});
