import { z } from 'zod';
import type { SuiteListing } from '../testing/suite-batches.ts';
import { type IntegrationSuite, type IntegrationTests, unitSuites } from './integration.ts';

/**
 * The project setting "What the regression runs" (docs/investigations/GWP-384-*): which parts of the test estate a
 * regression or full-suite run executes, and the pure functions that turn it into a plan and a report.
 */

export const REGRESSION_PARTS = ['e2e', 'docker', 'hosted', 'units', 'desktop'] as const;
export type RegressionPart = (typeof REGRESSION_PARTS)[number];
export const REGRESSION_PART_LABEL: Record<RegressionPart, string> = {
  e2e: 'End-to-end projects',
  docker: 'Docker journeys',
  hosted: 'Hosted build',
  units: 'Unit suites',
  desktop: 'Desktop app',
};

/** Stored as null until changed: null means these defaults. */
export const RegressionScopeSchema = z.object({
  e2e: z.boolean().default(true),
  /** E2E areas (Playwright projects of part `e2e`) turned off; a deny-list, so a new area runs by default. */
  e2eAreasOff: z.array(z.string().trim().min(1).max(120)).max(200).default([]),
  /** Part of GWP's full suite today (`metadata.dockerProjects`). */
  docker: z.boolean().default(true),
  hosted: z.boolean().default(false),
  /** CI runs the unit suites on every merge. */
  units: z.boolean().default(false),
  /** CI runs the desktop app's tests on every merge. */
  desktop: z.boolean().default(false),
});
export type RegressionScope = z.infer<typeof RegressionScopeSchema>;
export const REGRESSION_SCOPE_DEFAULT: RegressionScope = RegressionScopeSchema.parse({});
/** A stored value (null, old or invalid) as an effective scope; never throws. */
export const regressionScopeOf = (v: unknown): RegressionScope =>
  RegressionScopeSchema.safeParse(v ?? {}).data ?? REGRESSION_SCOPE_DEFAULT;

/** What a Playwright project declares about itself: `metadata: { regression: {...} }` in the repository's config. */
export const RegressionProjectMetaSchema = z.object({
  part: z.enum(['docker', 'hosted', 'desktop']),
  /** Executables that must be on PATH (for example `xvfb-run`). */
  requires: z
    .array(z.string().regex(/^[A-Za-z0-9._-]+$/))
    .max(10)
    .default([]),
  /** A loopback URL that must answer 2xx before the project runs (the hosted build's health URL). */
  healthUrl: z.string().url().optional(),
});
export type RegressionProjectMeta = z.infer<typeof RegressionProjectMetaSchema>;

/** The limits of a listed catalog: the schemas check them, `catalogFromListing` cuts to them. */
export const REGRESSION_CATALOG_LIMITS = {
  name: 120,
  dependencies: 50,
  requires: 10,
  require: 60,
  healthUrl: 300,
  areas: 500,
  warnings: 20,
  warning: 300,
  commit: 64,
  listedAt: 40,
} as const;
const L = REGRESSION_CATALOG_LIMITS;
/** Why an area whose Playwright project name is over the name limit never runs. */
export const NAME_TOO_LONG_TEXT = `the Playwright project name is over ${L.name} characters: shorten it to run it`;

/** The areas of one repository, as the runner listed them in the latest job. */
export const RegressionCatalogAreaSchema = z.object({
  name: z.string().max(L.name),
  part: z.enum(['e2e', 'docker', 'hosted', 'desktop']),
  dependencies: z.array(z.string().max(L.name)).max(L.dependencies).default([]),
  /** A teardown project belongs to its setup project: it follows its setup and is never an area of its own. */
  teardownOf: z.string().max(L.name).optional(),
  tests: z.number().int().min(0).optional(),
  requires: z.array(z.string().max(L.require)).max(L.requires).optional(),
  healthUrl: z.string().max(L.healthUrl).optional(),
  /** The Playwright project's name is longer than the name limit: it is never run and cannot be chosen. */
  nameTooLong: z.literal(true).optional(),
});
export type RegressionCatalogArea = z.infer<typeof RegressionCatalogAreaSchema>;
export const RegressionCatalogSchema = z.object({
  repoId: z.uuid(),
  commit: z.string().max(L.commit),
  listedAt: z.string().max(L.listedAt),
  /** `command`: a non-Playwright suite, one area per suite. */
  source: z.enum(['playwright', 'command']),
  areas: z.array(RegressionCatalogAreaSchema).max(L.areas),
  warnings: z.array(z.string().max(L.warning)).max(L.warnings).optional(),
});
export type RegressionCatalog = z.infer<typeof RegressionCatalogSchema>;

