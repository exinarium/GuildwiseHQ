# GWP-384: Project setting "What the regression runs"

Part 2 of GWP-382. Target branch: development. Builds on GWP-383 (the full-suite runner job). GWP-383 has landed
(merge 2f4ef5694). Section 8 checks this design's assumptions against the landed code, and sections 4.2.9, 4.3 and
4.4.3 are revised to fit it.

## 1. Question

Which parts of the test estate should a regression (and a full-suite run) execute, and how does the owner choose them?
The parts are: E2E projects, chosen per area; Docker journeys; the hosted build; unit suites; the desktop app. The regression
report must list everything that was not run and why. A part that was selected but could not run must show as "not run",
never as passed.

Source read: GuildwiseHQ `development` at 2f4ef5694 (GWP-383 merged). Find symbols by name; line numbers move.

## 2. Findings

### 2.1 What exists today

| Piece | Where | Relevance |
|---|---|---|
| `setFullSuite`, `setRegressionLoop` | `apps/server/src/commands/projects.ts` | Permission pattern: `loadVisibleProject` + `p.my_role === 'owner' \|\| (isOrgManager && same org)`, otherwise `forbidden(...)`. The event is appended in `withAppendTx` with `by: user.id` and `userActor`. The helper `loadManaged` in `commands/lean-project.ts` does the same check. |
| Routes | `apps/server/src/routes/projects.ts`: `PUT /api/projects/:id/full-suite`, `PUT /api/projects/:id/regression-loop` | Both return `getProjectDetail`. |
| Events and projection | `packages/shared/src/events/project.ts` (`ProjectFullSuiteSet`, `ProjectRegressionLoopSet`), `apps/server/src/projections/projects.ts` | Each writes one column on `projects`. Migration example: `apps/server/migrations/2891_regression_loop.sql`. |
| Project DTO | `packages/shared/src/api/projects.ts` (`fullSuiteAfterFinalize`, `regressionLoop`, `e2eAreas`, `mergeLargeChanged {byName, at}`), `apps/server/src/queries/misc.ts` `toProjectDto` | `mergeLargeChanged` is the existing "who changed it and when" pattern. |
| Unit suites of a suite card | `packages/shared/src/runs/integration.ts` `unitSuites(s, repoId)`. `apps/server/src/runner-gateway/brief.ts` `checksBrief` sets `regression = suiteCard ? unitSuites(s, repo) : []` and sends it as `regressionUnits` to the tester of every suite card. | **Today every confirmed unit suite runs on every regression or full-suite card.** The new default turns this off. GWP-383 did not change this path. |
| Pass gate for unit suites | `apps/server/src/commands/test-environments.ts` (`openUnits` / `openUnitSuitesOf`, the suite-card branches that call `unitSuites`), plus the unit check in the `aom test suite` handler | Must follow the scope, otherwise a pass waits for suites that never run. |
| Runner unit runner | `apps/runner/src/checks/regression-units.ts` `RegressionUnits`, started by `ShiftSupervisor.startRegressionUnits` from `brief.regressionUnits` | It runs exactly the list it gets, so filtering on the server is enough. A suite that cannot start already ends as `error` → "could not run", never passed. |
| Suite cards | `commands/regression.ts` `regressionRunEvents` (origin `regression`; called by schedules, phase follow-ups and the regression-loop requeue), `commands/lean-project.ts` `requestFullSuite` (origin `full_suite`), the finalize full-suite spawn (`commands/finalize.ts`) | Every place that creates a suite card (checked on 2f4ef5694). |
| **Suite job (GWP-383)** | shared `testing/suite-job.ts` (`SuiteJobPayloadSchema`, `SuiteJobSummarySchema`, `suiteJobVerdict`), `testing/suite-batches.ts` (`planSuiteBatches`, `classifyPlaywrightReport`); server `commands/suite-jobs.ts` (`suiteJobPass` → `dispatchSuiteJob` builds the `suite.run` payload; `applySuiteJobResult` re-checks the verdict); runner `checks/suite-jobs.ts` (`SuiteJobs.runPlaywrightSuite`); runner `shifts/suite-results.ts` (`suiteJobInstructions`, `suiteJobNoteBlock`); web `components/SuiteRunsPanel.tsx` | `suiteJobPass` gives every suite card at Test one job, whatever created it. The payload already has `suites[].projects` (a target allow-list, "GWP-384"), `suites[].dockerProjects` and `excluded: [{name, reason}]`, and the summary has `excluded`, `notRun` and `docker {available, reason}`. The server sends `excluded: []` and never sets `projects` today. |
| Job listing | `checks/suite-jobs.ts` `LIST_REPORTER`: a runner-owned reporter run as `playwright test -c <cfg> --list --reporter=<job>/list-reporter.mjs` in the job's test copy. It writes `{metadata: config.metadata, projects: [{name, dependencies, teardown}], tests: [{project, file, title}]}` | Not `--reporter=json`. It does **not** write each project's own `metadata`. |
| Job Docker handling | `dockerReason` (= `!payload.allowDocker` or `dockerOff()` not empty) → every `runsIn: 'docker'` batch ends `not_run` with "not run: no Docker (...)"; `suiteJobVerdict` treats those not-run tests as accounted for | Docker membership = `suite.dockerProjects ?? config.metadata.dockerProjects`. GWP's `e2e/playwright.config.ts` already sets `metadata.dockerProjects: DOCKER_PROJECTS` (commit 3fdd93e61). |
| Job batching | `planSuiteBatches(listing, {projects})`: `projects` restricts the **targets**; each batch runs `--project=` for every project of its targets' dependency closure (`runProjects`); only target tests are counted | Turning an area off removes it from the targets. If a selected area depends on it, it still runs as a prerequisite and is not counted. |
| E2E areas (card testing) | `packages/shared/src/cards/lean-v6.ts` `E2eAreaMapSchema`, `deriveE2eAreas`, `selectE2eSpecs`; `apps/runner/src/testing/e2e-areas.ts` | These areas pick specs for one card's tester. They know nothing about Playwright project dependencies. Not used by the job. |
| GWP's E2E config | `e2e/playwright.config.ts`: about 112 named projects with stateful `dependencies` chains; `DOCKER_PROJECTS` (6 projects) declared in `metadata.dockerProjects` | Docker journeys are part of GWP's full suite today. |
| Hosted build | `e2e/hosted-global-setup.ts` and `support/tls-proxy.ts` serve a separate *hosted* Playwright config. No GuildwiseHQ project in `playwright.config.ts` needs the hosted build. | The hosted build is not part of GWP's end-to-end run today. |
| Desktop app | `apps/desktop` (Electron). CI runs its tests on merge. | No GWP Playwright project drives it today. |

