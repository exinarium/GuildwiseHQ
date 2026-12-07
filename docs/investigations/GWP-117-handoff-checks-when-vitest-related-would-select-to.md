# GWP-117: Handoff checks: narrow a unit run when `vitest related` would select too much of the suite

## Question

At a builder's handoff the runner runs each unit suite's `handoffCmd` (`vitest related --run {files}`,
`jest --findRelatedTests {files}`) over the changed files of that suite. When a changed file is imported, directly or
through other files, by most of the suite (`apps/server/src/projections/index.ts`, `queries/desk.ts`, `commands/shifts.ts`,
`finalize.ts`, `approval.ts`), the related run is close to the whole suite (610 test files in `apps/server`). It does not
fit the handoff time and the handoff is refused with only passes in the log (GWP-78, 79, 83, 92, 97; ten ledger decisions
where the owner had to waive or re-run).

How can the runner tell, cheaply and without running tests, that the related selection is too wide, and what should it run
instead?

## Findings

### How the handoff unit run works today

- `apps/runner/src/checks/units.ts` `handoffUnitRuns()` maps the changed paths to the deepest unit suite folder and puts
  them, relative to that folder, in place of `{files}`. More than `UNIT_FILES_MAX` (200) files, or a `{files}` token inside
  another argument, runs the suite's whole `cmd` (`whole: true`). Nothing counts the selection: the test runner selects.
- `apps/runner/src/checks/run.ts` `runHandoffChecks()` turns each `UnitRun` into a `Job`; `runGroup()` launches it in the
  check sandbox, judges it with `judgeUnit()` / `failingTestFiles()` / `countsText()` and pushes one `CheckEvidence`.
  The summary of each result feeds three places:
  - the refusal text (`refusalText()`, uses `ev.summary`), which the builder sees when refused;
  - the accepted handoff line (`summary`, "Checks: ... passed"), which `supervisor.ts` (~5741) appends to the handoff note;
  - the stored check results (`StoredBuildEvidence.checks`), shown on the card and the owner approval through
    `checkEvidenceRows()` (`result: x.summary`), and in later briefs through `checkEvidenceLines()` in
    `packages/shared/src/prompt/shift-prompt.ts`. That one prints only "passed (measured by the runner)" for a pass and
    drops the summary.
