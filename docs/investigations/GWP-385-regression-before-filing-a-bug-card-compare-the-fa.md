# GWP-385: Compare a regression failure with CI on the same commit before filing a bug card

Part 3 of GWP-382. Target branch: development. Builds on GWP-383 (full-suite runner job, results format) and GWP-384
(scope setting, "Excluded" section). Both have landed. First written against `development` at fe14b6128; **revised
against 2a5f94709**, after GWP-383 and GWP-384 landed (section 8 lists what changed and why). Find symbols by name;
line numbers move.

## 1. Question

Before a regression files a bug card for a failing test, how can it look up CI's result for **the same repository and
the same commit SHA** and leave out failures that CI passed? Those failures go into a "Sandbox only" section instead.
The planning note leaves two open questions:

1. Does CI record per-test results today?
2. How does a regression test map to a CI test or job, without depending on luck in test naming?

## 2. Findings

### 2.1 What CI records today

There are **two CI sources**, and GWP itself uses the second:

| Source | Where | What is recorded |
|---|---|---|
| Guildwise CI | `delivery/ci/<slug>.yml` in the project vault. The runner runs it (`apps/runner/src/ci/run-jobs.ts` `runCiJobs`/`runJob`), and the server stores it in `ci_runs` (`apps/server/src/delivery/ci-runs.ts` `applyCiRunResult` → `finishRun`). | **Job and step level only** (`CiJobResultSchema`: name, status, summary, failingStep, steps, a 200-line `logTail`, and `logPath`, which is the full masked log on the workstation). Nothing is recorded per test. `latestCiResult(db, projectId, repoId, commit)` gives the newest run for the exact commit under the *current* approved definition. |
| Hosted CI (GitHub Actions) | `.github/workflows/ci.yml` in the repository | **Nothing is recorded in Guildwise.** No server or runner code reads check runs or workflow runs. The ledger confirms that GWP's "core CI" is GitHub Actions on pull requests (for example "draft PR #36, run 50510718450"). `ci.yml` runs on `push` to `main`, on `pull_request`, and by hand (`workflow_dispatch`, GWP-313). |

GWP's `ci.yml` has these unit-test jobs: `shared-web` ("Shared and web tests": `pnpm --filter @aom/shared test`,
review-benchmark, `pnpm --filter @aom/web test`), `runner` ("Runner tests", with **`AOM_SKIP_DOTNET_SANDBOX=1`**),
`server` ("Server tests (Postgres 18)"), and `desktop` (a matrix of three operating systems). **No CI job runs the E2E
suite.**

### 2.2 How a regression reports a failure today (as landed with GWP-383 and GWP-384)

- **End-to-end tests: the GWP-383 suite job.** `apps/runner/src/checks/suite-jobs.ts` `SuiteJobs` runs the E2E suite in
  batches in a detached checkout (`delivery/checkout.ts` `detachedCheckout`, a git worktree of the local clone). The job
  is queued **with a branch and no commit** (`suiteJobPass` → `SuiteJobQueued`, `commit: null`). The runner checks out
  `origin/<branch>` at the moment the job runs and reports that full SHA in `SuiteJobResult.commit`. The server stores
  it in `suite_jobs.commit` (`applySuiteJobResult`). The job runs **no unit suites**: the server lists them as excluded
  (`excludedUnitSuites`).
- **The tester shift reads the job's results** (`suiteJobBrief`, `suite-results.ts`) and still reports once with
  `aom test fail`, writing `Bug:` / `Test: <file> > <title>` sections. The runner refuses a fail report that leaves a
  failed job test unnamed (`suiteFailProblem`). It appends the job summary and the **Excluded** block to the note
  (`suiteJobNoteBlock`, `excludedBlock`).
- **Unit suites of a suite card: still in the tester shift.** `apps/runner/src/checks/regression-units.ts`
  `RegressionUnits` runs each confirmed unit suite whole, but only when "What the regression runs" selects unit suites
  (`regressionUnitSuites(s, repo, effectiveScope(...))`; the default leaves them off). It runs **in the tester's
  worktree, at the shift's start commit**. `failSections()` writes one section per failing **test file**:
  `Bug: Unit tests fail in <file> (<suite>)` / `Test: unit:<suite>:<file>`. Here `<file>` is the Vitest `FAIL <file>`
  path, prefixed with `suite.cwd`. When the suite command is `pnpm --filter @aom/server test` run from `.`, this path is
  relative to the package, not to the repository. A suite that gives no result gets `Test: unit:<suite>:error`.
- **Filing.** Filing is done on the server, in `apps/server/src/commands/testing.ts` `suiteOutcomeEvents`, the `else`
  branch, called from `commands/shifts.ts` with `headSha = shift.start_sha`. `parseSuiteBugs(note)` (in
  `packages/shared/src/testing/suite-report.ts`) splits the note into sections. `openSuiteBug` deduplicates by
  `failureKey` (`testKey(test)`) or by `titleKey`. `spawnCardEvent` then files a draft bug, and the branch appends
  `BugReported`, a Desk notice, `bugJoinEvents`, and `FullSuiteFailed` (projected into `test_runs`, which the web shows
  in `EvidencePanel`). **This is still the single place every regression bug card is created, so the CI check belongs
  here.**