export const EXCLUSION_REASONS = ['off_in_setting', 'not_available', 'covered_by_ci'] as const;
export const EXCLUSION_REASON_TEXT = {
  off_in_setting: 'off in project setting',
  not_available: 'not available on this computer',
  covered_by_ci: 'covered by CI',
} as const;
export const RegressionExclusionSchema = z.object({
  part: z.enum(REGRESSION_PARTS),
  /** An area or unit-suite name; absent: the whole part. */
  name: z.string().max(120).optional(),
  reason: z.enum(EXCLUSION_REASONS),
  /** `true`: selected in the setting but could not run here, so it is shown as "not run". */
  selected: z.boolean(),
  detail: z.string().max(300).optional(),
});
export type RegressionExclusion = z.infer<typeof RegressionExclusionSchema>;
export const RegressionScopeReportSchema = z.object({
  scope: RegressionScopeSchema,
  ran: z
    .array(z.object({ part: z.enum(REGRESSION_PARTS), name: z.string().max(120) }))
    .max(500)
    .default([]),
  /** Areas that are off but ran anyway because a selected area depends on them (not counted). */
  ranAsSetup: z
    .array(z.object({ name: z.string().max(120), neededBy: z.array(z.string().max(120)).max(20) }))
    .max(200)
    .default([]),
  excluded: z.array(RegressionExclusionSchema).max(500).default([]),
  /** A runner too old to apply the scope ran every area: said in the report, never silent. */
  notApplied: z.string().max(300).optional(),
});
export type RegressionScopeReport = z.infer<typeof RegressionScopeReportSchema>;

const eqi = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const isOff = (scope: RegressionScope, name: string) => scope.e2eAreasOff.some((x) => eqi(x, name));

/** The unit suites a suite card runs: desktop-marked suites follow `desktop`, the others follow `units`. */
export function regressionUnitSuites(
  s: Pick<IntegrationTests, 'suites'>,
  repoId: string | null,
  scope: RegressionScope,
): IntegrationSuite[] {
  return unitSuites(s, repoId).filter((x) => (x.regressionPart === 'desktop' ? scope.desktop : scope.units));
}

/** One exclusion per configured unit suite that the scope turns off. */
export function excludedUnitSuites(
  s: Pick<IntegrationTests, 'suites'>,
  repoId: string | null,
  scope: RegressionScope,
  ciCovered: boolean,
): RegressionExclusion[] {
  const on = new Set(regressionUnitSuites(s, repoId, scope).map((x) => x.name));
  return unitSuites(s, repoId)
    .filter((x) => !on.has(x.name))
    .map((x) => ({
      part: x.regressionPart === 'desktop' ? ('desktop' as const) : ('units' as const),
      name: x.name,
      reason: ciCovered ? ('covered_by_ci' as const) : ('off_in_setting' as const),
      selected: false,
    }));
}

/** Problems with a new scope (empty list: fine). Only newly added off-areas are checked against the catalogs. */
export function validateRegressionScope(
  next: RegressionScope,
  previous: RegressionScope,
  catalogs: ReadonlyArray<Pick<RegressionCatalog, 'areas'>>,
): string[] {
  const added = next.e2eAreasOff.filter((n) => !previous.e2eAreasOff.some((x) => eqi(x, n)));
  if (!added.length) return [];
  const known = catalogs.flatMap((c) => c.areas.filter((a) => a.part === 'e2e' && !a.teardownOf));
  if (!known.length) return ['no E2E areas listed yet: run the full suite once'];
  return added.filter((n) => !known.some((a) => eqi(a.name, n))).map((n) => `unknown area "${n}"`);
}

/**
 * Off-areas a new scope may not name (empty list: fine): a name over the name limit, or a listed area whose Playwright
 * project name is too long (it never runs, so it cannot be chosen). Only newly added names are checked.
 */
export function longAreaNameProblems(
  next: RegressionScope,
  previous: RegressionScope,
  catalogs: ReadonlyArray<Pick<RegressionCatalog, 'areas'>>,
): string[] {
  const added = next.e2eAreasOff.filter((n) => !previous.e2eAreasOff.some((x) => eqi(x, n)));
  const flagged = catalogs.flatMap((c) => c.areas.filter((a) => a.nameTooLong));
  const problems: string[] = [];
  for (const n of added) {
    const shown = n.length > 60 ? `${n.slice(0, 60)}…` : n;
    if (n.length > L.name)
      problems.push(
        `"${shown}" is over ${L.name} characters: a Playwright project with a name this long is never run; shorten the name in the Playwright config`,
      );
    else if (flagged.some((a) => eqi(a.name, n)))
      problems.push(`"${shown}": ${NAME_TOO_LONG_TEXT}; it cannot be chosen in the regression scope`);
  }
  return problems;
}