- `CheckEvidenceSchema` (`packages/shared/src/cards/lean-v6.ts:83`) is a plain `z.object`, so an older server strips an
  unknown key and keeps the rest. A new optional field cannot break an older server (unlike a new status, see "Release
  order" in docs/RUNNER.md).

### How `vitest related` selects (vitest 4.1.12, the version installed)

`VitestSpecifications.filterTestsBySource()` (vitest `dist/chunks/cli-api.*.js`):

1. If a related path matches `forceRerunTriggers` (default `**/package.json/**`, `**/vitest.config.*/**`,
   `**/vite.config.*/**`), every test file runs.
2. Otherwise each test file is transformed (not executed) and its **whole transitive import graph** is walked, skipping
   `node_modules`. A test file is selected when it is a related path itself or any file in its graph is.

So the selection is "test files that reach a changed file through imports". Type-only imports are erased by the transform
and do not count. `jest --findRelatedTests` does the same through its own dependency map.

### What the GWP-79-like change would select (measured read-only on this branch)

`apps/server`: 610 test files. Test files that import the file **directly** (first level, `../src/<file>`):

| changed file | direct importers |
| --- | --- |
| `commands/shifts.ts` | 2 |
| `commands/finalize.ts` | 4 |
| `commands/approval.ts` | 1 |
| `commands/devops.ts` | 9 |
| `queries/desk.ts` | 5 |
| `projections/index.ts` | 35 |

The transitive selection over the same files is most of the suite (the ledger and the logs agree). The narrowed run is 7
files for GWP-79 instead of ~600, well inside a 5–10 minute handoff timeout.

All `apps/server` and `apps/runner` tests import project code through relative specifiers (`../src/x.ts`,
`./helpers/app.ts`, `import('../src/...')`); the other imports are `vitest`, `node:*` and `@aom/shared`. No path aliases.
Every suite's vitest config uses `include: ['test/**/*.test.ts']`.

### Does "the full suite runs in Test" hold?

Only partly. A builder's handoff runs unit tests; "Testers never get unit suites" (docs/RUNNER.md). The whole unit suites
run in the background on **regression and full-suite cards** (`regressionUnits`, `apps/server/src/runner-gateway/brief.ts`
~484), and in CI, not in the Test stage of an ordinary card. The card fixes the note text, so the design keeps it word for
word. The docs paragraph should say where the whole suite really runs (see "Docs"). If the owner wants the note text
changed, that is a one-constant edit later.

## Options

### Finding the would-be selection

| | A. Static import scan in the runner (recommended) | B. Ask the tool (`vitest list --filesOnly`, `jest --listTests --findRelatedTests`) |
| --- | --- | --- |
| Cost | Reads the suite folder's source files once, regex per file: well under a second for `apps/server` | A second sandboxed launch. vitest transforms every test file's graph (seconds to tens of seconds) |
| Generic | Any JS/TS suite. A suite with no JS/TS test files gets no estimate and runs as today | One command per tool. `vitest list` has no `related` CLI option (`related: null` in its CLI config) |
| Accuracy | An approximation of vitest's graph (relative imports, type-only imports skipped) | Exact |
| Testable | Pure function over a fixture folder, no tool needed | Needs the real tool in the test |
| Failure mode | Misses aliases or misreads text, so it under-counts and **runs as today**. Over-counting narrows: the run is smaller, never wrong | A failing list command needs its own error path |

The constraint "must not run the tests and must be cheap compared with the run" rules out B for vitest in practice, and B
would add a second launch to the time budget. **A** fails safe. The exact count is not needed: it only picks between two
correct runs.

### What to run when narrowed

The card fixes this: first-level importers plus test files named after a changed source file. Add **the changed test
files themselves**: the builder's own new or edited tests must always run, and vitest would select them too.

How to run them: put the narrowed **test file paths** into the same `handoffCmd` in place of `{files}`. A test file is
"related" to itself in both `vitest related` (`spec.moduleId === path`) and `jest --findRelatedTests`, and a plain
`vitest run {files}` treats them as filters. This needs no new setting and no tool-specific command. vitest still walks the
graphs to select, as it does today: that is transform work, not test runs.

### Per suite or per package (planning note's open point)

**Per suite.** The suite folder is the unit `vitest related` works in, and the changed paths are already grouped per suite
(deepest folder wins). In this repository each package has its own suite, so "the package's own tests" = the test files
in the suite's folder. The share is `wouldSelect / suiteTestFiles` for that suite.

## Recommendation and design

### New module `apps/runner/src/checks/related-scope.ts`

Keep the scan out of `run.ts` (GWP-119 reworks `runGroup` scheduling, GWP-118 the timeout outcome) and leave
`handoffUnitRuns()` as it is, so those merges stay small.

```ts
/** Over this share of a suite's test files, the related run is replaced by the directly covering tests (GWP-117). */
export const RELATED_SHARE_MAX = 0.5;
export const RELATED_SCOPE_NOTE =
  "related scope too wide: ran the package's own tests; the full suite runs in Test";
/** The scan gives up (no estimate: the run stays as today) past this many files or this long. */
export const RELATED_SCAN_FILES_MAX = 20_000;
export const RELATED_SCAN_MS = 5_000;

export interface RelatedScope {
  /** Test files in the suite folder (vitest's default include pattern). */
  suiteFiles: number;
  /** Test files the related run would select (transitive importers of a changed file, changed test files included). */
  wouldSelect: number;
  /** Changed test files + first-level importers + same-name tests, relative to the suite folder, sorted. */
  direct: string[];
}

export async function relatedScope(dir: string, changed: readonly string[], opts?: { now?: () => number }): Promise<RelatedScope | undefined>;

/** The run to make: `r` unchanged, or narrowed to `scope.direct` with `narrowed` set. */
export async function narrowUnitRun(r: UnitRun, dir: string, opts?): Promise<UnitRun>;
```

`relatedScope` steps:

1. **Walk** `dir` asynchronously (`fs/promises.readdir` with `withFileTypes`). Skip `node_modules`, dot-folders, `dist`,
   `build`, `coverage`. **Never follow symlinks** (the worktree is agent-written: a link to `/` must not widen the walk or
   reading). Keep files with extensions `.ts .tsx .mts .cts .js .jsx .mjs .cjs`. Skip files over 1 MiB. Past
   `RELATED_SCAN_FILES_MAX` files or `RELATED_SCAN_MS`, return `undefined`.
2. **Test files**: `/\.(test|spec)\.[cm]?[jt]sx?$/` (vitest's default include). None: return `undefined` (not a JS/TS
   suite, runs as today).
3. **Import specifiers** per file, by regex, relative ones only (`./`, `../`):
   `import ... from '...'`, `export ... from '...'`, `import '...'`, `import('...')`, `require('...')`, `vi.mock('...')`.
   Skip `import type ... from` and `export type ... from`, which vitest's transform drops. Strip `?query` and `#hash`.
4. **Resolve** against the importing file's folder (posix). Try in order: the path as written; a `.js/.jsx/.mjs/.cjs` →
   `.ts/.tsx/.mts/.cts` swap; the path + each extension; `<path>/index` + each extension. Look each up in the walked file
   set. A path outside the folder or not found is ignored.
5. Build the **reverse graph** (file → its importers). Changed files = the run's `files` (already relative to `dir`).
   - If a changed file's basename is `package.json` or matches `vitest.config.*` / `vite.config.*` (the force-rerun
     triggers): `wouldSelect = suiteFiles`.
   - Otherwise BFS from the changed files over the reverse graph. `wouldSelect` = test files reached, plus changed test
     files.