- **Two commits per run.** `shift.start_sha` (where the unit suites ran) and `suite_jobs.commit` (where the E2E suite
  ran) are both full SHAs of the same branch, but they are **not the same commit** whenever the branch moved between
  the job and the tester shift. The job can take hours, and development moves several times a day.
- **Regression loop.** `failedRunLoop` attaches a loop row, and `dispatcher/regression-loop.ts` waits for the run's
  `suite_run_bugs`. A failed run that files no bug would end as "every bug card was cancelled": wrong wording (see 4.4.6).

### 2.3 Commit comparison

`sameCommit` in `packages/shared/src/release/readiness.ts` accepts **prefixes of 7 or more characters**
(`x.startsWith(y)`). The card's constraint is "exact same commit SHA, never a nearby commit". So the comparison here
must not use `sameCommit`. It uses `FULL_SHA` (`delivery/ci-run.ts`) on both values and compares them for exact
equality after lower-casing. The planning note suggested reusing `sameCommit`. That is rejected for this reason.

### 2.4 Why job-level matching is not reliable enough (requirement 4)

A passed CI job means only that every test **that job ran** passed. The test the regression saw fail may not have run
in CI at all:

- GWP's `runner` job sets `AOM_SKIP_DOTNET_SANDBOX=1`, which skips the .NET sandbox tests. A regression that runs those
  tests and sees one fail would, under job-level matching, be told "CI passed": the exact opposite of "when in doubt,
  file". The same applies to every `it.skipIf(env)` and `describe.skipIf(platform)`.
- A job can run a subset of tests (`--project`, shards, filters) while its name still "covers" the suite.

**Decision:** a passed job **without per-file evidence never suppresses a card**. Job-level data is used only for the
wording on the filed card ("CI job X passed, but its log does not show this test file").

### 2.5 Per-test results that are available without changing what CI runs

- Vitest 4 (`^4.1.12`, used by every GWP package) prints one line per test file in a non-interactive run, for example
  ` ✓ test/x.test.ts (12 tests | 2 skipped) 340ms`, ` ❯ test/y.test.ts (3 tests | 1 failed)` or
  ` ↓ test/z.test.ts (4 tests | 4 skipped)`, plus a `Test Files  1 failed | 120 passed (121)` summary. The runner
  already relies on these lines (`checks/units.ts` `failureSeen`, `failingTestFiles`).
- The Guildwise CI runner has the whole job log in memory (`runJob` → `logText`).
- GitHub keeps job logs for 90 days by default. They are readable with
  `GET /repos/{o}/{r}/actions/jobs/{job_id}/logs`, and the runner already talks to GitHub through `gh`
  (`apps/runner/src/forge/github.ts`, `forgeForUrl(this.forgeEnv, url)` in `runner.ts`).