/** Removes duplicates (case-insensitive) and sorts the off-areas. */
export function normalizeRegressionScope(scope: RegressionScope): RegressionScope {
  const seen = new Set<string>();
  const off: string[] = [];
  for (const n of scope.e2eAreasOff) {
    const k = n.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    off.push(n);
  }
  return { ...scope, e2eAreasOff: off.sort((a, b) => a.localeCompare(b)) };
}

export const sameRegressionScope = (a: RegressionScope, b: RegressionScope): boolean =>
  JSON.stringify(normalizeRegressionScope(a)) === JSON.stringify(normalizeRegressionScope(b));

/** The catalog of a repository from the job's own Playwright listing, cut to the catalog limits. */
export function catalogFromListing(
  listing: SuiteListing,
  opts: { repoId: string; commit: string; listedAt: string; dockerProjects?: readonly string[] },
): RegressionCatalog {
  const docker = new Set(opts.dockerProjects ?? []);
  const warnings: string[] = [];
  const cut = (v: string, n: number) => v.slice(0, n);
  const counts = new Map<string, number>();
  for (const t of listing.tests) counts.set(t.project, (counts.get(t.project) ?? 0) + 1);
  const teardownOf = new Map<string, string>();
  for (const p of listing.projects) if (p.teardown) teardownOf.set(p.teardown, p.name);
  if (listing.projects.length > L.areas)
    warnings.push(`${listing.projects.length} projects listed; only the first ${L.areas} are kept`);
  const areas: RegressionCatalogArea[] = listing.projects.slice(0, L.areas).map((p) => {
    let part: RegressionCatalogArea['part'] = 'e2e';
    let meta: RegressionProjectMeta | undefined;
    if (p.regression !== undefined && p.regression !== null) {
      const r = RegressionProjectMetaSchema.safeParse(p.regression);
      if (r.success) {
        meta = r.data;
        part = r.data.part;
      } else
        warnings.push(
          cut(`project ${p.name}: invalid metadata.regression, treated as an end-to-end area`, L.warning),
        );
    }
    if (docker.has(p.name)) part = 'docker';
    const tooLong = p.name.length > L.name;
    if (tooLong) warnings.push(cut(`project ${cut(p.name, 60)}…: ${NAME_TOO_LONG_TEXT}`, L.warning));
    if (meta?.healthUrl && meta.healthUrl.length > L.healthUrl)
      warnings.push(
        cut(`project ${p.name}: healthUrl is longer than ${L.healthUrl} characters and was cut`, L.warning),
      );
    return {
      name: cut(p.name, L.name),
      part,
      dependencies: (p.dependencies ?? []).slice(0, L.dependencies).map((d) => cut(d, L.name)),
      ...(teardownOf.has(p.name) ? { teardownOf: cut(teardownOf.get(p.name) ?? '', L.name) } : {}),
      tests: counts.get(p.name) ?? 0,
      ...(meta?.requires.length
        ? { requires: meta.requires.slice(0, L.requires).map((r) => cut(r, L.require)) }
        : {}),
      ...(meta?.healthUrl ? { healthUrl: cut(meta.healthUrl, L.healthUrl) } : {}),
      ...(tooLong ? { nameTooLong: true as const } : {}),
    };
  });
  return {
    repoId: opts.repoId,
    commit: cut(opts.commit, L.commit),
    listedAt: cut(opts.listedAt, L.listedAt),
    source: 'playwright',
    areas,
    ...(warnings.length ? { warnings: warnings.slice(0, L.warnings) } : {}),
  };
}

export interface RegressionAvailability {
  /** The job's Docker verdict; Docker areas stay in the plan either way (the job reports them as not run). */
  docker: { ok: boolean; detail?: string };
  /** Per hosted or desktop area: could it run on this computer? Absent: yes. */
  areas: Readonly<Record<string, { ok: boolean; detail?: string }>>;
}

export interface RegressionPlan {
  /** The allow-list for `planSuiteBatches(listing, { projects })`. */
  projects: string[];
  report: RegressionScopeReport;
}