6. **direct** = changed test files ∪ test files with a direct edge to a changed non-test file ∪ test files whose stem
   (basename without `.test.<ext>` / `.spec.<ext>`) equals a changed source file's stem. For `index.*` use the parent
   folder's name (`projections/index.ts` matches `projections.test.ts`). Exact stem only: `shifts-foo.test.ts` does not
   match `shifts.ts`.

`narrowUnitRun(r, dir)`:

- `r.whole` → return `r` (the >200-files and bad-token paths stay as today: out of scope, noted below).
- `scope = await relatedScope(dir, r.files)`. If `undefined`, or `scope.wouldSelect <= RELATED_SHARE_MAX * scope.suiteFiles`,
  return `r` unchanged (acceptance criterion 2: no note).
- Otherwise return `{ ...r, files: scope.direct, argv: withFiles(handoff, scope.direct), narrowed: { wouldSelect,
  suiteFiles, ran: scope.direct.length } }`. If `direct` has more than `UNIT_FILES_MAX` entries, return `r` (this does not
  happen in practice; it keeps the argv bounded).
- `withFiles()` is the `{files}` substitution loop moved out of `handoffUnitRuns()` (a file starting with `-` becomes
  `./-name`). `handoffUnitRuns()` calls it too, with no change in behaviour.
