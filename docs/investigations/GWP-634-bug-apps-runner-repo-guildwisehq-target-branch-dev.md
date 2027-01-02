# GWP-634: conflict resolution checks: format and lint first, safe fixes, lint findings back to the same DevOps shift

## Question

When DevOps reports a conflict resolution (`Resolved:`), the runner checks it before it moves the branch
(`ShiftSupervisor.conflictPreMoveChecks`). On GWP-605 one import-order error, which Biome can repair by itself, was
reported only after every check had run (about 28 minutes). The resolution was then set aside and the card went back to
the queue. Wanted:

1. format and lint before every slow check;
2. Biome's safe fixes applied automatically, only to the files the resolution itself produced, as a separate commit;
3. a lint error that remains goes back to the same live DevOps shift, which can repair it and report again; the
   resolution is refused only when that shift cannot repair it;
4. slow checks unchanged; 5. progress and the move record say what happened.

## Findings (current code, base 378298c96)

### The flow today

`submit` -> `submitOnce` -> (terminal report) `applyConflictFfSafe` -> `applyConflictFf`
(`apps/runner/src/shifts/supervisor.ts:7808`, `:7828`):

1. `quarantineResolution` (`git/scratch-clone.ts:127`) fetches the scratch clone's `conflict/*` branch into
   `refs/guildwise/quarantine/<shiftId>/<name>` of the main clone. It updates that ref with `+`, so it can be called
   again in the same shift.
2. `conflictPreMoveChecks` (`supervisor.ts:7946`): `resolutionGuards` (tree_revert, mass deletion), a detached
   worktree of the candidate under `<data dir>/conflict-checks/`, an offline submodule fill, then the offline install
   (`prepareWorktree`, at most 5 min), then **one** `runHandoffChecks` call with all suites, then `classifyPreMove`.
3. A failure leads to `setAside(...)`: `s.conflictMove = { status: 'set_aside', refusedBy: 'check', quarantineRef }`. The
   report is then **sent** to the server with that `conflictMove` (`withRequestContainers`, `supervisor.ts:6368`). The
   server marks the request failed (`apps/server/src/commands/conflict-result.ts`), raises a desk alert, and the card goes
   back to Rework/Build ("DevOps tries again, up to 2 attempts").
4. Success: `promoteHandover(mainRepo, q.name, sha)` (create-only `refs/heads/<conflict name>`), then
   `applyConflictResolution({ tip: sha })` (`devops/conflict-ff.ts`) moves the branch by CAS / ff-only.

### What runs, and in which order

- The conflict brief carries only the confirmed **`kind: 'check'`** suites of the repository
  (`apps/server/src/runner-gateway/brief.ts:1589` `conflictChecksOf` -> `checkSuites`). Unit, integration, E2E and image
  suites are **not** run before a conflict move today. "Slow checks" on this path therefore means: typecheck and any
  other configured check suite that is not format or lint. The card's list (unit, integration, image) does not apply to
  this path; nothing is added or removed.
- `checkOrder` (`checks/run.ts:344`): format = 0, **everything else** = 1, typecheck = 2. Lint shares rank 1 with any
  other check suite.
- `runHandoffChecks` (`checks/run.ts:729`) runs **every** check, one after another, with **no stop on the first
  failure**, under one shared `CHECKS_BUDGET_MS`. This is why GWP-605's lint error was reported only after typecheck and
  the rest. The built-in assistant pack check is put first when it applies.
- The refusal text of `runHandoffChecks` (`refusalText`) is written for builders ("run `aom handoff` again"). It is not
  right for DevOps.

### Returning something to the live shift is already possible

`submitOnce` returns `rejected(text)` to the agent's `aom devops-done` call for several reasons (card fence, unknown
outcome, ...). The shift stays open and `reportState` stays `'none'`, so the agent can report again. The only thing that
prevents a second check run today is `c.done = true` in `applyConflictFf`. `submit` already chains terminal reports one
after the other (`s.conflictSubmit`).