/** Which areas run, which are left out and why. */
export function planRegression(
  scope: RegressionScope,
  catalog: Pick<RegressionCatalog, 'areas'>,
  availability: RegressionAvailability,
  extra: RegressionExclusion[] = [],
): RegressionPlan {
  const areas = catalog.areas.filter((a) => !a.teardownOf);
  const partOn = (a: RegressionCatalogArea) =>
    a.part === 'e2e' ? scope.e2e && !isOff(scope, a.name) : scope[a.part];
  const excluded: RegressionExclusion[] = [];
  const projects: string[] = [];
  const ran: RegressionScopeReport['ran'] = [];
  for (const a of areas) {
    if (!partOn(a)) continue;
    // the cut name matches no project of the listing: say so instead of a silent missing batch
    if (a.nameTooLong) {
      excluded.push({
        part: a.part,
        name: a.name,
        reason: 'not_available',
        selected: true,
        detail: NAME_TOO_LONG_TEXT,
      });
      continue;
    }
    const av =
      a.part === 'e2e'
        ? { ok: true }
        : a.part === 'docker'
          ? availability.docker
          : availability.areas[a.name];
    if (a.part !== 'docker' && av && !av.ok) {
      excluded.push({
        part: a.part,
        name: a.name,
        reason: 'not_available',
        selected: true,
        ...(av.detail ? { detail: av.detail } : {}),
      });
      continue;
    }
    projects.push(a.name);
    ran.push({ part: a.part, name: a.name });
  }
  const dockerSelected = areas.some((a) => a.part === 'docker' && partOn(a));
  if (dockerSelected && !availability.docker.ok)
    excluded.push({
      part: 'docker',
      reason: 'not_available',
      selected: true,
      ...(availability.docker.detail ? { detail: availability.docker.detail } : {}),
    });

  // off areas that a selected area depends on (directly or through other areas) run as setup
  const byName = new Map(catalog.areas.map((a) => [a.name, a]));
  const neededBy = new Map<string, Set<string>>();
  const walk = (root: string, n: string, seen: Set<string>) => {
    const a = byName.get(n);
    if (!a || seen.has(n)) return;
    seen.add(n);
    for (const d of a.dependencies) {
      if (!projects.includes(d)) {
        const set = neededBy.get(d) ?? new Set<string>();
        set.add(root);
        neededBy.set(d, set);
      }
      walk(root, d, seen);
    }
  };
  for (const p of projects) walk(p, p, new Set());
  const ranAsSetup = [...neededBy.entries()]
    .filter(([n]) => byName.has(n) && !byName.get(n)?.teardownOf)
    .map(([name, by]) => ({ name, neededBy: [...by].slice(0, 20) }));
  const setup = new Set(ranAsSetup.map((x) => x.name));

  for (const part of ['e2e', 'docker', 'hosted', 'desktop'] as const) {
    if (!scope[part]) {
      const names = areas.filter((a) => a.part === part).map((a) => a.name);
      excluded.push({
        part,
        reason: 'off_in_setting',
        selected: false,
        ...(names.length
          ? {
              detail:
                `${names.length} areas: ${names.slice(0, 8).join(', ')}${names.length > 8 ? ', ...' : ''}`.slice(
                  0,
                  300,
                ),
            }
          : {}),
      });
    }
  }
  if (scope.e2e)
    for (const a of areas)
      if (a.part === 'e2e' && isOff(scope, a.name) && !setup.has(a.name))
        excluded.push({ part: 'e2e', name: a.name, reason: 'off_in_setting', selected: false });
  excluded.push(...extra);
  return {
    projects,
    report: RegressionScopeReportSchema.parse({ scope, ran, ranAsSetup, excluded }),
  };
}

/** Lines of the "Excluded" section of a regression report, one per exclusion. */
export function renderExcludedSection(report: RegressionScopeReport | null | undefined): string[] {
  if (!report) return [];
  const lines: string[] = [];
  if (report.notApplied) lines.push(`- Not applied: ${report.notApplied}`);
  for (const x of report.excluded) {
    const what = x.name ? `${REGRESSION_PART_LABEL[x.part]} "${x.name}"` : REGRESSION_PART_LABEL[x.part];
    const text = EXCLUSION_REASON_TEXT[x.reason];
    const detail = x.detail ? `: ${x.detail}` : '';
    lines.push(
      x.selected
        ? `- ${what}: not run (${text}${detail})`
        : `- ${what}: ${text}${x.detail && !x.name ? ` (${x.detail})` : ''}`,
    );
  }
  for (const s of report.ranAsSetup)
    lines.push(`- Ran as setup (off in project setting, needed by ${s.neededBy.join(', ')}): ${s.name}`);
  return lines;
}

/** True when the scope selects no end-to-end area at all (the job then runs no batch). */
export const scopeSelectsNoE2e = (report: RegressionScopeReport | null | undefined): boolean =>
  !!report && report.ran.length === 0;
