# GWP-323: guard tests at hand-off (video-screens, private-pushes, mail-paths-from, ci-audit)

Design report. Base: `development` at f5cdc147.

## 1. Question

Some test files in GuildwiseHQ scan the whole codebase instead of checking only the modules they import. The builder's
hand-off unit run is `vitest related <changed files>`, so it never selects these tests for a new page, a new file that
pushes, or a new CI trigger. They pass at hand-off and fail later in CI (GWP-307, GWP-315, GWP-313). How do we make the
runner's hand-off checks run them when a card's diff could break them, without slowing down cards that cannot?

## 2. Findings

### 2.1 What each guard actually scans (read and run on the base)

| Guard file | What it scans | Imports (so `related` already picks it for) | Cost on this box |
|---|---|---|---|
| `apps/web/src/test/video-screens.test.ts` | Walks **all of `apps/web/src`** and matches every file against the page globs in `e2e/video/screens.json`. Reads the specs in `e2e/video/*.spec.ts` and `SECTION_VIDEOS` (`lib/videos.ts`). Checks that every glob still matches a file, so **deleting or renaming** a web file can break it too. | `lib/videos.ts`, `@aom/shared` | 4 tests, 3.2 s |
| `apps/runner/test/private-pushes.test.ts` | "push audit" describe: walks **all of `apps/runner/src`** for a quoted git `push` argv, with an allow list (`ALLOWED`). Also checks that named release modules import `merge-repo.ts`. The first describe is a behavioural ship test (real temp git repositories). | `git/merge-repo.ts`, `git/release-ship.ts` | 4 tests, 5.8 s |
| `apps/runner/test/private-pushes-ops.test.ts` | **Not a codebase scan.** 13 behavioural tests that drive real git repositories (publish, pin, hygiene, merged check, CAS refs), each with a 120 s timeout. | Every module it covers (`hygiene`, `merged`, `release-publish`, `submodule-pin`, `merge-repo`) | minutes |
| `apps/server/test/mail-paths-from.test.ts` | Counts every send site (`mailer.send`, `sendQuietly`, `sendSecurityMail`, `sendMemberMail`) across **all of `apps/server/src`**, and nodemailer imports across `apps/server/src` **and `apps/server/scripts`**. Then sends each kind in-process. | `mail/*`, `runner-gateway/signed-sweep.ts` | needs the server suite's globalSetup (Postgres test DB) |
| `apps/server/test/ci-audit.test.ts` | Reads `.github/workflows/ci.yml` (triggers, audit job, pinned actions, mail sink); lists `.github/` and `.github/workflows/` for Dependabot files. | nothing | needs the server suite's globalSetup (Postgres test DB) |

