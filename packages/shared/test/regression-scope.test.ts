import { describe, expect, it } from 'vitest';
import {
  catalogFromListing,
  excludedUnitSuites,
  IntegrationTestsSchema,
  planRegression,
  REGRESSION_SCOPE_DEFAULT,
  type RegressionScope,
  RegressionScopeSchema,
  regressionScopeOf,
  regressionUnitSuites,
  renderExcludedSection,
  sameRegressionScope,
  validateRegressionScope,
} from '../src/index.ts';
import { planSuiteBatches } from '../src/testing/suite-batches.ts';
import { SuiteJobSummarySchema, suiteJobVerdict } from '../src/testing/suite-job.ts';

const repoId = '11111111-1111-4111-8111-111111111111';
const listing = {
  projects: [
    { name: 'auth', dependencies: [] },
    { name: 'cards', dependencies: ['auth'] },
    { name: 'billing', dependencies: ['auth'] },
    { name: 'journey', dependencies: ['auth'] },
    { name: 'hosted-x', dependencies: [], regression: { part: 'hosted', requires: ['curl'] } },
    { name: 'bad', dependencies: [], regression: { part: 'nope' } },
  ],
  tests: [
    { project: 'auth', file: 'a.spec.ts', title: 'a1' },
    { project: 'cards', file: 'c.spec.ts', title: 'c1' },
    { project: 'cards', file: 'c.spec.ts', title: 'c2' },
    { project: 'billing', file: 'b.spec.ts', title: 'b1' },
    { project: 'journey', file: 'j.spec.ts', title: 'j1' },
    { project: 'hosted-x', file: 'h.spec.ts', title: 'h1' },
    { project: 'bad', file: 'x.spec.ts', title: 'x1' },
  ],
};
const catalog = catalogFromListing(listing, {
  repoId,
  commit: 'abc',
  listedAt: '2026-12-20T10:00:00Z',
  dockerProjects: ['journey'],
});
const okAv = { docker: { ok: true }, areas: {} };
const sc = (o: Partial<RegressionScope>): RegressionScope => RegressionScopeSchema.parse(o);