- Any throw inside the scan is caught: return `r` (today's behaviour).

### `apps/runner/src/checks/units.ts`

- `UnitRun` gains `narrowed?: { wouldSelect: number; suiteFiles: number; ran: number }`.
- Export `withFiles(handoff: readonly string[], files: readonly string[]): string[]` (extracted, as above).

### `apps/runner/src/checks/run.ts`

- `Job` gains `narrowed?: UnitRun['narrowed']`.
- In the loop that builds `unitJobs` (line ~521): for each run, when `isSafeRelativeDir(r.suite.cwd)`,
  `r = await narrowUnitRun(r, resolve(i.worktree, r.suite.cwd))`. Copy `r.narrowed` onto the job.
- In `runGroup`, unit branch:
  - **Empty narrowed set** (`job.narrowed?.ran === 0`), before the budget check and the launch: push `status: 'passed'`,
    `exitCode: null`, `durationMs: 0`, `summary: "passed: no test file imports or is named after the changed files; " +
    noteText`, `narrowed`, then `continue`. Do not cache it: it is free.
  - **Otherwise** after the verdict: `ev.summary = \`${verdict.summary}; ${noteText}\`.slice(0, 500)` and
    `ev.narrowed = job.narrowed`. This applies to every status, so a failure and a timeout carry it too. A failing test in
    the narrowed set refuses exactly as today: the status logic is untouched (acceptance criterion 3).
  - `noteText = \`${RELATED_SCOPE_NOTE} (related would select ${w} of ${n} test files, ran ${ran})\``. It keeps the summary
    under 500 characters, about 140 characters added.
- Accepted-handoff `summary` bits: for a unit result with `narrowed`, `unit tests "X" passed (related scope too wide: ran
  ${ran} of the ${wouldSelect} files related would select; the full suite runs in Test)`. The builder sees this in the
  handoff note.

### `packages/shared/src/cards/lean-v6.ts`

Add to `CheckEvidenceSchema`:

```ts
/**
 * A unit run whose related selection was too wide (GWP-117): the related run would have selected `wouldSelect` of the
 * suite's `suiteFiles` test files, so only `ran` directly covering test files ran. Absent: the related run ran as is.
 */
narrowed: z
  .object({
    wouldSelect: z.number().int().min(0),
    suiteFiles: z.number().int().min(0),
    ran: z.number().int().min(0),
  })
  .optional(),
```

An older server strips it and keeps the note in `summary`. No status is added, so the "server first" release order does
not apply.

### `packages/shared/src/prompt/shift-prompt.ts`

`checkEvidenceLines()`: for `passed` with `c.narrowed`, print `${head} passed (measured by the runner); ${c.summary after
"passed: "}` or simply `${head} passed (measured by the runner): ${c.summary}`. Reviewers and the tester then know the
handoff ran a narrowed set. Card view and approval already show `summary` through `checkEvidenceRows()`: no web change.

### Server

No change. `apps/server/src/commands/handoff-checks.ts` stores `checks` as given, and the accepted report is parsed with
the shared schema, which now keeps `narrowed`.

### Docs: docs/RUNNER.md "Handoff checks"

Add after the "Unit tests at a builder's handoff" bullet:

> **Narrowed related runs (GWP-117).** Before a unit suite's handoff run (not a whole-suite run), the runner scans the
> suite folder's JS/TS files for relative imports (no test runs, no tool launch; it gives up after 20,000 files or 5
> seconds and the run stays as is) and counts the test files `related` would select: the test files that reach a changed
> file through imports, plus changed test files (all of them for `package.json` / `vitest.config.*` / `vite.config.*`).
> Over `RELATED_SHARE_MAX` (50%) of the suite's test files, it runs only the changed test files, the test files that
> import a changed file directly, and the test files named after a changed source file (`shifts.ts` → `shifts.test.ts`,
> `x/index.ts` → `x.test.ts`), through the same handoff command. The result's summary ends with "related scope too wide:
> ran the package's own tests; the full suite runs in Test (related would select N of M test files, ran K)" and carries
> `narrowed: { wouldSelect, suiteFiles, ran }`. No such test file: the suite passes with the note and nothing runs. A
> failing test in the narrowed set refuses as before. At or under the share the related run is unchanged. The whole unit
> suites run on regression and full-suite cards (`regressionUnits`) and in CI.

## Acceptance criteria → design