At the shift end (`supervisor.ts:3644-3683`) the runner waits for a conflict submit that is still running, then submits
a fallback report from the final text. Nothing would report a resolution that was returned and never re-reported. That
case needs new code (see the design, step 6).

### Scope of the files a fix may touch

`resolutionGuards` returns `changedPaths = diff head..candidate`, so it includes every file the merged-in base changed.
The card asks for "files that the merge resolution changed compared with **both** merge parents". Definition used here:

> A path is in scope when it exists in the resolution as a regular file (mode 100644/100755, not a symlink, not a
> submodule) and its content differs **both** from the branch head (`head`) **and** from every merged-in parent (the
> second and later parents of the merge commits on the first-parent chain `head..candidate`).

In practice these are the conflicted files and the files git merged from both sides: the files only the merge produced.
A file that equals one side is never rewritten. A candidate with no merge commit in `head..candidate` has an empty
scope, so no auto-fix runs (its lint findings simply go back to the shift).

### Biome's behaviour (checked in a scratch copy with the repository's Biome 2.6.6)

`biome check --write --no-errors-on-unmatched --files-ignore-unknown=true --colors=off <files>`:

- sorts imports (assist `organizeImports`, on in this repository's `biome.json`) and formats: both safe;
- leaves an unsafe fix (`noDoubleEquals`, "Unsafe fix: Use === instead") unapplied and says "Skipped 1 suggested fixes";
- exits **1** when errors remain after the fixes, and 0 when clean. Any other exit code, a spawn error or a timeout means
  the fix step failed.
- Formatting is a safe fix too. A test that wants an "unsafe-only" file unchanged must start from an already formatted
  file.

### Working-branch conflicts cannot take an extra commit

For `target.kind === 'working'`, `applyConflictResolution` requires the tip to be **one merge with exactly two parents**
(`conflict-ff.ts:148-153`) that differs from git's own merge only in conflicted paths. A separate auto-fix commit on top
would always be refused there, and loosening that rule is out of scope (it is a security rule). So the **auto-fix runs
only for card targets**. Working-branch targets still get fast-first ordering and findings back to the shift; there,
DevOps amends its merge commit (which keeps both parents).

## Options compared

| Topic | Option | Verdict |
|---|---|---|
| Fast-first | A. Change `checkOrder` / add an early stop inside `runHandoffChecks` for everyone | No: it changes builder handoffs (AC7 risk), and builders want every finding at once |
| | **B. Two `runHandoffChecks` calls in `conflictPreMoveChecks`: fast suites, then slow suites** | **Chosen**: builder path untouched; the same suites, pass rules and classification |
| Fixer | A. Run the suite's configured `fix` command | No: free-form (often `pnpm format` on the whole repository), cannot be scoped to files, and the schema says the runner never runs it |
| | **B. Built-in Biome plan: `biome check --write` on the scoped files, never `--unsafe`** | **Chosen**: exactly what the card names; scoped by file arguments |
| Where the fix commit is made | A. In the DevOps scratch clone | No: the runner never runs git with the box-controlled scratch as the repository (scratch-clone.ts, Rework 1 B3) |
| | **B. In the runner-made detached check worktree of the main clone, on top of the candidate** | **Chosen**: the checks then judge exactly the commit that lands |
| Returning findings | A. Set aside and start a new DevOps shift | No: that is today's slow path |
| | **B. `rejected(text)` from `submitOnce`, reset `c.done`, the same shift re-reports** | **Chosen**: reuses the existing report path; no server change needed for the loop |
| Bound | A. Only the shift's time limit | Weak: one shift could loop for its whole time limit |
| | **B. At most `CONFLICT_FAST_RETURNS_MAX = 3` returns per shift, plus the shift's own time limit** | **Chosen** |

## Design

### 1. `apps/runner/src/checks/run.ts` (small, shared; builder behaviour unchanged)

- New export, next to `checkOrder`:
  ```ts
  /** Format and lint checks: seconds of work. The conflict pre-move step runs them before every other check (GWP-634). */
  export function isFastCheck(suite: Pick<IntegrationSuite, 'name' | 'cmd'>): boolean {
    if (checkOrder(suite) === 2) return false;          // a typecheck is never fast
    if (checkOrder(suite) === 0) return true;           // format
    const t = `${suite.name} ${suite.cmd.join(' ')}`.toLowerCase();
    return /\blint\b|eslint|biome|ruff|clippy|golangci|stylelint|rubocop|flake8|pylint|ktlint|swiftlint/.test(t);
  }
  ```
- `RunChecksInput.assistantPack?: boolean` (absent = true, which is today's behaviour). When false, the built-in pack
  check is not added. The slow run passes `false`, so the pack check runs once, in the fast run.
- `checkOrder`, `judge`, `refusalText`, `splitFindings` and the budgets are **unchanged**. Builder, tester and writer
  handoffs call `runHandoffChecks` exactly as before.

### 2. `apps/runner/src/git/conflict-checks.ts`: the scope

```ts
/** GWP-634: the files only the merge produced (differ from the head and from every merged-in parent); regular files only. */
export async function resolutionOwnPaths(repo: string, head: string, candidate: string): Promise<string[]>
```
- Merges: `git rev-list --first-parent --merges <head>..<candidate>`, and for each one
  `git rev-list --parents -n 1 <m>`, which gives the parents after the first. None: return `[]`.
- `vsHead = diff --name-only --no-renames -z --diff-filter=d head candidate`. For each other parent P:
  `vsP = diff ... P candidate`. Scope = `vsHead` ∩ every `vsP`.
- Keep only `ls-tree -z candidate -- <paths>` entries with mode `100644`/`100755`.
- Cap the scope at 500 paths. Above that, return `[]` and let the caller log that the scope is too large for an auto-fix.

### 3. New module `apps/runner/src/devops/conflict-autofix.ts`

```ts
export const CONFLICT_AUTOFIX_TIMEOUT_MS = 2 * 60_000;
export const AUTOFIX_COMMIT_MESSAGE = 'Apply safe lint and format fixes to the conflict resolution';

export interface FixPlan { cwd: string; argv: string[]; files: string[] }   // files relative to cwd
/** Biome only: a confirmed check suite runs biome, the folder has biome.json(c), and the scope has files under it. */
export function biomeFixPlans(worktree: string, suites: readonly IntegrationSuite[], scope: readonly string[]): FixPlan[]

export type AutoFixResult =
  | { kind: 'skipped'; why: string }                    // nothing to fix with, empty scope, no identity, working branch
  | { kind: 'unchanged' }
  | { kind: 'fixed'; sha: string; files: string[]; fixes: number; outsideRestored: string[] }
  | { kind: 'failed'; reason: string };                 // the fix step itself failed: refuses the move

export async function applySafeFixes(i: {
  worktree: string; candidate: string; scope: readonly string[]; plans: FixPlan[];
  launch: (argv: string[], key: string) => Promise<CheckLaunch>;   // runs.checkLaunch, network none
  env: Record<string, string>;                         // commitEnv(s.identity) + SAFE_GIT_ENV
  signOff: boolean; signal: AbortSignal; spawnImpl?: typeof spawn;
}): Promise<AutoFixResult>
```
- Plan per distinct suite `cwd` (deduplicated): `argv = [bin, 'check', '--write', '--no-errors-on-unmatched',
  '--files-ignore-unknown=true', '--colors=off', ...files]`. `bin` is `<cwd>/node_modules/.bin/biome`, else
  `<root>/node_modules/.bin/biome` when it exists, else `biome` (a missing binary then fails at spawn). **Never
  `--unsafe`, `--fix-unsafe` or a config override.** Use `capture()` from `checks/run.ts` with the launch and the timeout.
- Fix-step failure (`failed`): spawn error / `MISSING_TOOL` / exit 126/127 ("the linter is missing"), timeout, abort,
  or an exit code other than 0 or 1. The reason quotes the last lines of the output.
- After the run, detect changes in the check worktree with the runner's hardened git: `git()` (it already refuses a bad
  `.git` pointer) with `SAFE_GIT_ENV`, `-c core.hooksPath=/dev/null -c core.fsmonitor=false` (export the `SAFE` array of
  `git/scratch-clone.ts` as `SAFE_GIT_ARGS`), `status --porcelain=v1 -z --untracked-files=no --ignore-submodules=all`.
  - Changed paths **outside** the scope: restore them (`restore --source=HEAD --worktree --staged -- <paths>`), record
    them in `outsideRestored` and log a warning. They are never committed.
  - Changed paths **in** the scope: `add -- <paths>`, then `commit --no-verify -m <message>` (body: the files). Apply
    `addSignOff` when `signOff` is on. Identity: `commitEnv(s.identity)`. Without an identity, return `skipped` and do
    not commit.
  - `fixes` = the number of hunks in `git diff -U0 <candidate> <sha>` (lines starting `@@`): the "count of fixes".

### 4. `apps/runner/src/devops/conflict-premove.ts`

- `PreMoveResult` gains optional fields (all variants that can carry them):
  `tip?: string` (the auto-fix commit, when one was made), `autoFix?: { sha: string; files: string[]; fixes: number }`,
  and on the refused variant `fast?: { text: string }` (set only when the failure came from the fast run).
- `CONFLICT_FAST_RETURNS_MAX = 3`.
- `fastReturnText(o)` builds what the shift reads. Do **not** reuse the builder `refusalText`. Contents:
  - "The runner did not move `<branch>`: format or lint fails on your resolution `<sha10>`. No other check was started."
  - when a fix was applied: "The runner already applied Biome's safe fixes to <files> (<n> fixes). The line numbers below
    are after those fixes."
  - per failed fast evidence: `<name> (\`<command>\`) fails: <summary>`, then `ev.introduced` / `ev.elsewhere` lines
    (`file:line message`, as `attribute()` gives them), or `ev.tail` when no file is named, and `Fix: \`<ev.fix>\`` when
    the suite has one;
  - what to do: card target: "fix them in the scratch clone on `<conflict branch>` (a new commit on top)"; working
    target: "amend your merge commit (`git commit --amend --no-edit`, keep its two parents)". Then "run
    `aom devops-done --summary "Resolved: ..."` again: the runner checks again, format and lint first. If you cannot fix
    them, report `aom devops-done --summary "Not resolved: <why>"`." Then "Return <n> of <MAX>; after that the
    resolution is set aside."
  - cut at about 6000 characters.

### 5. `ShiftSupervisor.conflictPreMoveChecks` (`supervisor.ts:7946`): new order

Signature gains `opts: { autoFix: boolean; quarantineName: string }` (`autoFix = c.target.kind === 'card'`).

1. Guards on `candidate`, as today.
2. Worktree, submodules, offline install, as today.
3. **Auto-fix** (only when `opts.autoFix`, `prepProblem === ''`, `s.identity` is set, and `biomeFixPlans` is not empty):
   - scope = `resolutionOwnPaths(mainRepo, head, candidate)`;
   - progress: `applying the safe lint and format fixes to the files the resolution changed (N files)`;
   - `failed`: return `{ refused: 'the safe lint/format fix step failed: <reason>', by: 'check' }`. This is a failing
     check, never "could not run", so the resolution does not land. It is not returned to the shift: the shift cannot
     repair a broken linter.
   - `fixed`: `update-ref refs/guildwise/quarantine/<shiftId>/autofix/<quarantineName> <sha>` (runner namespace,
     forced; it keeps the commit reachable). Then **re-run `resolutionGuards(mainRepo, head, sha)`**: a guard trip
     refuses as `by: 'guard'`. Use the new `changedPaths` from here on. Set `candidate := sha` for the checks.
     Progress: `safe fixes applied automatically: <fixes> fixes in <files> (commit <sha10>)`, plus
     `... restored files the fixer changed outside the resolution: ...` when that list is not empty.
   - `skipped`: one progress line with the reason (for example `no safe fixes: the repository does not use Biome`).
4. **Fast run**: `runHandoffChecks({ suites: suites.filter(isFastCheck), ... })`. Pack included, same launch, signal
   and log dir as today, `headSha: candidate`. Progress `format and lint (before the other checks): <summary>`, then
   `flushProgress(s)`.
   - `classifyPreMove(fast, prepProblem)`. When `failed.length`: return
     `{ refused: c.refusal + first finding lines, by: 'check', fast: { text: fastReturnText(...) }, autoFix }`. The slow
     run does **not** start.
5. **Slow run** (only when there are slow suites): progress `format and lint passed; the other checks start: <names>`,
   then `runHandoffChecks({ suites: suites.filter(s => !isFastCheck(s)), assistantPack: false, budgetMs: max(0,
   CHECKS_BUDGET_MS - fastElapsed) ... })`. The two runs share the one budget they had together, so nothing gets more
   time than today. A failure is refused as today (`by: 'check'`, never returned).
6. Success: `notRun = [...fastC.notRun, ...slowC.notRun].slice(0, 20)`; progress `checks before the move: <fast
   summary> <slow summary>`; return `{ refused: null, notRun, tip, autoFix }`.

An abort at any step returns `aborted()` as today. Check `signal.aborted` after the auto-fix too.

### 6. `ShiftSupervisor.applyConflictFf` / `submitOnce` / shift end

State on `conflictFf` (`ActiveShift`, `supervisor.ts:1075`):
```ts
conflictFf?: {
  target; before; done?: boolean;
  /** GWP-634: format/lint findings returned to this shift and not repaired yet. */
  returned?: { sha: string; text: string; reason: string; quarantineRef: string; report: ShiftReport };
  returns?: number;        // how many times returned in this shift (bound CONFLICT_FAST_RETURNS_MAX)
  finalize?: string;       // set at the shift end: refuse with the pending finding, do not check again
  autoFix?: ConflictMove['autoFix'];
};
/** The text a terminal report of this shift is rejected with (findings returned to the shift). */
conflictReturn?: string;
```

`applyConflictFf` (only the changed parts):
- Not a `Resolved:` summary (for example `Not resolved: ...`, "the shift says it cannot fix it") **and** `c.returned` is
  set: `c.done = true` and `setAside(c.returned.reason + '; returned to the DevOps shift N time(s), not repaired (it said
  it cannot fix it)', 'check', c.returned.quarantineRef)`. Return.
- `c.finalize` set (shift end): the same `setAside` with the `finalize` wording ("the shift ended" / "timed out") and
  without any check. Return.
- After `quarantineResolution`: when `c.returned?.sha === q.sha` (the same resolution reported again, for example an
  `aom devops-done` repeated after its client timed out), set `s.conflictReturn = c.returned.text`, `c.done = false` and
  return **without running the checks again**. This does not count as a return.
- `pre = await this.conflictPreMoveChecks(s, repo, branch, q.sha, { autoFix: c.target.kind === 'card', quarantineName: q.name })`.
- `pre.refused && pre.fast`:
  - when `(c.returns ?? 0) < CONFLICT_FAST_RETURNS_MAX` and the shift is not stopping: `c.returns++`, `c.returned =
    { sha: q.sha, text, reason: pre.refused, quarantineRef: q.ref, report }`, `c.done = false`, `s.conflictReturn = text`.
    Progress: `format/lint findings returned to this shift (return n of 3); no other check was started`, then
    `flushProgress`. Return. Nothing is moved or sent.
  - otherwise: `setAside(pre.refused + '; the limit of 3 returns to the shift was reached', 'check', q.ref)`.
- Success: `const tip = pre.tip ?? q.sha`; `promoteHandover(repo, q.name, tip)`; `checkedSha = tip`. `move({ status:
  'applied', sha: tip, autoFix, returnedToShift: c.returns })`. Any `setAside` / `move` also carries `autoFix` (when
  known) and `returnedToShift` (when > 0).
- The quarantine ref given on a set-aside stays `q.ref` (DevOps' own resolution), as today.

`submitOnce` (`supervisor.ts:8452`), right after `await this.applyConflictFfSafe(s, report)`:
```ts
if (terminal && s.conflictReturn) { const t = s.conflictReturn; s.conflictReturn = undefined; return rejected(t); }
```
Also, while `s.conflictFf?.returned` is pending, reject any terminal outcome other than `devops_done` with "Report
`aom devops-done` with `Resolved:` after fixing, or `Not resolved: <why>`". Otherwise a `devops_not_needed` could close
the request without the refusal.

Shift end (`supervisor.ts`, right after the fallback block at about :3683, before the pending-reports wait):
```ts
const c = s.conflictFf;
if (c?.returned && !c.done && s.reportState === 'none' && !s.cleared && !s.stopAbort.signal.aborted &&
    (!s.stopReason || s.stopReason === 'timeout' || s.stopReason === 'idle')) {
  c.finalize = s.stopReason === 'timeout' || s.stopReason === 'idle' ? 'the shift timed out' : 'the shift ended';
  await this.submit(s, c.returned.report);     // the agent's own Resolved: report, now with the set-aside conflictMove
}
```
A server stop or cancel (`stopAbort`) keeps today's rule: nothing is moved or reported.

Bound: each return needs a new agent report, at most 3 returns per shift, and every pass is inside the shift's own time
limit and `CONFLICT_SUBMIT_WAIT_MS`. No new loop, timer or retry was added.

### 7. Shared and server (small)

- `packages/shared/src/devops/conflict-move.ts`: optional
  `autoFix: z.object({ sha: z.string().max(64), files: z.array(z.string().max(500)).max(50), fixes: z.number().int().min(0) }).optional()`
  and `returnedToShift: z.number().int().min(0).max(20).optional()`. They are optional, so older servers and runners
  are not affected (zod strips unknown keys).
- `apps/server/src/commands/conflict-result.ts`: `conflictResult` adds "Safe lint/format fixes were applied
  automatically in a separate commit <sha10>: <fixes> fixes in <files>." and "Format/lint findings went back to the
  DevOps shift <n> time(s)." to applied and set-aside summaries. `conflictSetAsideAlert` adds the same lines.
- No change to `brief.ts` or `devops-routing.ts`: the rejection text itself tells the shift what to do.
  `scratchCloneNote` (`git/scratch-clone.ts:174`) gets one sentence: "If the runner answers with format or lint
  findings, fix them on the same `conflict/*` branch and run `aom devops-done` again; it runs format and lint first."

### 8. Docs

- `docs/RUNNER.md`, the bullet "Checks before a conflict move (GWP-164)" (about line 2438): the new order (guards ->
  worktree -> submodules -> install -> safe fixes (card targets, Biome) -> format/lint -> returned to the shift or ->
  the other checks), the fix scope, the auto-fix commit and its quarantine ref, the bound of 3 returns, the shift-end
  refusal, and the new progress lines.
- `docs/USER-GUIDE.md` 4.22a: one short paragraph that a DevOps conflict resolution runs format and lint first and gets
  Biome's safe fixes as a separate commit. The builder handoff order stays as documented.

## Acceptance criteria -> design -> tests

| AC | Design | Test (apps/runner/test) |
|---|---|---|
| 1 import-order only lands; separate auto-fix commit touching only resolution files | §3, §5.3, §6 success (`tip`) | `conflict-ff.test.ts` boxed: toy repo with `biome.json`, an offline install step that links `node_modules/.bin/biome` to the workspace Biome; the resolution leaves two imports out of order in the conflicted file. Expect `move.status 'applied'`, `move.sha` = card branch tip, the tip's parent = DevOps' resolution, `git diff --name-only resolution tip` = only that file, message = `AUTOFIX_COMMIT_MESSAGE`, `move.autoFix.files`, no `set_aside`, a single report |
| 2 non-fixable lint reaches the same shift before any slow check | §5.4, §6 return, `submitOnce` | boxed, checks `lint` (fails) + `typecheck` (writes a marker): the first `devops_done` answer is `accepted: false` with the findings text (file:line); the typecheck marker does not exist; `launches` holds no typecheck argv; the progress order shows `format and lint` before `returned to this shift`; same `shiftId` |
| 3 re-report re-checks fast-first and lands, no new queue entry | §6 (`c.done` reset, sha change) | the harness gets an `onRejected(clone)` hook that repairs and reports again; the second answer is accepted; `move.status 'applied'`, `returnedToShift: 1`; exactly one `shift.report` was sent |
| 4 shift ended / says cannot fix / budget used up: refused with the lint finding | §6 not-Resolved, `finalize`, `CONFLICT_FAST_RETURNS_MAX` | three tests: (a) the session ends after the rejection, so the shift-end report carries `set_aside`, `refusedBy: 'check'`, and the reason has the lint summary; (b) `Not resolved: ...` after a return gives `set_aside` with the finding; (c) 4 failing re-reports with different shas: the 4th is set aside at once (`limit of 3 returns`) |
| 5 never untouched files, never unsafe fixes | §2 scope, §3 argv | `conflict-autofix.test.ts` (temp git repo with a real merge, real Biome): a file only the base changed with an import-order problem, and a resolution file with a formatted `==` (unsafe only): both byte-identical afterwards, result `unchanged`; `argv` never contains `--unsafe`. `conflict-checks.test.ts`: `resolutionOwnPaths` excludes files equal to either parent, symlinks, deletions; `[]` without a merge |
| 6 no check removed or weakened | §1, §5.5 | the union of the evidence names of the fast and slow runs equals one `runHandoffChecks` run over all suites (with and without the pack); a passing lint plus a failing typecheck is `set_aside` and not returned; a fix step that fails (missing binary, timeout via a tiny timeout seam, exit 2) is `set_aside` with `the safe lint/format fix step failed` |
| 7 builder handoffs unchanged | §1 (`assistantPack` defaults to true, `checkOrder` untouched) | `handoff-checks.test.ts`, `handoff-check-cache.test.ts`, `handoff-checks-offline.test.ts` and `handoff-guards.test.ts` pass unchanged; a unit test for `isFastCheck` (format, `biome check .`, `pnpm lint`, eslint: fast; `tsc`, `pnpm -r typecheck`, `pnpm test`: not) |

Test plan item 7 (fix-step failure) is covered under AC6. Item 8 (builder regression) is covered under AC7.

## Risks and traps

- **Existing tests that fail a check named `lint`** in `conflict-ff.test.ts` now take the return path. Tests 768, 820,
  952 and 835 should still pass: the fake session ends after the rejection, and the shift-end finalize sends the same
  `set_aside` with the same reason prefix (`the checks refused the resolution: lint: ...`) and the same progress line.
  Test **912** ("a devops-done retried while the runner still checks waits") asserts that the first answer is
  `accepted: true` and the second is "already recorded". It tests report serialization, not lint, so change its failing
  check to a slow one (`name: 'typecheck'`). The assertions then keep their meaning. Run the whole file first and list
  every test you changed, and why, in the handoff.
- **Check sandbox writes**: the fixer runs project code (Biome from `node_modules`) in the check sandbox, which has the
  same trust as the lint check that already runs there and installs into that worktree. After it, the runner runs git in
  that worktree only through `git()` (pointer check) with the SAFE flags and env, and commits only scope paths.
- **Line numbers** in the returned findings refer to the auto-fixed files. The text says so.
- **Each re-report re-installs dependencies offline** (a new check worktree). This is accepted: it is bounded by the
  5-minute prep budget and by the 3 returns. Keeping the worktree between attempts is a possible later optimisation, not
  part of this card.
- **Working-branch conflicts** get no auto-fix (the two-parent rule). Their findings still go back to the shift.
- Only Biome has an auto-fix. Other linters still get fast-first ordering and findings back to the shift.
- **Size**: about 300-400 changed lines of product code (supervisor, a new module, run.ts, conflict-checks, premove,
  shared, server, docs) plus tests. Treat it as a large card.

## Recommendation

Build the design above: fast/slow split only on the conflict path, Biome safe fixes on the files the merge produced as a
separate runner commit (card targets), and the findings returned through `rejected()` with a bound of 3 returns and a
refusal at the shift end. No check is removed, and builder handoffs are untouched.