describe('regression scope', () => {
  it('defaults: e2e and docker on, hosted, units and desktop off; invalid stored values give the default', () => {
    expect(regressionScopeOf(null)).toEqual(REGRESSION_SCOPE_DEFAULT);
    expect(REGRESSION_SCOPE_DEFAULT).toMatchObject({
      e2e: true,
      e2eAreasOff: [],
      docker: true,
      hosted: false,
      units: false,
      desktop: false,
    });
    expect(regressionScopeOf({ e2e: 'yes' })).toEqual(REGRESSION_SCOPE_DEFAULT);
  });

  it('builds the catalog: docker, hosted metadata, invalid metadata as e2e with a warning', () => {
    const part = (n: string) => catalog.areas.find((a) => a.name === n)?.part;
    expect(part('journey')).toBe('docker');
    expect(part('hosted-x')).toBe('hosted');
    expect(part('bad')).toBe('e2e');
    expect(catalog.warnings?.[0]).toMatch(/bad/);
    expect(catalog.areas.find((a) => a.name === 'cards')?.tests).toBe(2);
  });

  it('validates only newly added off-areas', () => {
    const prev = sc({ e2eAreasOff: ['gone'] });
    expect(validateRegressionScope(sc({ e2eAreasOff: ['gone'] }), prev, [catalog])).toEqual([]);
    expect(validateRegressionScope(sc({ e2eAreasOff: ['gone', 'Cards'] }), prev, [catalog])).toEqual([]);
    expect(
      validateRegressionScope(sc({ e2eAreasOff: ['nope'] }), REGRESSION_SCOPE_DEFAULT, [catalog]),
    ).toEqual(['unknown area "nope"']);
    expect(validateRegressionScope(sc({ e2eAreasOff: ['cards'] }), REGRESSION_SCOPE_DEFAULT, [])[0]).toMatch(
      /no E2E areas listed yet/,
    );
    expect(sameRegressionScope(sc({ e2eAreasOff: ['b', 'A', 'a'] }), sc({ e2eAreasOff: ['A', 'b'] }))).toBe(
      true,
    );
  });

  it('turning one area off removes exactly its tests from the plan', () => {
    const all = planRegression(REGRESSION_SCOPE_DEFAULT, catalog, okAv);
    expect(all.projects).toEqual(['auth', 'cards', 'billing', 'journey', 'bad']);
    const plan = planRegression(sc({ e2eAreasOff: ['billing'] }), catalog, okAv);
    expect(plan.projects).not.toContain('billing');
    expect(plan.report.excluded).toContainEqual({
      part: 'e2e',
      name: 'billing',
      reason: 'off_in_setting',
      selected: false,
    });
    const b = planSuiteBatches(listing, { batchTargetMin: 20, projects: plan.projects });
    const targets = b.batches.flatMap((x) => x.targets);
    expect(targets).not.toContain('billing');
    expect(targets).toContain('cards');
  });

  it('an off area that a selected area needs runs as setup and is reported', () => {
    const plan = planRegression(sc({ e2eAreasOff: ['auth'] }), catalog, okAv);
    expect(plan.report.ranAsSetup).toContainEqual(expect.objectContaining({ name: 'auth' }));
    expect(plan.report.excluded.some((x) => x.name === 'auth')).toBe(false);
    expect(renderExcludedSection(plan.report).join('\n')).toMatch(/Ran as setup .*: auth/);
  });

  it('an off part is one exclusion; docker unavailable stays in the plan with a not-run row', () => {
    const off = planRegression(sc({ docker: false }), catalog, okAv);
    expect(off.projects).not.toContain('journey');
    expect(off.report.excluded).toContainEqual(
      expect.objectContaining({ part: 'docker', reason: 'off_in_setting', selected: false }),
    );
    const noDocker = planRegression(REGRESSION_SCOPE_DEFAULT, catalog, {
      docker: { ok: false, detail: 'no Docker (this computer: ceiling)' },
      areas: {},
    });
    expect(noDocker.projects).toContain('journey');
    expect(noDocker.report.excluded).toContainEqual({
      part: 'docker',
      reason: 'not_available',
      selected: true,
      detail: 'no Docker (this computer: ceiling)',
    });
    expect(renderExcludedSection(noDocker.report).join('\n')).toMatch(
      /Docker journeys: not run \(not available on this computer: no Docker/,
    );
  });

  it('hosted selected but unavailable is not planned and is reported as not run', () => {
    const plan = planRegression(sc({ hosted: true }), catalog, {
      docker: { ok: true },
      areas: { 'hosted-x': { ok: false, detail: 'curl is not installed' } },
    });
    expect(plan.projects).not.toContain('hosted-x');
    expect(plan.report.excluded).toContainEqual(
      expect.objectContaining({ part: 'hosted', name: 'hosted-x', reason: 'not_available', selected: true }),
    );
    const ok = planRegression(sc({ hosted: true }), catalog, okAv);
    expect(ok.projects).toContain('hosted-x');
  });

  it('a scope with no e2e area plans nothing, and the verdict is not incomplete', () => {
    const plan = planRegression(sc({ e2e: false, docker: false }), catalog, okAv);
    expect(plan.projects).toEqual([]);
    expect(planSuiteBatches(listing, { batchTargetMin: 20, projects: plan.projects }).batches).toEqual([]);
    const counts = { passed: 0, failed: 0, skipped: 0, notRun: 0, timedOut: 0, total: 0 };
    expect(suiteJobVerdict({ status: 'done', counts, batches: [], scopeReport: plan.report })).toBe('passed');
    expect(suiteJobVerdict({ status: 'done', counts, batches: [] })).toBe('incomplete');
  });

  it('unit suites follow the scope; desktop-marked suites follow desktop', () => {
    const tests = IntegrationTestsSchema.parse({
      mode: 'local',
      suites: [
        { name: 'core', repoId, cmd: ['pnpm', 'test'], kind: 'unit', confirmed: true },
        {
          name: 'app',
          repoId,
          cmd: ['pnpm', 'test'],
          kind: 'unit',
          confirmed: true,
          regressionPart: 'desktop',
        },
      ],
    });
    const names = (s: RegressionScope) => regressionUnitSuites(tests, repoId, s).map((x) => x.name);
    expect(names(REGRESSION_SCOPE_DEFAULT)).toEqual([]);
    expect(names(sc({ units: true }))).toEqual(['core']);
    expect(names(sc({ desktop: true }))).toEqual(['app']);
    expect(excludedUnitSuites(tests, repoId, REGRESSION_SCOPE_DEFAULT, true)).toEqual([
      { part: 'units', name: 'core', reason: 'covered_by_ci', selected: false },
      { part: 'desktop', name: 'app', reason: 'covered_by_ci', selected: false },
    ]);
    expect(excludedUnitSuites(tests, repoId, REGRESSION_SCOPE_DEFAULT, false)[0]?.reason).toBe(
      'off_in_setting',
    );
  });

  it('renders the three reasons and the not-applied note', () => {
    const lines = renderExcludedSection({
      scope: REGRESSION_SCOPE_DEFAULT,
      ran: [],
      ranAsSetup: [],
      notApplied: 'the app is too old',
      excluded: [
        { part: 'units', name: 'core', reason: 'covered_by_ci', selected: false },
        { part: 'e2e', name: 'billing', reason: 'off_in_setting', selected: false },
        { part: 'hosted', reason: 'not_available', selected: true, detail: 'no build' },
      ],
    }).join('\n');
    expect(lines).toMatch(/Not applied: the app is too old/);
    expect(lines).toMatch(/Unit suites "core": covered by CI/);
    expect(lines).toMatch(/End-to-end projects "billing": off in project setting/);
    expect(lines).toMatch(/Hosted build: not run \(not available on this computer: no build\)/);
  });

  it('the job summary keeps scopeReport and catalog and still parses without them', () => {
    const base = {
      jobId: '22222222-2222-4222-8222-222222222222',
      commit: 'abc',
      branch: 'development',
      status: 'done',
      verdict: 'passed',
      wallMs: 1,
      startedAt: 1,
      finishedAt: 2,
      counts: { passed: 1, failed: 0, skipped: 0, notRun: 0, timedOut: 0, total: 1 },
      batches: [],
      notRun: [],
      excluded: [],
      docker: { available: true, reason: null },
      prepare: [],
    };
    expect(SuiteJobSummarySchema.parse(base).scopeReport).toBeUndefined();
    const plan = planRegression(REGRESSION_SCOPE_DEFAULT, catalog, okAv);
    const r = SuiteJobSummarySchema.parse({ ...base, scopeReport: plan.report, catalog });
    expect(r.scopeReport?.ran.length).toBeGreaterThan(0);
    expect(r.catalog?.areas.length).toBe(catalog.areas.length);
  });
});