So **per-test-file results can be read from the CI logs of both sources** without changing any CI command. Per test
*name* is not available (Vitest's default reporter does not print passing test names, and CI writes no JUnit). This
matches the regression's own granularity, because a unit failure is already filed per test file.

Playwright's default CI reporter (`dot`) prints no per-file passes, and GWP's CI runs no E2E anyway. **E2E failures
therefore never have CI evidence and are always filed** ("CI does not run this test"). This is correct for GWP. It
also means that **only unit-suite failures can ever be sandbox only**, and those come from `RegressionUnits` in the
tester shift, at `shift.start_sha`.

## 3. Options compared

| Topic | Option | Verdict |
|---|---|---|
| Granularity | (a) job level; (b) **test file, from parsed CI logs**; (c) test name (needs JUnit or JSON in CI, which changes what CI runs) | **(b)**. (a) is unsafe (2.4). (c) breaks "Do not change what CI runs". |
| Mapping key | (a) suite or job names; (b) an owner-maintained suite→job map; (c) **(repository, exact commit, repository-relative test file path)**, resolved the same way on both sides | **(c)**. It needs no configuration and no naming. Any CI job on that commit whose log shows that file counts. Job names do not matter. |
| Hosted CI | (a) Guildwise CI only; (b) **also GitHub Actions, collected by the runner through the forge** | **(b)**. GWP's core CI is GitHub Actions, so without it AC1 cannot hold on GWP. Other forges: "no CI result" (filed). |
| When the runner collects hosted evidence | (a) at the end of the GWP-383 job; (b) a separate runner command when the card starts; (c) **in the tester shift's runner process, for the commit the unit suites ran at, once `RegressionUnits` has failures** | **(c)** (revised). (a) and (b) gather evidence for the job's commit, which is not the commit the unit failures came from (2.2). (c) collects for exactly the right commit, only when there is something to compare, and needs no new table or event. |
| Where to classify | (a) the tester decides; (b) **a pure shared function, called by the server in `suiteOutcomeEvents`** | **(b)**. It is deterministic and in code (requirements 5 and 6). |
| CI still running on the commit | (a) wait; (b) **classify now: "no CI result for this commit (CI still running)" → filed** | **(b)**. It is simple and safe. A regression on a UAT commit normally finds CI long finished. |
| Triggering CI when none exists | (a) request a run; (b) **never** | **(b)**. "Do not change what CI runs". The help article tells the owner to run `ci.yml` by hand (GWP-313) on that commit if needed. |

## 4. Design

### 4.1 Shared: the test-file parser (`packages/shared/src/testing/test-file-results.ts`, new)

```ts
export const CiTestFileSchema = z.object({
  /** Repository-relative, posix, no leading ./ */
  path: z.string().min(1).max(300),
  status: z.enum(['passed', 'failed', 'skipped']),
  tests: z.number().int().min(0),
  failed: z.number().int().min(0),
  skipped: z.number().int().min(0),
});
export type CiTestFile = z.infer<typeof CiTestFileSchema>;
export const CI_TEST_FILES_MAX = 6000; // per run; more → dropped and marked incomplete

export interface TestFileContext {
  /** Repository-relative folder the step ran in ('' = root). */
  cwd: string;
  /** Workspace package name → repository-relative folder, read from the commit (pnpm-workspace globs → package.json name). */
  packages: Record<string, string>;
}

/** Per-test-file results a log shows (Vitest). Never throws; unknown output gives { files: [], complete: false }. */
export function parseTestFileResults(log: string, ctx: TestFileContext): { files: CiTestFile[]; complete: boolean };

/** The one path rule both sides use: a file name a log printed, in its folder context → repository-relative path, or null. */
export function resolveTestFile(file: string, folder: string): string | null;
```

Rules (each one needs a fixture test):

1. Strip ANSI escapes and the GitHub log timestamp prefix `^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z `.
2. Folder context:
   - A pnpm script header `> <name>@<version> <script> <dir>` sets the current package folder to `packages[name]`.
   - A pnpm recursive prefix `<pkgDir> <script>: ` (where `<pkgDir>` is a value of `packages`) sets it for that line.
   - Otherwise `ctx.cwd`.
3. File lines: `^\s*([✓✔↓❯×✗])\s+(?:\|[^|]*\|\s+)?(\S+\.(?:test|spec)\.[cm]?[jt]sx?)\s+\((\d+) tests?((?:\s*\|\s*\d+ (?:failed|skipped|passed))*)\)`.
   - `✓`/`✔` → passed, `↓` → skipped, `❯`/`×`/`✗` → failed.
   - The counts come from the bracket.
   - `path = resolveTestFile(file, folder)` = `posix.normalize(join(folder, file))`. Reject `..` and absolute paths.
4. A `Test Files … (N)` summary closes one Vitest invocation. `complete` is true only if every invocation's number of
   parsed file lines equals its N, and at least one invocation was seen.
5. The same path seen twice (two jobs, a retry) is merged by `mergeTestFiles`: failed wins over skipped, and skipped
   wins over passed. Counts take the worst case. The output is sorted by path, so it is deterministic.

The builder **must check rule 3 against real Vitest 4.1 output**: a fixture with a passing file, a file with a skipped
test, a fully skipped file and a failing file, run without a TTY. The literal lines then go into the test fixtures.

`workspacePackages(root)` (runner side, `apps/runner/src/ci/workspace-packages.ts`, new) reads `pnpm-workspace.yaml`
globs (or `package.json` `workspaces`), then each `package.json` `name`. The result is a sorted map. On failure it
returns `{}`.

### 4.2 Shared: the classifier (`packages/shared/src/runs/ci-compare.ts`, new)

```ts
export const CI_CASES = ['ci_failed', 'ci_not_run', 'no_ci_result'] as const;
export const CI_CASE_TEXT = {
  ci_failed: 'CI also failed',
  ci_not_run: 'CI does not run this test',
  no_ci_result: 'no CI result for this commit',
} as const;

export const RegressionFailureSchema = z.object({
  key: z.string().max(300),            // the bug's failureKey (testKey / titleKey)
  kind: z.enum(['unit', 'e2e', 'other']),
  suite: z.string().max(120),          // unit suite name or Playwright project, '' if unknown
  file: z.string().max(300).nullable(),// repository-relative test file, null when the failure names none
  title: z.string().max(300).optional(),
  message: z.string().max(2000),       // the regression's failure message / section body (clipped)
});

export const CiSourceEvidenceSchema = z.object({
  source: z.enum(['guildwise', 'hosted']),
  state: z.enum(['result', 'none', 'pending', 'not_configured', 'unavailable']),
  detail: z.string().max(300).optional(),    // "CI was still running", "no workflow run for this commit", "logs expired"
  jobs: z.array(z.object({
    name: z.string().max(120),
    status: z.enum(['passed', 'failed', 'timed_out', 'error', 'skipped', 'cancelled']),
    url: z.string().max(500),                // link to the CI run or job
    filesComplete: z.boolean(),
    files: z.array(CiTestFileSchema).max(CI_TEST_FILES_MAX),
  })).max(60),
});

export const CiEvidenceSchema = z.object({
  repoId: z.uuid(),
  commit: z.string().regex(FULL_SHA),
  sources: z.array(CiSourceEvidenceSchema).max(2),
});

/** What the runner measured on GitHub Actions for one commit (carried on the tester's report, 4.4.1). */
export const HostedCiEvidenceSchema = CiSourceEvidenceSchema.extend({
  source: z.literal('hosted'),
  commit: z.string().regex(FULL_SHA),
});

export type CiComparison =
  | { kind: 'sandbox_only'; failure: RegressionFailure; job: string; url: string }
  | { kind: 'file'; failure: RegressionFailure; ciCase: CiCase; detail: string; url?: string };

/** Pure and deterministic: same failures + same evidence + same commit → same output (sorted by failure key). */
export function classifyFailures(failures: RegressionFailure[], evidence: CiEvidence | null, commit: string | null):
  CiComparison[];
```

Rules, applied in order to each failure. The first rule that matches wins:

1. `commit` or `evidence.commit` is not a `FULL_SHA`, or they differ after lower-casing, or `evidence` is null →
   `no_ci_result`. Never `sameCommit`.
2. No source has `state: 'result'` → `no_ci_result`, with the sources' details ("CI was still running",
   "no CI checks approved for this repository", "GitHub has no workflow run for this commit", "the CI logs could not
   be read").
3. `failure.file === null`, or `kind !== 'unit'` → `ci_not_run`. The detail is "the failure names no test file" or
   "CI's logs show no per-file results for end-to-end tests".
4. Collect every entry for `failure.file` across all jobs of all `result` sources. If any entry has `status: 'failed'`
   or `failed > 0` → `ci_failed`, with the first failing job's url (jobs sorted by source, name).
5. If entries exist, every one is `passed`, every one has `skipped === 0`, and `tests > 0` → **`sandbox_only`**, with
   the first passing job's url.
6. If entries exist but some are skipped or partly skipped → `ci_not_run`, detail "CI skipped N tests in this file".
7. If no entry exists → `ci_not_run`. The detail is "CI's logs on this commit do not show this test file", or, when a
   job has `filesComplete: false`, "CI job X did not report per-file results". The second case covers the job-level
   fallback (2.4): it never suppresses.

`renderSandboxOnlySection(items)` and `renderCiCounts({filed, sandboxOnly, alreadyOpen, overLimit, mismatch})` sit in
the same file. They return markdown lines in the same style as GWP-384's `renderExcludedSection` (`- ` lines). The
section is called "Sandbox only" and has one line per failure:
`- <file> (<suite>): <first line of the message> (CI passed: <job>, <url>)`. The counts line reads
`Filed: N · Sandbox only: M · Not filed for other reasons: K (already open: a, past the limit: b)`.

`failureFromSection(bug: SuiteBug, ctx)` turns a parsed section into a `RegressionFailure`:

- `Test: unit:<suite>:<path>` → `kind: 'unit'`, the file is the path. The `unit:<suite>:error` key that
  `RegressionUnits` writes for a suite without a result → `kind: 'other'`, `file: null` (always filed).
- `Test: <spec> > <title>` → `kind: 'e2e'`, the file is the spec. A path that does not start with the E2E folder is
  prefixed with `e2e/`, the project's E2E root.
- No `Test:` line → `kind: 'other'`, `file: null`.
- `message` = the first 2000 characters of the body.

### 4.3 Runner: per-file results for both CI sources

1. **Guildwise CI** (`apps/runner/src/ci/run-jobs.ts` `runJob`). After the steps, run
   `parseTestFileResults(logText, { cwd: job.workdir ?? '', packages })` once per step, using the step's own folder and
   that step's slice of the log. Take `packages` from `workspacePackages(checkout)` once per run. Set two new optional
   fields on `CiJobResult`:

   ```ts
   testFiles: z.array(CiTestFileSchema).max(CI_TEST_FILES_MAX).optional(),
   testFilesComplete: z.boolean().optional(),
   ```

   Both fields are optional, so an old runner still parses and its runs simply have no per-file evidence. Cap the total
   across all jobs at `CI_TEST_FILES_MAX`. Past the cap, drop the rest and set `testFilesComplete: false`.
   **The commands CI runs do not change.**
2. **Hosted CI** (new `apps/runner/src/ci/hosted-evidence.ts`, GitHub only, through `GitHubForge`'s `gh` helper; add
   `actionRunsForCommit` and `actionJobLog` to the `Forge` interface, with other forges returning `null`).
   `collectHostedCiEvidence({ remoteUrl, commit, checkout, packages, onlyFiles })`:
   1. `GET repos/{o}/{r}/actions/runs?head_sha=<commit>&status=completed&per_page=100`. Keep runs whose `head_sha`
      equals the commit exactly. Per workflow, take the newest run (by `created_at`, then `id`) and its latest attempt.
   2. **Same-tree rule.** Accept a run when its `event` is `push` or `workflow_dispatch`. Accept a `pull_request` run
      only when every `pull_requests[].base.sha` is an ancestor of the commit
      (`git merge-base --is-ancestor <base> <commit>` in the checkout, which is a git worktree of the local clone). In
      that case the merge ref GitHub tested has the same tree as the commit. Otherwise reject the run with "the pull
      request run tested a merge with <base>". A pull request from a fork (empty `pull_requests`) is rejected.
   3. Accepted runs: `GET …/actions/runs/{id}/attempts/{n}/jobs`. For each job with conclusion `success` or `failure`,
      fetch its log (cap 30 MB, timeout 60 s) and run `parseTestFileResults(log, { cwd: '', packages })`. A log that
      cannot be read (410 expired, 403 no `actions:read`) gives `filesComplete: false` for that job.
   4. **Keep only the files that matter.** `files` is filtered to the paths in `onlyFiles` (the failing unit files,
      at most a few hundred), so the evidence stays small enough to ride on the tester's report. `filesComplete` is
      computed before the filter.
   5. The result is a `HostedCiEvidence`:
      - `state: 'result'` when at least one run is accepted;
      - `'none'` when no run exists or none is accepted, with a detail;
      - `'unavailable'` when there is no GitHub forge, no token, an API error or a timeout;
      - the job `url` is the job's `html_url`.
3. **When it runs (revised).** In the **tester shift's runner process** (`shifts/supervisor.ts`), not in the GWP-383
   job:
   - When `startRegressionUnits` finishes (`s.regressionUnits.start()` resolves) and at least one suite is `failed`,
     the supervisor starts `collectHostedCiEvidence` in the background for `commit = s.startSha` (the commit the unit
     suites ran at), `checkout = the shift worktree`, `onlyFiles = every run's failing paths`, and keeps the promise on
     the shift (`s.hostedCi`). It runs in the runner process with the runner's forge credentials (a new supervisor
     dep `hostedCi(...)`, wired in `runner.ts` with `forgeForUrl(this.forgeEnv, …)`), never in the agent sandbox.
   - When the tester reports `aom test fail` on a suite card (the block that appends `failSections()`), the supervisor
     awaits `s.hostedCi` for at most 120 s and sets `toSend.data.hostedCi` to the result (or to
     `{ state: 'unavailable', detail: 'CI evidence was still being collected' }` on timeout). **Any agent-sent
     `hostedCi` is dropped first**, exactly like `e2eChanges`: the value is the runner's measurement.
   - No unit failures (the default scope, or every unit suite passed) → nothing is collected and no field is sent.
   - The GWP-383 job does **not** collect hosted evidence: its failures are E2E only, which CI does not run.