### 2.2 Consequences

1. **Per-area selection must be by Playwright project.** GWP's projects depend on each other's state. The job already
   runs a project's whole closure, so turning off an area that a selected area depends on cannot remove its tests. The
   design reports such an area as "ran as setup for ..." and never hides it.
2. **The area list must come from the repository** (constraint). The job already lists the projects in its test copy with
   its own reporter. The server never sees the repository, so the runner reports a catalog of areas from that listing after
   each job, and the panel shows the last catalog.
3. **Docker, hosted and desktop membership must be declared by the repository.** Docker is already declared
   (`dockerProjects`, from the suite setting or `config.metadata.dockerProjects`). Hosted and desktop membership is declared
   per project in Playwright `metadata.regression`, which the job's list reporter must start writing (4.3.1).

## 3. Options compared

| Topic | Option | Verdict |
|---|---|---|
| Storing area choices | (a) allow-list of areas on; (b) **deny-list `e2eAreasOff`** | **(b)**: a new area in the repository runs by default. A null setting means "everything on", so no migration step is needed. Because the server cannot turn a deny-list into the job's allow-list `suites[].projects` (it does not know the areas), the runner computes it from the listing (4.3.2). |
| Area source | (a) existing E2eArea map (spec globs); (b) **the Playwright projects of the job's own listing**, falling back to (a)-style spec folders for a `kind: 'command'` suite | **(b)**: it is the unit the job batches by and keeps dependencies intact. No second listing run. |
| Part membership | Docker: **the landed `dockerProjects` rule** (suite setting, else `config.metadata.dockerProjects`), plus any project with `metadata.regression.part: 'docker'`. Hosted and desktop: **per-project `metadata.regression.part`**. | It lives in the repository's test configuration. GWP already declares its Docker projects, so no E2E file change is needed. An `e2e/areas.json` `parts` key was rejected: that file overrides the project's server-side `e2e_areas` mapping. |
| When the scope applies | (a) read the project setting whenever needed; (b) **snapshot on the suite card at spawn** | **(b)**: a setting change during a run does not change what that run must report or pass. A card with no snapshot (spawned before the release) uses the live setting. |
| Defaults (requirement 2) | Docker journeys: **on**, because they are part of GWP's full suite today (`metadata.dockerProjects`, the job runs them when Docker is allowed). Hosted build: **off**, because no GuildwiseHQ full-suite project uses it. Unit suites: **off** (CI). Desktop app: **off** (CI). E2E: **all areas on**. | As stated. These go in the help article. |
| Which flows use the scope | Only suite cards (`isSuiteCard`: origins `regression` and `full_suite`). A builder's handoff unit runs, post-merge suites, the per-card tester E2E selection and CI **do not change**. | This meets "Must not change what CI runs on merge". |

## 4. Design

### 4.1 Data model (packages/shared)

New file `packages/shared/src/runs/regression-scope.ts`, exported from the index next to `runs/integration.ts`:

```ts
export const REGRESSION_PARTS = ['e2e', 'docker', 'hosted', 'units', 'desktop'] as const;
export type RegressionPart = (typeof REGRESSION_PARTS)[number];
export const REGRESSION_PART_LABEL: Record<RegressionPart, string> = {
  e2e: 'End-to-end projects', docker: 'Docker journeys', hosted: 'Hosted build', units: 'Unit suites', desktop: 'Desktop app',
};

/** The project setting "What the regression runs". Stored as null until changed: null means these defaults. */
export const RegressionScopeSchema = z.object({
  e2e: z.boolean().default(true),
  /** E2E areas (Playwright projects of part `e2e`) turned off; names compared case-insensitively. Deny-list: new areas run. */
  e2eAreasOff: z.array(z.string().trim().min(1).max(120)).max(200).default([]),
  docker: z.boolean().default(true),   // part of the full suite today (design GWP-384 section 3)
  hosted: z.boolean().default(false),
  units: z.boolean().default(false),   // CI runs them on every merge
  desktop: z.boolean().default(false), // CI runs them on every merge
});
export type RegressionScope = z.infer<typeof RegressionScopeSchema>;
export const REGRESSION_SCOPE_DEFAULT = RegressionScopeSchema.parse({});
/** Stored value (null, old or invalid) → an effective scope; never throws. */
export const regressionScopeOf = (v: unknown): RegressionScope =>
  RegressionScopeSchema.safeParse(v ?? {}).data ?? REGRESSION_SCOPE_DEFAULT;

/** What a Playwright project declares about itself: `metadata: { regression: {...} }` in the repository's config. */
export const RegressionProjectMetaSchema = z.object({
  part: z.enum(['docker', 'hosted', 'desktop']),
  /** Executables that must be on PATH (for example `xvfb-run`). */
  requires: z.array(z.string().regex(/^[A-Za-z0-9._-]+$/)).max(10).default([]),
  /** A loopback URL that must answer 2xx before the project runs (the hosted build's health URL). */
  healthUrl: z.string().url().optional(),
});

/** The areas of one repository, as the runner listed them in the latest job. */
export const RegressionCatalogAreaSchema = z.object({
  name: z.string().max(120),   // project names are up to 120 in the suite-job schemas
  part: z.enum(['e2e', 'docker', 'hosted', 'desktop']),
  dependencies: z.array(z.string().max(120)).max(50).default([]),
  /** A teardown project belongs to its setup project: hidden in the panel, follows its setup. */
  teardownOf: z.string().max(120).optional(),
  tests: z.number().int().min(0).optional(),
});
export const RegressionCatalogSchema = z.object({
  repoId: z.uuid(), commit: z.string().max(64), listedAt: z.iso.datetime(),
  source: z.enum(['playwright', 'command']),   // 'command': a non-Playwright suite, one area per suite
  areas: z.array(RegressionCatalogAreaSchema).max(500),
});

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
  /** `true`: selected in the setting but could not run here → shown as "not run". */
  selected: z.boolean(),
  detail: z.string().max(300).optional(), // "no Docker (this computer: ceiling)", "http://127.0.0.1:4710/api/health did not answer"
});
export const RegressionScopeReportSchema = z.object({
  scope: RegressionScopeSchema,
  ran: z.array(z.object({ part: z.enum(REGRESSION_PARTS), name: z.string().max(120) })).max(500),
  /** Areas that are off but ran anyway because a selected area depends on them (not counted). */
  ranAsSetup: z.array(z.object({ name: z.string().max(120), neededBy: z.array(z.string().max(120)).max(20) })).max(200),
  excluded: z.array(RegressionExclusionSchema).max(500),
  /** A runner too old to apply the scope ran every area: said in the report, never silent. */
  notApplied: z.string().max(300).optional(),
});
```

Pure functions in the same file, each with unit tests:

- `regressionUnitSuites(settings, repoId, scope)`: `unitSuites(settings, repoId)` keeping a suite when it is a desktop suite and `scope.desktop` is on, or when it is a plain unit suite and `scope.units` is on. A suite is a desktop suite when `regressionPart === 'desktop'`.
- `excludedUnitSuites(settings, repoId, scope, ciCovered: boolean)`: one exclusion per configured unit suite that is off. The reason is `covered_by_ci` when `ciCovered`, otherwise `off_in_setting`.
- `validateRegressionScope(next, previous, catalogs)`: lists problems. An area name **newly added** to `e2eAreasOff` that is in no catalog area of part `e2e` (case-insensitive) is `unknown area "<name>"`. A name with no catalog at all gets `no E2E areas listed yet: run the full suite once`. Names already stored are not re-checked, so an area that left the repository never blocks a save. The function also removes duplicates and sorts.
- `catalogFromListing(listing, opts)`: builds the catalog from the job's listing (4.3.1). It takes `dockerProjects` (the landed rule) and each project's `regression` metadata. A project is `docker` when it is in `dockerProjects` or declares `part: 'docker'`. Otherwise it takes its declared part, or `e2e` when it declares none or the metadata is invalid (the invalid case adds a warning). Test counts come from `listing.tests`, and `teardownOf` from `teardown`.
- `planRegression(scope, catalog, availability)` returns `{ projects: string[]; report: RegressionScopeReport }`.
  - `projects` is the allow-list for `planSuiteBatches(listing, { projects })`: part `e2e` areas that are on, plus every area of an `on` part, minus areas whose availability check failed. Teardown projects are left out, because the planner adds them through the closure.
  - **Docker is the exception:** selected Docker areas stay in `projects` even when Docker is not available. The landed job then turns their batches into `not_run` "not run: no Docker (...)" rows, which `suiteJobVerdict` already accounts for. The report adds one `not_available`, `selected: true` row for the part, with the job's `dockerReason` as detail.
  - `ranAsSetup` holds the off areas that a selected project depends on, directly or transitively.
  - `excluded` holds: an `off_in_setting` row per off part (with its area names in `detail`) and per off e2e area that is not in `ranAsSetup`; a `not_available` row with `selected: true` per selected hosted or desktop area whose check failed, and for the Docker part as above; and the unit-suite and desktop-suite rows (`covered_by_ci` / `off_in_setting`) that the server supplies.
- `renderExcludedSection(report): string[]`: the lines of an "Excluded" section, one per exclusion: `- Docker journeys: not run (not available on this computer: no Docker (this computer: ceiling))` or `- Area "storage": off in project setting`. It adds a "Ran as setup" line when needed, and the `notApplied` line when set. The runner (tester note), the server and the web all use it.

Also in `IntegrationSuiteSchema` (`runs/integration.ts`): add an optional field `regressionPart: z.literal('desktop').optional()`, allowed only on `kind: 'unit'` (add a `validateIntegrationTests` problem for other kinds). This lets a project mark a unit suite as the desktop app's suite. It is optional and defaults to absent, so existing settings parse unchanged.

### 4.2 Server (apps/server)

1. **Migration** `apps/server/migrations/3058_regression_scope.sql` (3057 is taken twice on development; use the next free number when building):
   ```sql
   ALTER TABLE projects ADD COLUMN IF NOT EXISTS regression_scope jsonb;            -- null: defaults
   ALTER TABLE projects ADD COLUMN IF NOT EXISTS regression_scope_changed_by uuid;
   ALTER TABLE projects ADD COLUMN IF NOT EXISTS regression_scope_changed_at timestamptz;
   CREATE TABLE IF NOT EXISTS regression_catalogs (
     project_id uuid NOT NULL, repo_id uuid NOT NULL, commit text NOT NULL, source text NOT NULL,
     areas jsonb NOT NULL, listed_at timestamptz NOT NULL, PRIMARY KEY (project_id, repo_id));  -- no FKs (projection rebuild)
   ```
   Add `regression_catalogs` to the projection table list in `projections/index.ts`, as `suite_jobs` and `regression_loops` are.
   Existing projects keep `regression_scope = NULL`, which gives the default with no data step. Their next regression
   runs no unit suites and no desktop app.
2. **Events** (`packages/shared/src/events/project.ts`):
   - `ProjectRegressionScopeSet { projectId, scope: RegressionScopeSchema, by: Id }`
   - `RegressionCatalogListed { projectId, repoId, catalog: RegressionCatalogSchema }`
   Projections (`projections/projects.ts`): the first writes `regression_scope` and `changed_by` / `changed_at`, with
   `changed_at` set to the event's recorded time, in the same way as `merge_large_changed_at`. The second upserts
   `regression_catalogs`. Add `ProjectRegressionScopeSet` to the list in `dispatcher/dispatcher.ts` only if
   `ProjectRegressionLoopSet` is listed there for a reason that also applies here.
3. **Command** `setRegressionScope(ctx, user, org, projectId, scope)` in `commands/projects.ts`, beside `setFullSuite`:
   - Same permission check as `setFullSuite`. Optionally extract the `loadManaged` helper from lean-project into a shared place and use it for all three setters.
   - `validateRegressionScope(scope, stored, catalogs)` → `unprocessable('unknown_area', problems.join('; '))`.
   - Return without an event when the normalised scope equals the stored effective scope. Otherwise append `ProjectRegressionScopeSet` with `userActor(user.id)` and `projectScope(...)`.
4. **Route** `PUT /api/projects/:id/regression-scope`, body `SetRegressionScopeRequestSchema = { scope: RegressionScopeSchema }`, using `requireOrg` and returning `getProjectDetail` (copy the full-suite route).
5. **DTO** (`api/projects.ts` + `toProjectDto`):
   - `regressionScope: RegressionScopeSchema` (always effective, via `regressionScopeOf`)
   - `regressionScopeChanged: { byName, at } | null`
   - `regressionCatalogs: Array<RegressionCatalog & { repoName: string }>`, loaded in `getProjectDetail`, not in the list query.