| Criterion | Where |
| --- | --- |
| Wide selection (fixture: one source file imported by 8 of 10 test files) uses the narrowed scope, finishes, records the note | `relatedScope` + `narrowUnitRun` + run.ts note. Test: fixture folder in a temp dir, `src/core.ts` imported by `test/a1..a8.test.ts` (some through `test/helpers/h.ts`, to prove the transitive count), `test/b1,b2.test.ts` not. Change `src/core.ts`: `wouldSelect=8`, `suiteFiles=10`. Fake `spawnImpl` / `launch` records the argv: only the direct importers. Evidence `passed`, summary contains `RELATED_SCOPE_NOTE`, `narrowed` set |
| Selection under the share runs unchanged, no note | Same fixture, change a file imported by 2 of 10: argv equals today's (`handoffUnitRuns` output), no `narrowed`, summary has no note |
| Failing test in the narrowed scope refuses | Fake output `FAIL test/a1.test.ts` + exit 1: `failed`, in `blocking`, refusal text names the file and contains the note |
| Recorded result shows would-select and ran counts | `narrowed` field + summary suffix "(related would select 8 of 10 test files, ran N)". Assert both |
| Empty narrowed set passes with the note | Change a file reached only through a helper: `ran=0`, no launch called, `passed` |
| GWP-79-like change hands off on prod | Manual after deploy (tester / owner). 7 direct test files instead of ~600 |
| Docs | docs/RUNNER.md paragraph above |

Unit tests of the scan itself (`related-scope.test.ts`, new): `.js` → `.ts` resolution, `index` resolution,
`import type` skipped, dynamic `import()` and `vi.mock` counted, a symlinked folder not followed, `node_modules` skipped,
a `package.json` change gives `wouldSelect = suiteFiles`, a non-JS suite gives `undefined`, the file cap gives `undefined`.
Extend `apps/runner/test/handoff-checks-offline.test.ts` (it already drives `runHandoffChecks` with a fake launch and
tests `handoffUnitRuns`) for the run-level cases. Run `check-run.test.ts`, `handoff-checks-offline.test.ts`,
`runner-v3-units.test.ts`, the `gate-fixes-*-units` tests and the shared `shift-prompt` / lean-v6 tests.

## Risks and traps

- **Estimate error.** Aliases, `paths`, or imports built from strings are not resolved: this under-counts and runs as
  today. Text in comments may over-count: the run is narrower, and still correct for the tests it runs. The docs say it is
  an estimate.
- **Agent-controlled files.** No symlink following, a size cap per file, a file and time cap, regex only (no evaluation).
  The scan runs on the host (it reads, never executes), like the existing `existsSync` calls.
- **Event loop.** Use async fs, not `readdirSync` / `readFileSync` over thousands of files: the runner serves other
  shifts.
- **Time accounting.** The scan runs before `t0` in `runHandoffChecks`, so it is outside the checks and units budgets.
  It is capped at 5 s and is typically well under 1 s. Do not change the budget logic (GWP-116).
- **Narrowed run times out.** It goes to the same outcome as any timeout (GWP-118 will change that), with the note in the
  summary.
- **Whole-suite paths unchanged.** More than 200 changed files, or a `{files}` token inside an argument, still run the whole
  `cmd`. Narrowing those is a possible follow-up, not in this card.
- **Cache.** The key includes the argv, so a narrowed and an unnarrowed run never share a cache entry.
- **Note wording.** Kept as the card fixes it, though an ordinary card's Test stage does not run unit suites (see
  Findings). The docs say where the whole suite runs.

## Files

- new `apps/runner/src/checks/related-scope.ts`, new `apps/runner/test/related-scope.test.ts`
- `apps/runner/src/checks/units.ts` (`UnitRun.narrowed`, `withFiles` extracted)
- `apps/runner/src/checks/run.ts` (narrow before the unit jobs, the empty-set pass, the note, the summary bit)
- `packages/shared/src/cards/lean-v6.ts` (`narrowed` in `CheckEvidenceSchema`)
- `packages/shared/src/prompt/shift-prompt.ts` (`checkEvidenceLines` shows the note on a pass)
- `apps/runner/test/handoff-checks-offline.test.ts` (run-level cases)
- `docs/RUNNER.md` ("Handoff checks")