4. **RegressionUnits** (`checks/regression-units.ts`). Replace the `prefix` + `failingTestFiles` path building with
   the same folder rules as the parser: package header, recursive prefix, otherwise `suite.cwd`, through
   `resolveTestFile`. Then `Test: unit:<suite>:<path>` carries the **repository-relative** path. This is the mapping
   key; both sides use the same code.

### 4.4 Server

1. **Storage (revised).**
   - Guildwise CI per-file results stay inside `ci_runs.jobs` (jsonb). `ciRunDto` strips `testFiles` and adds
     `testFileCount`, so the browser does not receive them.
   - Hosted evidence arrives on the tester's report as `TestEvidence.hostedCi` (new optional field in
     `packages/shared/src/cards/types.ts`, `HostedCiEvidenceSchema`). It is stored where the evidence already goes
     (`TestFailed` payload, `test_runs.evidence`). **No `regression_ci_evidence` table and no
     `RegressionCiEvidenceReceived` event.** An older runner sends no field: the hosted source is then
     `unavailable` ("the workstation's runner does not collect GitHub Actions results yet") and cards are filed.
2. **Evidence builder** `ciEvidenceFor(tx, card, commit, hosted)` in `apps/server/src/delivery/ci-compare.ts` (new).
   It returns `CiEvidence | null` and goes through these steps:
   - Find the repository: the suite card's repository (`card.repo_id`), else the project's single repository. With
     several repositories and none on the card, return `null` (→ "no CI result", filed).
   - **guildwise:** call `latestCiResult(tx, projectId, repoId, commit)` with the full SHA. The states map as follows:
     - `not_checked` / `not_approved` → `not_configured`;
     - `none` → `none`;
     - `queued` / `running` → `pending` ("CI was still running");
     - `passed` / `failed` / `error` → `result`. Jobs come from `run.jobs`, with
       `files = job.testFiles ?? []`, `filesComplete = job.testFilesComplete ?? false` and
       `url = ciResultLink(projectKey, repoName)`.
   - **hosted:** `evidence.hostedCi`, only if its `commit` equals `commit` exactly. Otherwise leave it out.