6. **Snapshot on suite cards.** Every suite-card spawn writes `fields.regressionScope = regressionScopeOf(project.regression_scope)`:
   - `regressionRunEvents` (this covers schedules, phase follow-ups and the regression-loop requeue; a requeue is a new card and takes the current setting)
   - `requestFullSuite`
   - the finalize full-suite spawn

   Helper `effectiveScope(card, project)` returns `card.fields.regressionScope ?? project.regression_scope ?? default`, parsed with `regressionScopeOf`. `dispatchSuiteJob` and `checksBrief` both read it, so the job and the tester's unit suites follow the same snapshot.
7. **Unit suites follow the scope:**
   - `runner-gateway/brief.ts` `checksBrief`: `let regression = suiteCard ? regressionUnitSuites(s, repo, effectiveScope(card, project)) : []`. The builder `units`, the tester `guardSuites` and the GWP-118 `handoffUnfinished` merge stay unchanged.
   - `commands/test-environments.ts`: the suite-card branches that call `unitSuites` (`openUnits` / `openUnitSuitesOf` and the `aom test suite` unit check) use `regressionUnitSuites`. Suites that are off are never awaited.
   - A report for a configured unit suite that is off is refused: `"<name>" is off for this run (What the regression runs): it is not reported`.
   - Post-merge suites (`post-merge-suites.ts`, `post-merge-bugs.ts`) are **not** changed.