Notes:
- `private-pushes-ops` does not catch the failure the card describes. A new file that pushes directly is invisible to it,
  `related` already selects it whenever one of its modules changes, and running it for every `apps/runner/src` change
  would cost minutes and hit the known temp-root issues of git-heavy runner tests in the check sandbox. **The guard rule
  for private-pushes therefore runs `private-pushes.test.ts` only.** The card allows narrowing ("narrow or widen to
  match"), and AC2 names either file.
- `vitest related --run <test file>` runs that test file (vitest selects a spec when the spec itself is in the related list).
  Checked here: `vitest related --run --passWithNoTests src/test/video-screens.test.ts` in `apps/web` ran exactly that file.
  The guard can reuse the workspace's confirmed unit command unchanged.
- The two server guards load `apps/server/vitest.config.ts`, whose `globalSetup` creates a per-run Postgres database
  (`AOM_TEST_RUN_ID`). They must be launched exactly like a builder's unit run (test services, run id, test root), not as a
  plain check. Run without the service they fail at `connect ECONNREFUSED 127.0.0.1:5433`, which the existing
  `environmentProblem` turns into a could-not-run environment result. That is the constraint's behaviour.

### 2.2 Two guards already fail on the base

Run on f5cdc147:
- **video-screens**: `puts every page in a video, in planned or in exclude` fails with
  `apps/web/src/pages/BuilderBenchmark.tsx: expected false to be true` (GWP-307's page is not mapped in `e2e/video/screens.json`).
- **private-pushes**: `no file other than the listed ones passes a quoted push to git` fails with `["review/benchmark/stage.ts"]`
  (GWP-315: `setGit(seed, ['push', '-q', host, ...])` pushes to its own temp bare repository, not to any origin).

Once guards run at hand-off, every builder card that touches `apps/runner/src` would be refused until private-pushes is
green again. Owner decision (CEO, this shift): **these are fixed in two separate bug cards, not in this card**, and
GWP-323 waits on both (see §7). The guard tests are not changed here.

### 2.3 How the hand-off checks work today (what to reuse)

- `runHandoffChecks` (`apps/runner/src/checks/run.ts`) runs two groups: **checks** (one at a time, own budget; the
  built-in assistant pack check is `unshift`ed first when `assistantPackApplies`), then **unit jobs** (up to `concurrency`
  at once, never two that share an `exclusive` resource, rows kept in job order). Unit jobs come from
  `handoffUnitRuns(units, changedPaths, exists)` and then `narrowUnitRun`.
- A unit job is launched with `launch(argv, key, { unit: true })`. The supervisor then adds the declared test services, an
  `AOM_TEST_RUN_ID` and the test root. It is judged by `judgeUnit` + `countsText` + `environmentProblem`, cached per head
  and listed in `couldNotRun` when it produced no verdict.
- Units are **builder only**. The server's `checksBrief` sends `checks.units` only to a builder ("a tester never does"), and
  the supervisor sets `units = roleKey === 'builder' ? cb.units : []`. A tester's hand-off runs the confirmed checks only.
- `changedPaths` is `git diff --name-only <base>...HEAD` (`computeCardDiff`). Added, modified and deleted files are in it,
  and with no `-M` a rename shows as both its old and new path. That is the "added, modified, renamed" the constraint asks
  for. Unlike unit runs, the guard matching must **not** filter by "still exists at head".
- Builders may not edit `e2e/**`. `aom e2e-change` is open to planner, architect and reviewers only. The runner sees a
  card's recorded e2e-changes only in the brief taken at shift start (`brief.e2eChanges`), not ones recorded during the
  shift.
- Per-project extra checks: the confirmed `IntegrationSuite` list has no notion of "run this file when that path changes".
  So the rule table is runner code, as the constraint says. It is not a project setting.

## 3. Options

**A. Prompt line only.** Tell builders and testers to run the guards. This costs nothing, but it is the control that
already failed three times. Rejected as the only measure. It is kept as the tester's first line and as the "run them
yourself first" hint.

**B. Add the guard files to the related unit run of their workspace** (append to `{files}`). This saves one vitest start.
But a guard failure gets mixed into the ordinary unit row: the report cannot show a guard row with its own counts, the
refusal cannot name the guard, a narrowed run would need special cases, and a `.github/**`-only diff has no unit run to
append to. Rejected.

**C. Separate guard jobs, one per matched rule, in the unit group, run first.** Each guard gets its own evidence row
(name, pass/fail, counts), its own refusal text and its own cache key. It is never narrowed, because it never goes
through `narrowUnitRun`. It uses the workspace's confirmed unit suite for the command, toolchain, launch, test services,
exclusive resources and timeout. No match means no job and no cost. **Chosen.**

**D. Guards as plain `check` jobs (first group).** The checks group launches without test services or a run id, so the
server guards cannot reach Postgres. Rejected.

## 4. Design

### 4.1 The rule table (one table, data only): `packages/shared/src/runs/handoff-guards.ts`

The table is data, so the runner (matching, jobs) and the shared shift prompt (checklist line) read the same entries.
It follows the precedent of the assistant pack, whose constants are in `packages/shared/src/release/docs-prep.ts` while
the logic is in `apps/runner/src/checks/assistant-pack.ts`. Export it from the shared index.

```ts
export interface HandoffGuard {
  /** Short name, shown in the report and the refusal ("guard <name>", at most 50 chars). */
  name: string;
  /** The unit suite folder it runs in (a confirmed unit suite's cwd), repository-relative. */
  workspace: string;
  /** The guard test files, relative to `workspace`. The guard applies only when they all exist at the card's head. */
  tests: readonly string[];
  /** Changed-path globs (repository-relative, picomatch with dot:true) that make it run. */
  triggers: readonly string[];
  /** One line: what it checks, used in the refusal, the prompt line and the docs. */
  about: string;
  /**
   * Where a failure is normally fixed. When the handing-off role may not edit this path and its scope defers (a builder),
   * a failure is `deferred`, owed by that path's owner, instead of refusing.
   */
  fixIn?: string;
  /** Own time limit in minutes (default 3). */
  timeoutMin?: number;
}

export const HANDOFF_GUARDS: readonly HandoffGuard[] = [
  {
    name: 'video-screens',
    workspace: 'apps/web',
    tests: ['src/test/video-screens.test.ts'],
    triggers: ['apps/web/src/**', 'e2e/video/**'],
    about: 'every web page is mapped in e2e/video/screens.json (a video, planned or excluded), and every glob there still matches a file',
    fixIn: 'e2e/video/screens.json',
  },
  {
    name: 'private-pushes',
    workspace: 'apps/runner',
    tests: ['test/private-pushes.test.ts'],
    triggers: ['apps/runner/src/**'],
    about: 'no runner file passes a quoted git push outside the allow list: pushes go through the private merge repository',
  },
  {
    name: 'mail-paths-from',
    workspace: 'apps/server',
    tests: ['test/mail-paths-from.test.ts'],
    triggers: ['apps/server/src/**', 'apps/server/scripts/**'],
    about: 'only the mailer imports nodemailer, and every server send names a kind that has its From test',
  },
  {
    name: 'ci-audit',
    workspace: 'apps/server',
    tests: ['test/ci-audit.test.ts'],
    triggers: ['.github/**'],
    about: 'CI runs on pull requests and pushes to main only (no new trigger), with the pinned audit job and no Dependabot',
  },
];
```

Trigger choices, from §2.1:
- video-screens uses all of `apps/web/src/**`, not only `pages/`. The page globs live in `screens.json`, any web file can
  match them, and deleting a file can empty a glob. It also uses `e2e/video/**` (the map and the specs). The test takes
  3 s, so the wider trigger is cheap.
- mail-paths-from uses all of `apps/server/src/**` plus `scripts/**`. A send site anywhere in the server counts, not only
  in `mail/` or `runner-gateway/`.
- ci-audit uses `.github/**`, which covers `workflows/` and a `dependabot.yml` at the `.github` root.
- private-pushes-ops is not in the table (§2.1).
- Not covered on purpose: a change in `packages/shared` code that the web guard imports (`VideoScreenMapSchema`,
  `videoGlobMatches`). That is rare, CI still runs the full suites, and a fifth trigger can be added later as one line.

### 4.2 Matching and job planning: new `apps/runner/src/checks/guards.ts` (beside `assistant-pack.ts`)

```ts
export interface GuardPlan {
  guard: HandoffGuard;
  /** The unit suite it runs in, or why it cannot run here. */
  suite?: IntegrationSuite;
  argv?: string[];
  skipped?: 'no_match' | 'no_suite';
}

/** The guards this repository has (all test files exist at head); a repository without them gets none: silent. */
export function presentGuards(worktree: string, table = HANDOFF_GUARDS): HandoffGuard[];

/** The guards whose triggers match a changed path (added, modified, deleted, either side of a rename; no exists filter). */
export function matchingGuards(changed: readonly string[], guards: readonly HandoffGuard[]): HandoffGuard[];

/**
 * One plan per present guard: matched ones get the suite and argv; others are `no_match`. The suite is the confirmed unit
 * suite (kind unit, with a handoffCmd that holds `{files}` as a whole argument) whose normalised cwd equals `workspace`,
 * else the deepest one whose folder contains it. The argv is `withFiles(suite.handoffCmd, guard.tests)`.
 * None: `no_suite` (listed as skipped with the reason; it does not block).
 */
export function planGuards(i: { worktree: string; changed: readonly string[]; units: readonly IntegrationSuite[]; table?: readonly HandoffGuard[] }): GuardPlan[];
```

- Matching uses `picomatch(guard.triggers, { dot: true })` on normalised forward-slash paths. The runner already
  depends on picomatch (`shifts/guard.ts`).
- For GuildwiseHQ the argv is, for example, `npx vitest related --run --passWithNoTests src/test/video-screens.test.ts`
  in `apps/web`. That is the same command, toolchain and sandbox launch as the workspace's own hand-off unit run.
- `table` is a parameter only so the unit tests can pass a fifth entry. Production passes `HANDOFF_GUARDS`.

### 4.3 `runHandoffChecks` (`apps/runner/src/checks/run.ts`)

New input:

```ts
/** The unit suites the guards may run in (a builder: its units; a tester: `checks.guardSuites`). Absent: no guard runs. */
guardUnits?: readonly IntegrationSuite[];
/** Test seam; production uses HANDOFF_GUARDS. */
guardTable?: readonly HandoffGuard[];
```

The flow changes are:
1. After `checkJobs` are built and before the `handoffUnitRuns` loop, call
   `planGuards({ worktree, changed: i.changedPaths, units: i.guardUnits ?? [], table })`. For each matched plan with a
   suite, put a job **at the head of `unitJobs`** (in table order):
   `{ suite: { ...plan.suite, name: \`guard ${guard.name}\` }, kind: 'unit', argv, timeoutMin: guard.timeoutMin ?? 3, guard }`.
   Add the `guard?: HandoffGuard` field to `Job`. The suite keeps its `exclusive` list, so a guard never overlaps a run
   that must not share its resource. Running first means a long related run can never starve the guards of budget, the
   same reason the assistant pack check runs first. Guard jobs **never** go through `narrowUnitRun`, so they run whether
   or not the related run was narrowed.
2. In `runJob`'s unit branch, a guard job is judged like a unit run (`judgeUnit`, `countsText`, `environmentProblem`,
   budget cut, cache). There are three additions:
   - **Zero tests counted** with exit 0 is `error`, `noRun`: "the guard test file did not run (no tests counted): check
     the guard table". `--passWithNoTests` must never turn a wrong path into a pass.
   - **Failing assertions**: when `failed`, fill `introduced` with up to 20 lines from
     `failingTests(output, 10)`. Each line is `FAIL <workspace>/<file> > <test name>: <first line of the message>`, cut to
     300 characters, and `introducedCount` is set. It is attributed like the other unit rows, so the refusal and the
     reviewers' evidence show the failing assertion, for example
     `... > puts every page in a video, in planned or in exclude: AssertionError: apps/web/src/pages/X.tsx: expected false to be true`.
   - **Deferral**: if `failed` && `guard.fixIn` && `i.scope?.defer` && `!i.scope.mayEdit(guard.fixIn)`, then
     `status: 'deferred'`, `owed` = those lines, `owedBy = i.scope.ownerOf(guard.fixIn)` (the tester), and
     `summary: "<counts>; owed by the tester: the fix is in e2e/video/screens.json, which a builder may not edit; does not block this handoff"`.
     Only video-screens has `fixIn`. The other three always refuse a builder.
3. The evidence row is a normal `CheckEvidence` with `kind: 'unit'` and `name: 'guard <name>'`. No schema change is
   needed. Its summary is "passed: 4 tests in 1 file" or "1 failed, 3 passed of 4 tests in 1 file", like a unit row.
4. **Refusal text** (`refusalText`): for a blocking row whose job was a guard, add one line before the findings:
   `the guard "<name>" (<workspace>/<tests>) checks the whole codebase, not only the files you changed: <about>. It ran because the card changed <first matching path> (and N more).`
   A tester or writer's `scope.reportHint` is appended when `guard.fixIn` (or, without one, the first trigger) is a path
   the role may not edit. Pass the guard metadata through a parallel array, as `notRuns` is passed today, or keep a
   `Map<CheckEvidence, HandoffGuard>`. Do not add fields to `CheckEvidence`.
5. **Report of every guard** (requirement 4): `RunChecksResult` gets
   `guards: Array<{ name: string; ran: boolean; status?: CheckStatus; counts?: string; skipped?: 'no_match' | 'no_suite' }>`.
   The `summary` line gets one sentence after the checks, only when the repository has guards:
   `Guard tests: video-screens passed (4 tests); skipped, no changed path matched: private-pushes, mail-paths-from, ci-audit.`
   (`no_suite` reads "skipped, no unit suite for apps/server runs at handoff".) The supervisor appends `summary` to the
   hand-off note (`checkNote`), so reviewers see it on the card. The refusal text gets the same sentence at its end. A
   repository without the guard files gets no sentence at all.
6. **No match, no change**: planning is a handful of `existsSync` calls and a picomatch test. No job, no spawn, no extra
   evidence row. The check list and order are the same as today. Only the summary sentence is added (it is not a check).
   The regression test asserts the job argv list and order are identical.

`CHECK_EVIDENCE_MAX` (20) needs no change. At most four guard rows are added, and the existing cap keeps the blocking
rows first.

### 4.4 Who runs the guards: builder and tester

The card's title asks for both, and the video-screens deferral only closes the loop if the tester's hand-off enforces it.

- **Builder**: `guardUnits = units` (the confirmed unit suites it already gets).
- **Tester**: the server sends no unit suites to a tester today. Add an optional
  `checks.guardSuites: z.array(IntegrationSuiteSchema).max(UNIT_SUITES_MAX).optional()` to the brief schema
  (`packages/shared/src/protocol/runner.ts`, next to `units`) and send it from `checksBrief`
  (`apps/server/src/runner-gateway/brief.ts`) for `agent.role_key === 'tester'`, as `unitSuites(s, repo)`. Document it:
  "used only to run the hand-off guard tests, never a related run". An older runner ignores it. With an older server the
  tester gets no `guardSuites`, guards are `no_suite`, and the prompt line is the only control.
- **Writer and other roles**: no guards.
- The tester's scope has `defer: false`, so a failing guard refuses the tester. That includes video-screens: AC1's
  "refused" holds at the tester stage.

Supervisor wiring (`ShiftSupervisor.handoffChecks`, `apps/runner/src/shifts/supervisor.ts`):
- `const guardUnits = role === 'builder' ? units : role === 'tester' ? (cb.guardSuites ?? []) : [];`
- In the early return at `cb.suites.length === 0 && units.length === 0 && !packPossible`, also keep going when
  `guardUnits.length && presentGuards(wt.path).length`. In the second early return after `changedPaths` is known, also
  keep going when `matchingGuards(changedPaths, presentGuards(wt.path)).length`.
- `decideCheckServices` is computed when `units.length || guardJobsPossible`, so a tester's or a `.github`-only builder's
  server guard gets the declared Postgres service and a run id, through the existing `launch(…, { unit: true })` branch.
- `handoffConcurrency({ jobs: units.length + matchedGuards })`.
- Budget: **no change to `handoffBudget`**. Guards run inside the existing unit budget, first. The constraint says they
  must fit inside the existing budget. For a tester the unit group gets what is left of the total after the checks.
- Pass `guardUnits` to `runHandoffChecks`. No other wiring is needed.

### 4.5 Shift prompt line (requirement 5): `packages/shared/src/prompt/shift-prompt.ts`

The line must appear only in projects that have the guards, and the shared prompt cannot see the repository. So the
runner enriches the brief at shift start:
- Add an optional field to the brief's `checks` object: `guards: z.array(z.string().max(50)).max(10).optional()`
  ("the hand-off guard tests present in this repository, filled by the runner"). The server never sends it.
- In the supervisor, where `s.brief` is set for the shift (`s.brief = withVaultContexts(msg.brief, …)`, around line 2281),
  for builder and tester shifts with a worktree, set `brief.checks.guards = presentGuards(wt).map((g) => g.name)`.
  `card.get` (and so `aom card`) already serves `s.brief`.
- `renderShiftPrompt`: for `role.key === 'builder' || 'tester'` with `brief.checks?.guards?.length`, render a block in
  "Checks on handoff". Make the section also render when only guards are present. The block is built from
  `HANDOFF_GUARDS` filtered to those names:

  > Guard tests: these check the whole codebase, not only the files you changed, so the related unit run never picks them.
  > A card that adds or changes a web page, a file that pushes, a mail send or a CI trigger must pass them before hand-off.
  > The runner runs each one at your hand-off when your diff touches its paths, and refuses while it fails. Run the
  > matching ones yourself first:
  > - video-screens: `apps/web/src/test/video-screens.test.ts` (in apps/web), when apps/web/src/** or e2e/video/** changed: <about>
  > - private-pushes: … - mail-paths-from: … - ci-audit: …
  >
  > Builder only: a video-screens failure whose fix is in e2e/video/screens.json is owed by the tester and does not block you. Name the page in your handoff note.
  > Tester only: run the guards that match the card's diff and report the result in `aom test pass|fail`. A video-screens failure owed by the builder's hand-off is yours: map the page in e2e/video/screens.json.

### 4.6 Docs

- `docs/RUNNER.md` → "Handoff checks": a new bullet **Guard tests (GWP-323)** after "Assistant pack". It covers the
  table (where it lives, its fields, the four entries with their triggers), the matching (card diff against base,
  deletions and both sides of a rename count), the jobs (first in the unit group, the workspace's unit command with the
  guard file, never narrowed, inside the existing budget), the verdicts (as unit runs, zero tests is an error,
  environment problems are could-not-run), the video-screens deferral for builders, builder and tester only, the
  report sentence, and "adding a guard = one entry + its test".
- `apps/web/src/help/articles/board-and-cards.md` → "Checks before review": one short paragraph in user words. **Trap**:
  editing a help article triggers the assistant pack check. Run `pnpm --filter @aom/server assistant:pack` and commit
  the regenerated pack in the same card.

## 5. Owner decisions in this design (and deviation from AC1)

Asked this shift (CEO answer):
1. **Base failures** (§2.2) are separate bug cards, and GWP-323 waits on them. The BA opens them (see §7).
2. **AC1 deviation for builders.** A builder's failing video-screens guard is **reported by name with the failing
   assertion but does not refuse the builder**. It becomes `deferred`, owed by the tester, because the usual fix is in
   `e2e/video/screens.json`, which a builder may not edit (decisions 9b9d0ba6, c823d222). The tester's hand-off runs the
   guard and is **refused** while it fails. That is where AC1's "refused" holds.
   The CEO asked for a stricter form: defer only when an e2e-change for `e2e/video/screens.json` is recorded, otherwise
   refuse. The runner cannot support that without new server plumbing. It sees only the shift-start snapshot of
   `brief.e2eChanges`, and a builder cannot record an e2e-change (`aom e2e-change` is open to planner, architect and
   reviewers only). That refusal would be a dead end inside the shift. So the design uses the CEO's stated fallback: plain
   deferral, always owed by the tester and shown on the card.
   Optional small improvement for the builder: when `brief.e2eChanges` (shift-start snapshot) has no open or made entry
   naming `e2e/video/screens.json`, the deferred summary adds "no E2E change is recorded for it yet: a reviewer should
   record one". Pass the snapshot's paths in as `RunChecksInput.e2eChangePaths?: string[]`.

## 6. Acceptance criteria → design

| AC | Where |
|---|---|
| New page → video-screens runs even though related does not select it; refused naming the guard and the assertion | §4.2 trigger `apps/web/src/**`; §4.3 job + failing-assertion lines + refusal line. **For a builder it is deferred (owed by the tester), and the tester's hand-off is refused** (§5.2, owner-approved deviation). |
| New pushing file under apps/runner/src → refused by private-pushes | §4.1 entry (private-pushes.test.ts; -ops dropped, §2.1); §4.3 |
| Trigger change in .github/workflows → ci-audit runs, refused naming ci-audit | §4.1 `.github/**`; §4.3 |
| Server mail path change → mail-paths-from runs, failure refuses | §4.1 `apps/server/src/**`, `scripts/**`; §4.3 (unit launch with test services) |
| Guards run when the unit run is narrowed | §4.3.1 guard jobs never pass `narrowUnitRun` |
| No match → no guard, checks unchanged, no extra time | §4.3.6 |
| Report shows each guard ran (pass/fail, counts) or skipped | §4.3.3 rows + §4.3.5 `guards` + summary sentence |
| One table; a fifth guard = one entry + its unit test | §4.1 data table; §4.2 `table` seam; the prompt renders from the table |
| Builder and tester prompts carry the checklist line, proven by a test | §4.5 + test below |
| RUNNER.md and the help article describe guards and the table | §4.6 |

## 7. Order, dependencies and follow-ups (for the BA)

- **Open two high-priority bug cards and block GWP-323 on both** (`aom block --on dependency <REF>`). Without them, every
  runner card is refused as soon as a runner with these guards is in use.
  (a) GWP-315 follow-up: `private-pushes.test.ts` flags `apps/runner/src/review/benchmark/stage.ts`, which pushes only to
  its own temp bare repository. Fix it with an allow-list entry and its reason, or by routing the push the way the guard
  expects. The bug card decides which.
  (b) GWP-307 follow-up: map `apps/web/src/pages/BuilderBenchmark.tsx` in `e2e/video/screens.json` (a video, planned or
  exclude). This is tester or e2e work, done through the e2e-change route.
- Possible overlap: GWP-321 (shift surface) may touch `shift-prompt.ts`. Rebase conflicts only, no shared design.

## 8. Test plan (builder: unit tests; tester: manual)

`apps/runner/test/handoff-guards.test.ts` (new):
- `matchingGuards`: a new `apps/web/src/pages/X.tsx` gives video-screens only. `apps/runner/src/review/x.ts` gives
  private-pushes only. `.github/workflows/new.yml` and `.github/dependabot.yml` give ci-audit. `apps/server/src/mail/x.ts`
  and `apps/server/scripts/x.ts` give mail-paths-from. A deleted path and both sides of a rename match. `apps/desktop/**`,
  `docs/**` and `packages/**` give none.
- `presentGuards`: a temp worktree without the test files gives []. With only some, only those are returned.
- `planGuards`: suite selection by cwd, deepest-folder fallback, `no_suite` when no unit suite has a `{files}`
  handoffCmd, and the argv equals `withFiles(handoffCmd, tests)`.
- A fifth entry passed as `table` is planned and run with no other change (the "one entry" AC).

`apps/runner/test/check-run.test.ts` / `check-parallel` / `check-could-not-run` (extend; use the fake `spawnImpl` and
`launch` those suites use):
- Matching diff: a job with argv `[…handoffCmd, 'src/test/video-screens.test.ts']` and cwd `apps/web`, launched with
  `{ unit: true }`, runs **before** the related run. A row named `guard video-screens` holds the counts.
- A failing guard refuses. The refusal names `guard "video-screens"`, the test file, the `about` text and the
  `FAIL … > test name: AssertionError …` line.
- Builder scope (`defer: true`, `mayEdit` false for `e2e/**`): a failing video-screens guard is `deferred`, owed by the
  tester, and does not block. A failing private-pushes guard still refuses. Tester scope: video-screens refuses.
- Narrowed: a unit suite whose related scope is too wide gets a narrowed row, and the guard row is still there with its
  full argv.
- Missing toolchain (spawn ENOENT, exit 127, `: not found`): `error`, listed in `couldNotRun`, worded as could-not-run.
  An ECONNREFUSED loopback output: environment problem. Exit 0 with no counts: `error` "did not run".
- No matching diff: the argv list, order and evidence equal today's (snapshot the jobs), and `guards` lists all as `no_match`.
- Abort: a guard in flight when the signal fires is "stopped", the same as other unit jobs (`check-abort`).
- Cache: a second run at the same head does not spawn the guard again.

`packages/shared/test/prompt.test.ts` (extend): a builder and a tester brief with `checks.guards: [...]` contain the
"Guard tests" block naming the four files. A reviewer brief, or a brief without `guards`, does not. The builder and tester
role sentences differ as in §4.5.

`apps/server` (extend the checks brief test): a tester gets `checks.guardSuites` (the repository's unit suites), and a
builder does not get it (it has `units`).

Run as well: check-run, check-parallel, check-abort, check-could-not-run, handoff-checks-offline, assistant-pack-check,
handoff-checks. The guard files themselves: video-screens and private-pushes stay red until the two bug cards land, and
the server guards need the test database (leave them to the tester or CI if the sandbox has no Postgres).

Manual (tester, on a scratch branch, after the bug cards land): add a dummy page under `apps/web/src/pages` without a
mapping. The builder's hand-off shows `guard video-screens` deferred (owed by the tester) and the tester's hand-off is
refused naming it. Revert it. Add `workflow_dispatch:` to `ci.yml`: the builder's hand-off is refused naming
`guard ci-audit`. Revert it. A docs-only card shows "Guard tests: … skipped, no changed path matched".

## 9. Risks

- **Server guards need the test database.** A `.github`-only or tester hand-off now starts the server suite's
  `globalSetup` (create database + migrations) for a 50-line test. The time is unmeasured here (no Postgres in this
  sandbox). It uses the guard's own 3-minute limit inside the unit budget. If the service is down, it is a could-not-run
  environment refusal with the DevOps hint, the same as the server unit run today.
- **Wider triggers mean more runs**: about 3 to 6 s for web and runner. That is acceptable and is the point of the card.
- **A guard red on development** refuses unrelated cards in its area. This is the same policy as lint ("any file"). The
  bug cards in §7 must land first.
- **Prompt drift**: the prompt renders from the same table as the runner, so they cannot disagree.
- **Old runner + new server**: `guardSuites` is ignored. **New runner + old server**: the tester has no `guardSuites`,
  guards are `no_suite`, and the prompt line remains.