3. **Classification at filing** (`commands/testing.ts` `suiteOutcomeEvents`, the `else` branch, before the loop over
   `bugs`). **The commit is the one each failure ran at (revised):**
   - unit failures ran in the tester shift → `headSha` (`shift.start_sha`, a full SHA from `git rev-parse HEAD`);
   - E2E failures ran in the suite job → `suite_jobs.commit` of `finalSuiteJobOf(tx, card.id)`. They are always
     `ci_not_run` (rule 3); the commit is used only for the "CI on <sha12>" wording, and when there is no job, `headSha`.

   ```ts
   const unitCommit = headSha;                                   // where RegressionUnits ran
   const job = await finalSuiteJobOf(tx, card.id);
   const e2eCommit = (job?.commit as string | null) ?? headSha;  // where the E2E suite ran
   const evidence = await ciEvidenceFor(tx, card, unitCommit, evidence.hostedCi);
   const failures = bugs.map((b) => failureFromSection(b, { e2eRoot: 'e2e' }));
   const compared = new Map(classifyFailures(failures, evidence, unitCommit).map((c) => [c.failure.key, c]));
   ```

   For each bug:
   - `sandbox_only`: do **not** call `openSuiteBug` or `spawnCardEvent`. Add the bug to `sandboxOnly`. No Desk item,
     no `BugReported`.
   - `file`: proceed as today, then prepend a line to the description:
     `CI on <sha12 of the failure's commit>: <CI_CASE_TEXT[case]>. <detail>[ (<url>)]`.
     Add `ciCase` to the `BugReported` payload (optional field). Seen-again bugs also get the line in their message.
   - On a target mismatch (P3), no comparison happens: that branch is untouched, and its failures count as "not filed
     for other reasons".