8. **"Covered by CI".** `ciCovered(tx, projectId, repoId)` is true when the server knows CI for the repository: an approved CI definition, or a CI run on record. Use the existing CI facts (`latestCiResult` / CI definitions); the builder picks the accessor. When there is no reliable source it returns false, and the reason falls back to "off in project setting". It applies only to unit suites and the desktop app.
9. **Job hand-off (revised for the landed GWP-383 code).**
   - **Payload** (`dispatchSuiteJob` in `commands/suite-jobs.ts`, `SuiteJobPayloadSchema`): add the optional field `scope: RegressionScopeSchema` (the card's `effectiveScope`). Fill the existing `excluded` slot with the server's rows, and widen its item schema to `RegressionExclusionSchema`. Keep `name` and `reason` readable by an older runner: `name` is the area or suite name or the part label, and `reason` is the reason text. Do **not** set `suites[].projects` on the server: the server does not know the areas, and the runner turns the deny-list into that allow-list (4.3.2).
   - **Capability.** A runner that applies the scope advertises `suite-job-scope:1` next to `SUITE_JOB_CAPABILITY`. `capableWorkstation` prefers such a workstation. When the job goes to an older runner, the server still sends the payload (it ignores `scope`, and zod strips the field) and records `notApplied: "the Guildwise app on <computer> is too old to apply 'What the regression runs': every end-to-end area ran"` in the stored scope report. Unit suites follow the scope either way, because the server filters them.
   - **Summary** (`SuiteJobSummarySchema`): add the optional fields `scopeReport: RegressionScopeReportSchema` and `catalog: RegressionCatalogSchema`. Both are optional, so a summary from an older runner still parses. Note: `z.object` strips unknown keys, so the fields must be in the schema, or `applySuiteJobResult` drops them. Keep filling the existing `excluded: [{name, reason}]` from `scopeReport.excluded` (rendered), for readers that only know that field.
   - **Result** (`applySuiteJobResult`): when the summary carries `catalog`, append `RegressionCatalogListed` in the same transaction as `SuiteJobFinished`. When the job ran on an older runner, add the server-side `scopeReport` (server rows plus `notApplied`) to the stored summary.
   - **Verdict.** `suiteJobVerdict` keeps its rules. One addition: when `scopeReport` shows that the scope selected no end-to-end area at all, `counts.total === 0` is not `incomplete`. It is `passed`, with the headline "No end-to-end areas selected". Otherwise the tester's `aom test pass` would be refused forever on a units-only scope. A selected part that is not available never adds passed tests: Docker batches are `not_run` (already accounted for by the verdict), and hosted and desktop areas are not batched. The headline says "Passed, N parts not run" whenever `scopeReport.excluded` has `selected: true` rows.
   - **Where the report appears.** The server posts no job-finished card message (GWP-383 has none), so the Excluded section goes where the job result already goes:
     - `suiteJobBrief` (`brief.ts`): add `excluded: string[]` (the `renderExcludedSection` lines, capped at 200) to `brief.suiteJob` (`protocol/runner.ts`).
     - Runner `shifts/suite-results.ts`: `suiteJobInstructions` adds "Excluded: …" to the tester's prompt, and `suiteJobNoteBlock` appends an "Excluded" section to the fail or pass note. That note is the stored regression report (`suiteOutcomeEvents`).
     - Web `SuiteRunsPanel` (4.4.3).
   - **No job.** When a suite card has no job (no capable workstation, or verdict `no_suite`), the brief still carries the server-side rows, as `suiteScopeExcluded: string[]`, and the runner appends them to the note. Every regression report then has the section.

### 4.3 Runner (apps/runner) (revised for the landed GWP-383 code)

1. **Listing and catalog** (in `checks/suite-jobs.ts`; no second listing run):
   - Extend `LIST_REPORTER`'s project map with `regression: p.metadata?.regression ?? undefined`. Write only that key, so the listing stays small and other project metadata is not copied.
   - Extend the `raw` type in `runPlaywrightSuite` to match, and validate each project's `regression` with `RegressionProjectMetaSchema`. Invalid metadata counts as part `e2e` and adds a warning to `summary.prepare` or the scope report detail.
   - Call `catalogFromListing(listing, { dockerProjects })`, using the `dockerProjects` the job already computes (`suite.dockerProjects ?? metaDocker`).
   - A `kind: 'command'` suite gives one catalog area per suite (`source: 'command'`, part `e2e`). It runs whole when on and is excluded as a whole when its name is in `e2eAreasOff`.
2. **Planning.** In `runPlaywrightSuite`, between the listing and `planSuiteBatches`:
   - With `p.scope` absent (an older server), nothing changes.
   - Otherwise: `availability = await probeAvailability(catalog.areas, dockerReason)` → `planRegression(p.scope, catalog, availability)` → `planSuiteBatches(listing, { …, projects: plan.projects })`.
   - The planner already counts only targets, and runs the dependency closure with `--project=`. An off area that a selected area needs runs as a prerequisite, is not counted, and appears in `ranAsSetup`.
   - Write `scope-report.json` next to `plan.json`. On `resume: true`, reuse both, so a resumed job reports the same scope.
   - `finish` puts `scopeReport` (with `p.excluded` merged in) and `catalog` into the summary, and fills the legacy `excluded` from it.
   - When the scope selects no area, `planSuiteBatches` returns no batches: the job runs no E2E and says so ("No end-to-end areas selected"). The unit suites selected by the scope still run in the tester shift.
3. **`probeAvailability(areas, dockerReason)`** (new, `checks/regression-scope.ts`) runs once per distinct need:
   - Docker: **reuse the job's `dockerReason`**. It does no check of its own, and Docker areas stay in the plan (see 4.1).
   - `requires`: `command -v` for each executable, run in the same launch environment as the batches.
   - `healthUrl`: one GET with a 5 s timeout, allowed only to loopback hosts. Anything else is refused with the detail "health URL must be loopback".

   It returns `{ ok, detail }` per area.
4. **`RegressionUnits`** (`checks/regression-units.ts`) needs no change in its selection: it runs the filtered list it is given. A suite that cannot start already ends as `error` with "could not run: ...", and `failSections()` turns it into "did not produce a result", never a pass. Add one test that an empty list starts nothing and that `passProblem()` returns null. `isUnitSuite` stays as it is: the server refuses reports for suites that are off (4.2 step 7).
5. **Capability.** Advertise `suite-job-scope:1` in `runner.ts`, next to `SUITE_JOB_CAPABILITY`.

### 4.4 Web (apps/web)

1. New `components/RegressionScopePanel.tsx`, rendered in `pages/ProjectSettings.tsx` in `<div id="regression-scope">`, directly after the `#full-suite` block (which holds `FullSuitePanel` and `SuiteRunsPanel`), under the same `repoUi` condition and the same `canChange`.
   - Heading "What the regression runs".
   - One checkbox per part, each with its areas listed below it:
     - **End-to-end projects**: a checklist of `e2e` areas from `regressionCatalogs`, with test counts. An off area that a selected area depends on shows "runs anyway as setup for: X". A stored off area that is no longer in the catalog shows "no longer in the repository" with a remove control.
     - **Docker journeys**, **Hosted build** and **Desktop app**, each listing its areas or suites, or "none declared in this repository".
     - **Unit suites**, with the note "CI runs these on every merge".
   - Footer: "Listed from <repo> at <short sha>, <date>", or, with no catalog, "The list of areas appears after the first full-suite run. Until then all areas run." Also "Last changed by <name>, <date>".
   - One **Save** button sends the whole scope. Non-managers see the read-only note copied from FullSuitePanel. Errors show in an `ErrorBox`.
2. `api/queries/projects.ts`: `useSetRegressionScope(id)` → `put('/projects/${id}/regression-scope', { scope })`, invalidating the project detail query like `useSetFullSuite`.
3. Run view: `components/SuiteRunsPanel.tsx` (GWP-383). Under the existing "not run" list of a final run, render an "Excluded" list from `summary.scopeReport` with the `renderExcludedSection` text (fall back to `summary.excluded` when `scopeReport` is absent). Selected-but-unavailable rows get a neutral "Not run" badge, never green. The run's status badge text follows the headline in 4.2.9. Extend the run type in `api/queries/projects.ts` (`useSuiteRuns`) with the optional field.
4. Help: in `help/articles/testing-and-finalization.md` `#full-suite`, add a subsection "What the regression runs". It covers:
   - the parts and their defaults (E2E all areas on; Docker journeys on; hosted build off; unit suites and desktop app off, because CI runs them on every merge);
   - who can change the setting;
   - the per-area deny-list (new areas run);
   - that an area another area needs runs as its setup;
   - the three reasons;
   - how a repository declares its parts: Docker through `metadata.dockerProjects` (or a suite's Docker projects), hosted and desktop through `metadata: { regression: { part } }` on a project.

   Also correct line 86 ("On a regression or full suite card the runner also runs every confirmed unit suite in full"): unit suites run on a suite card only when "Unit suites" is on. Regenerate the assistant pack topic (`apps/server/src/assistant/pack/topics/testing-and-finalization.md`, `pnpm --filter @aom/server assistant:pack`), as GWP-383 did.

### 4.5 GWP's own repository

**No E2E change is needed** (revised). GWP-383 already declared the Docker projects in `e2e/playwright.config.ts`
(`metadata.dockerProjects: DOCKER_PROJECTS`), and the job reads that. GWP has no hosted or desktop projects in that
config, so nothing else is tagged.

## 5. Acceptance criteria → design

| AC | Where |
|---|---|
| Panel with E2E per area, Docker, hosted, units, desktop | 4.4.1 `RegressionScopePanel` beside FullSuitePanel / SuiteRunsPanel; areas from `regressionCatalogs` (4.2.5), built by the runner from the job's own listing (4.3.1) |
| Default for a project that never set it | `regression_scope` null → `REGRESSION_SCOPE_DEFAULT`: E2E all on, Docker on, hosted off, units off, desktop off (4.1, 4.2.1). No migration step. |
| Only org manager / project owner; recorded with actor | `setRegressionScope` uses the setFullSuite rule → `forbidden`; `ProjectRegressionScopeSet {by}` with `userActor`; `regressionScopeChanged {byName, at}` (4.2.2–4.2.5) |
| Runs only selected parts and areas; one area off removes exactly its tests | `planRegression` → `planSuiteBatches(listing, { projects })`: only targets are counted (4.3.2); unit suites filtered in the brief and pass gate (4.2.7). An area another selected area depends on is reported as "ran as setup", never silently. |
| Report lists every excluded part and area with its reason | `RegressionScopeReport.excluded` + `renderExcludedSection` in the tester prompt and the stored note (`suiteJobNoteBlock`), and in SuiteRunsPanel (4.2.9, 4.4.3) |
| Selected but unavailable → "not run" with reason, not passed | Docker: the landed `not_run` batches + a `not_available`, `selected: true` row; hosted/desktop: `probeAvailability` → never batched; headline "Passed, N parts not run"; unit suites that cannot start → `error`, never pass (4.1, 4.2.9, 4.3) |
| Help article | 4.4.4 |

## 6. Tests (builder)

- **packages/shared:**
  - `regressionScopeOf(null)` gives the default; an invalid stored value gives the default.
  - `validateRegressionScope`: an unknown new area is rejected; a stale stored area is kept; no catalog → problem.
  - `catalogFromListing`: `dockerProjects` and `part: 'docker'` both give part docker; hosted and desktop metadata; invalid metadata → e2e + warning; teardown.
  - `planRegression`: one area off removes exactly that project from `projects`, and `planSuiteBatches` then counts none of its tests; a needed dependency goes to `ranAsSetup`; part off → one exclusion; Docker selected and unavailable → kept in `projects` + a `not_available` row; hosted unavailable → not in `projects` + a `not_available`, `selected: true` row; teardown follows its setup.
  - `suiteJobVerdict`: nothing selected → passed; a selected Docker part with no Docker still follows the landed rule.
  - `regressionUnitSuites`: units off → none; desktop-tagged follows `desktop`.
  - `renderExcludedSection` text, including all three reason wordings, "Ran as setup" and `notApplied`.
  - `SuiteJobSummarySchema` keeps `scopeReport` and `catalog`, and still parses a summary without them.
- **apps/server:**
  - `setRegressionScope`: owner and org Admin allowed, member forbidden, unknown area → 422, event has `by`, no-op when equal.
  - Suite-card spawns carry the snapshot.
  - `dispatchSuiteJob` sends `scope` and the server exclusions.
  - `applySuiteJobResult` appends `RegressionCatalogListed` and stores `scopeReport`.
  - An older runner → `notApplied` in the stored report.
  - `checksBrief` sends no `regressionUnits` under the default.
  - `suiteJobBrief` carries `excluded`.
  - `openUnitSuitesOf` ignores suites that are off.
  - `aom test suite` for a suite that is off is refused.
  - `covered_by_ci` when CI is known.
  - The catalog projection upserts.
- **apps/runner:**
  - `SuiteJobs` with a fake listing that includes `regression` metadata and a scope with one area off: the batch argv has no `--project=` for that area unless it is a dependency.
  - The summary carries `scopeReport` and `catalog`.
  - Resume reuses `scope-report.json`.
  - No `scope` → unchanged behaviour.
  - `probeAvailability`: a non-loopback health URL is refused; a missing executable → not available.
  - `RegressionUnits` with an empty list starts nothing.
  - `suiteJobNoteBlock` and `suiteJobInstructions` include the Excluded lines.
- **apps/web (vitest + testing-library):**
  - `test/regression-scope-panel.test.tsx`:
    - defaults are shown, and the areas from the catalog are listed;
    - unticking an area and saving sends `e2eAreasOff`;
    - read-only for non-managers;
    - the no-catalog message;
    - the "runs anyway as setup" hint.
  - `test/suite-runs-panel.test.tsx`: the Excluded list and the "Not run" badge.
- **Left for the tester:** the manual run on GWP from the card's test plan. No E2E file change.

## 7. Risks

- **Listing reporter field.** `config.projects[].metadata` is available to a reporter's `onBegin` (a `FullProject` has
  `metadata`). Check it on the pinned Playwright version with the real listing before relying on it. The Docker part does
  not depend on it, because it uses `metadata.dockerProjects`.
- **Dependency chains.** On GWP almost every project depends on `auth` / `intake`. Turning those off removes nothing, and
  the panel and report say so. This is correct behaviour, but the owner should know it, so the help article explains it.
- **Default change.** Today unit suites run on every suite card; after this change they do not, by design (CI runs them).
  The help article says so.
- **Mixed versions.** An older runner ignores `scope` and runs every area. The server reports that as `notApplied`, never
  silently, and still filters unit suites.
- **Multi-repo projects.** Area names apply across the project's repositories. A name in two repositories is turned off
  in both (documented).
- **GWP-385** (the "sandbox only" section) comes after this card and should add its section next to
  `renderExcludedSection` in `suiteJobNoteBlock` and SuiteRunsPanel.

## 8. Assumption review against the landed GWP-383 code (2f4ef5694)

| # | Assumption | Result | What changed in this design |
|---|---|---|---|
| 1 | The job has a server-sent start payload and returns a structured summary; this card adds `scope`/`serverExclusions` and `scopeReport`/`catalog` | **Revised** | The payload and summary exist (`SuiteJobPayloadSchema`, `SuiteJobSummarySchema`). They already have `excluded` slots and `suites[].projects`, and the server sends both empty. The server exclusions go into the existing `excluded` slot (widened item schema) instead of a new `serverExclusions` field. Only `scope` is added to the payload, because the server cannot fill `projects` from a deny-list. The summary gets optional `scopeReport` and `catalog`, which must be in the zod schema because unknown keys are stripped. Added a `suite-job-scope:1` capability with `notApplied` for older runners. New: a nothing-selected job must not become `incomplete` (4.2.9). |
| 2 | The job batches named Playwright projects in a test copy and can run `playwright test --list --reporter=json` | **Revised** | The job batches named projects (`--project=` per closure project). It lists with its **own** reporter, which does not write per-project metadata. The catalog is now built from that listing, with the reporter extended by `regression` metadata, not from a second `--reporter=json` run. Docker membership uses the landed `dockerProjects` rule. `planRegression` feeds the landed `planSuiteBatches(…, { projects })`, which already counts only targets. |
| 3 | The job detects Docker and reports "not run: no Docker" | Confirmed | `dockerReason` + `not_run` Docker batches + `suiteJobVerdict` accounting. `probeAvailability` reuses `dockerReason`, and selected Docker areas stay in the plan so this path reports them. |
| 4 | Unit suites on a suite card reach the runner as a server-built list | Confirmed | `checksBrief` still sends `regressionUnits = unitSuites(s, repo)`, and `RegressionUnits` runs it. The filter goes there as designed. |
| 5 | The result is shown in FullSuitePanel or a run view built by GWP-383 | **Revised (place only)** | The run view is `SuiteRunsPanel` under `#full-suite`. GWP-383 posts no job-finished card message; the report reaches the card through the tester's note (`suiteJobNoteBlock`) and prompt (`suiteJobInstructions`) from `brief.suiteJob`. The Excluded section goes there, plus `suiteScopeExcluded` for cards without a job. |
| 6 | Suite cards are created only by `regressionRunEvents`, `requestFullSuite`, the finalize spawn and the loop requeue | Confirmed | No new spawner. The requeue, schedules and phase follow-ups all call `regressionRunEvents`. `suiteJobPass` adds a job to every suite card but creates no card. |

Also revised as a consequence of 2: the E2E config change for the tester (old 4.5) is dropped. GWP-383 already declared
`metadata.dockerProjects` in `e2e/playwright.config.ts`.