4. **Report payload.** Extend `FullSuiteFailed` (and `FullSuitePassed`, where the counts are all zero) with an optional
   `ciComparison`:

   ```ts
   {
     commit,                                              // the unit commit
     counts: { filed, sandboxOnly, alreadyOpen, overLimit },
     sandboxOnly: [{ test, suite, message, job, url }],   // max 200, message clipped to 500
     sources: [{ source, state, detail }],
   }
   ```

   Project it into a new `test_runs.ci_comparison jsonb` column (migration). Expose it as an optional `ciComparison` on
   `TestRunDto`.
5. **Where the section is rendered (revised).** GWP-384 renders the Excluded section in three places: the job summary
   (runner, `summary.excluded`), the tester's brief and note (runner, `suiteJobNoteBlock` / `excludedBlock`, appended
   to the tester's report), and the run view (`SuiteRunsPanel` `ExcludedList`). It is **not** in the server's card
   message. The CI comparison is only known on the server, after the note has arrived, so it is rendered:
   - in the card message (`parts` in `suiteOutcomeEvents`): `Suite failed: <summary>` + Filed/Already open (today) +
     `renderCiCounts(...)` every time + `Sandbox only:` and `renderSandboxOnlySection(...)` when the section is not
     empty. The tester's note above it already ends with the Excluded block, so in the thread the order reads Excluded,
     then Sandbox only;
   - in the run view, right below `ExcludedList` (4.5.1);
   - in `EvidencePanel` (4.5.1).
6. **All failures sandbox-only** (filed 0, seen 0, no mismatch):
   - The message reads "Suite failed only in the sandbox: N failures passed in CI on <sha12>. No bug card was filed."
   - **Do not attach the regression loop.** Call `failedRunLoop` only when `filed + seen > 0` (or on a mismatch).
     Instead, add a quiet message on the card: "The regression loop stops: nothing to fix." Otherwise the loop row
     waits on no bugs and stops with the wrong "bugs_cancelled" text. `failedRunLoop` currently runs before filing;
     move it after the loop over `bugs` (its events are already pushed after `FullSuiteFailed`; keep that order).
   - The run still counts as **failed**, not green. `greenRunEvents` is not called.
   - With GWP-383, a run whose job failed always has E2E failures, which are always filed, so this case arises only
     when the job passed (or did not run) and only unit suites failed.
7. **Tester brief (revised).** No preview list in the brief: the job's failures are E2E only (always filed), and the
   unit results are not known when the brief is built. Add one sentence to the tester role text in
   `packages/shared/src/roles/builtin.ts`: "The server compares every unit-suite failure with CI on the same commit; a
   failure CI passed is listed as sandbox only and is never filed, even if you report it." Also add it to
   `suiteJobInstructions` only when the brief carries `regressionUnits`.

### 4.5 Web

1. Two views show the comparison with one shared component (`CiComparisonBlock`):
   - `components/EvidencePanel.tsx`: for a run with `ciComparison`;
   - `components/SuiteRunsPanel.tsx` (GWP-383's run view, which shows GWP-384's Excluded list): render it in
     `SuiteRunRow` **directly below `<ExcludedList>`**. `suiteJobsOf` (`commands/suite-jobs.ts`) adds
     `ciComparison` per run from the card's latest `test_runs` row
     (`LEFT JOIN LATERAL (SELECT ci_comparison FROM test_runs WHERE card_id = j.card_id ORDER BY event_seq DESC LIMIT 1)`),
     and `SuiteRunView` in `apps/web/src/api/queries/projects.ts` gets the optional field.

   The block shows:
   - a counts row (Filed / Sandbox only / Not filed for other reasons);
   - a collapsible **"Sandbox only"** list with test, suite, message and an external link to the CI run or job.
     Use a neutral badge, never green;
   - the "CI on <sha12>" source states, such as "GitHub Actions: result" or "Guildwise CI: not configured".
2. Help (`apps/web/src/help/articles/testing-and-finalization.md`, the full-suite section, after GWP-384's "What the
   regression runs" text): add a subsection "Compared with CI". It explains:
   - the exact-commit rule (the commit the unit suites ran at);
   - the two sources;
   - the per-test-file granularity;
   - the three cases on a filed card;
   - that a skipped-in-CI test, an E2E test or a missing CI result is always filed;
   - that only unit-suite failures can be sandbox only, so the comparison matters only when "What the regression runs"
     includes unit suites;
   - that the run stays "failed" when only sandbox-only failures remain;
   - that the owner can start `ci.yml` by hand on the commit (GWP-313) when CI never ran on it;
   - the `actions:read` permission the GitHub connection needs.

### 4.6 Files touched (summary)

- `packages/shared`:
  - new: `testing/test-file-results.ts`, `runs/ci-compare.ts`;
  - changed: `delivery/ci-run.ts` (2 optional fields), `cards/types.ts` (`TestEvidence.hostedCi`), `events/*`
    (optional `ciComparison` on `FullSuiteFailed`/`Passed`; optional `ciCase` on `BugReported`), `api/testing.ts`
    (`TestRunDto.ciComparison`), `api/delivery.ts` (`testFileCount`), `roles/builtin.ts` (one sentence).
- `apps/runner`:
  - new: `ci/workspace-packages.ts`, `ci/hosted-evidence.ts`;
  - changed: `ci/run-jobs.ts`, `forge/github.ts` + the forge interface, `checks/regression-units.ts`,
    `shifts/supervisor.ts` (collect after `RegressionUnits`, attach `hostedCi`, drop an agent-sent value),
    `shifts/suite-results.ts` (one sentence), `runner.ts` (wire the `hostedCi` dep).
- `apps/server`:
  - new: `delivery/ci-compare.ts`, a migration (`test_runs.ci_comparison`);
  - changed: `commands/testing.ts`, `projections/testing.ts`, `delivery/ci-runs.ts` (`ciRunDto`),
    `commands/suite-jobs.ts` (`suiteJobsOf` adds `ciComparison`).
- `apps/web`: `components/EvidencePanel.tsx`, `components/SuiteRunsPanel.tsx`, a new `CiComparisonBlock`,
  `api/queries/projects.ts`, the help article.

## 5. Acceptance criteria → design

| AC | Where |
|---|---|
| A regression on the GWP UAT commit files no bug for a test CI passed on that commit; it is listed under "Sandbox only" with a link | Hosted evidence collected by the runner for the unit commit (4.3.2–4.3.3) + `classifyFailures` rule 5 (4.2) + filing skip and report (4.4.3–4.4.5) + web (4.5.1). The precondition is that GitHub Actions ran `ci.yml` on that exact commit (push, dispatch, or a pull request whose base is an ancestor). Otherwise the case is honestly "no CI result" and the bug is filed. With the default scope (unit suites off) there are no unit failures, so every failure is E2E and is filed: AC1 holds trivially there and is exercised with unit suites on. |
| Failed in both → card says "CI also failed" | Rule 4 → description line + `BugReported.ciCase` (4.4.3) |
| Not run by CI / no CI result → card says which | Rules 1–3, 6, 7 with `CI_CASE_TEXT` and the detail (4.2, 4.4.3) |
| Deterministic | `classifyFailures` and the parser are pure, with sorted inputs and outputs, no clock and no I/O. The evidence comes from stored data (`ci_runs`, the report's `hostedCi` in `test_runs.evidence`), and the evidence used is recorded in `ciComparison.sources`. |
| End-to-end with parts 1 and 2 | GWP-383 runs every selected project; GWP-384 provides the Excluded section; this card adds the sandbox-only section and counts after it, in the thread and in the run view (4.4.5, 4.5.1). E2E failures are always filed (GWP's CI runs no E2E). |

## 6. Tests (builder)

- **shared `test-file-results`** (fixtures taken from real Vitest 4.1 non-TTY output):
  - passed, failed, skipped and partly skipped lines;
  - `|project|` labels;
  - the pnpm header and recursive prefix mapped to a package folder;
  - the GitHub timestamp prefix;
  - `complete` false when the summary count does not match;
  - `..` rejected;
  - merge order.
- **shared `ci-compare`**, a classification table:
  - CI passed the file → sandbox_only;
  - CI failed it → ci_failed;
  - partly skipped → ci_not_run;
  - absent, with an incomplete job → ci_not_run (job-level never suppresses);
  - no evidence, pending, or not configured → no_ci_result;
  - **evidence for a different commit, or a 7-character prefix of the same commit → no_ci_result**;
  - e2e, `unit:<suite>:error` and other kinds → ci_not_run;
  - shuffled inputs → identical output;
  - render functions.
- **runner:**
  - `runJob` attaches `testFiles` from a scripted step output;
  - `collectHostedCiEvidence` with a fake `gh` covers: push accepted, pull request with an ancestor base accepted,
    pull request with a non-ancestor base rejected, fork rejected, 410 log → incomplete, head_sha mismatch ignored,
    `onlyFiles` filter;
  - supervisor: a suite card with a failing unit suite attaches `hostedCi` for `startSha` to the fail report; an
    agent-sent `hostedCi` is replaced; a slow collection gives `unavailable` after the cap; no unit failure → no field;
  - `RegressionUnits` emits repository-relative paths.
- **server:**
  - `suiteOutcomeEvents` with stored CI runs and a report `hostedCi`: a sandbox-only section files no card, no Desk
    item and no `BugReported`;
  - a ci_failed section files with the line;
  - `hostedCi` for another commit than `shift.start_sha` is ignored (filed, "no CI result");
  - an E2E section uses the job's commit in its line;
  - every section sandbox-only → no loop row and the "failed only in the sandbox" message;
  - `ciComparison` is projected into `test_runs` and returned by `suiteJobsOf`;
  - `ciRunDto` strips `testFiles`.
- **web:** `EvidencePanel` and `SuiteRunsPanel` render the counts and the Sandbox only list with links, the latter
  below the Excluded list.
- **Integration replay (requirement / test plan):** the production event data of GWP-279 and GWP-351 is not in the
  repository. The builder adds a server test with fixtures modelled on those runs: unit sections for the runner and
  server suites plus CI logs where those files passed. **The real replay is for the tester or the owner.** Fetch the
  GitHub job logs of those commits with `collectHostedCiEvidence` and check that the CI-passed unit failures (about 32
  of 40) come out sandbox_only. Logs older than 90 days are gone, and the replay then reports "no CI result".

## 7. Risks

- **Vitest output format.** Everything rests on the per-file lines. A reporter change (in Vitest or a repository
  config) makes `complete` false, so cards are filed: safe, but noisy again. The fixtures pin the format.
- **GitHub permission.** The token or app must be able to read Actions (`actions:read`). If it cannot, the hosted
  source is `unavailable` and cards are filed. Say so in the help article.
- **Pull request merge tree.** Covered by the ancestor rule. A pull request whose base has moved ahead is rejected,
  never trusted.
- **No CI on development commits.** `ci.yml` runs on push to main and on pull requests only. A UAT commit on
  development that is not the head of a pull request has no hosted run, so its cards are filed until someone starts
  `ci.yml` by hand on it. That is the honest outcome; the help article says so.
- **Two commits per run.** The unit suites run at the tester shift's start commit, which may be newer than the job's
  commit. The comparison always uses the commit each failure ran at; nothing is compared across the two.
- **Report latency.** The fail report can wait up to 120 s for the hosted evidence. The collection starts as soon as
  the unit suites finish, normally long before the tester reports, so the wait is usually zero.
- **Bug key change.** Repository-relative unit paths (4.3.4) change `Test: unit:<suite>:<path>` for suites configured
  with cwd `.` and `pnpm --filter`. An already-open bug filed under the old key would be filed once more. It is a
  one-off duplicate that the BA can close. Check GWP's suite configuration first; with package folders as cwd, nothing
  changes.
- **Payload size.** Guildwise CI per-file lists can be a few hundred KB per CI run: capped and stripped from the DTO.
  The hosted evidence is filtered to the failing files before it leaves the runner.
- **Large change.** It spans shared, runner, server and web. It is recorded as large.

## 8. Assumptions about GWP-383 and GWP-384: review after they landed (2a5f94709)

1. **GWP-383: the job ends with a structured result while the runner has the test copy and the forge.** *Holds as a
   fact:* `SuiteJobs.execute` returns `SuiteJobResult` before `co.cleanup()`, the checkout is a git worktree, and the
   runner has `forgeEnv`. *But the design no longer uses it:* the job runs E2E only, and the unit failures (the only
   ones CI can vouch for) run at a different commit (see 3). Hosted evidence is now collected in the tester shift's
   runner process for the unit commit (4.3.3) and travels on the report (4.4.1). The `regression_ci_evidence` table,
   the `RegressionCiEvidenceReceived` event and the `hostedCi` field on the job result are dropped.
2. **GWP-383: bugs are still filed through `suiteOutcomeEvents` from `Bug:`/`Test:` sections.** *Holds.* The tester
   still reports with `aom test fail`; the runner only checks that every failed job test is named and appends the job
   block. `failureFromSection` stays.
3. **GWP-383: `headSha` given to `suiteOutcomeEvents` is the full SHA of the commit the job tested.** *Does not hold.*
   `headSha` is `shift.start_sha`, the tester worktree's `HEAD` at shift start. The job is queued without a commit and
   checks out the branch tip when it runs (`suite_jobs.commit`). The two differ whenever the branch moved in between.
   *Revised:* each failure is compared at the commit it ran at: unit failures at `headSha` (where `RegressionUnits`
   ran), E2E failures at `suite_jobs.commit` (4.4.3). Both are full SHAs; never a prefix.
4. **GWP-384: `renderExcludedSection` renders the Excluded section into the job message, the tester brief and the
   final message.** *Partly holds.* It is in the job summary, the tester brief and the tester's note (appended by the
   runner), and in `SuiteRunsPanel`. It is not in the server's card message. *Revised:* the Sandbox only section and
   counts are rendered on the server's card message (after the tester's note, which ends with Excluded), in
   `SuiteRunsPanel` directly below `ExcludedList` (via `suiteJobsOf`), and in `EvidencePanel` (4.4.5, 4.5.1). The
   tester-brief preview is dropped (4.4.7).
5. **GWP-384: unit suites still run through `RegressionUnits` in the tester shift and report
   `Test: unit:<suite>:<path>`.** *Holds,* now gated by the scope (`regressionUnitSuites(..., effectiveScope(...))`,
   off by default). `resolveTestFile` goes into `RegressionUnits` as designed.
