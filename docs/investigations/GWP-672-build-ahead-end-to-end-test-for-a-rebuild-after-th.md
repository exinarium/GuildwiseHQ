# GWP-672 Build ahead: end-to-end test for a rebuild after the base card is cancelled or reopened

Design report. Repository GuildwiseHQ, target branch development. Written before GWP-666 landed. GWP-613 and GWP-612
have landed: their code is on the working branch (`commands/dependency-decisions.ts`, `git/rebuild.ts`,
`dispatcher/stack.ts`, migration 3074).

## 1. The question

GWP-613's rebuild of a stacked branch (B built ahead on A's branch, A cancelled, "rebuild" chosen) is covered only by
server and runner unit suites. Add end-to-end coverage that runs the real server, runner, mock agents and git together:

1. A is cancelled and "rebuild" is chosen. B's new branch has none of A's commits, and B goes through its checks again.
2. A is reopened and lands. B then lands normally.
3. The runner answers "busy". The server does not ask again at once, and the retry pass asks again.

Also fix the comments that still say a busy rebuild is asked again at once, and decide what to do with migration 3074.

## 2. Findings

### 2.1 The harness to copy already builds ahead

- `e2e/tests/dependency-kind.spec.ts` already gets a card **stacked** on another card's branch with the mock runner, on
  the classic workflow. A has `mock: { test: ['hang', 'ok'] }`, so it passes review and then hangs in test (Tess, the only
  tester, is held). B, with a `code` dependency on A, gets `stack_base_card_id = A` and
  `stack_base_sha = A.reviewed_sha`. Later, `POST /api/cards/:id/release` frees the hanging shift (the next mock attempt
  answers `ok`), and `POST /api/cards/:id/finalize {action:'merge'}` lands a card that is queued at `finalize`.
  The runner always advertises `stack:1` (`STACK_CAPABILITY`, runner.ts ~3701).
- `e2e/tests/dependency-decision.spec.ts` shows the decision side: `POST /api/cards/:ref/cancel`, the decision row in
  `dependency_decisions`, the desk item id from `GET /api/cards/:ref` → `workability.dependencyWait.on[].deskItemId`, and
  `POST /api/desk/:id/answer {optionId, answer, ledger:{scope:'feature'}}`. With no CEO hired, the owner answers
  directly. The option id is `rebuild` (`DEPENDENCY_DECISION_OPTIONS`). Its header says stacked rebuilds are covered only
  by the unit suites: that is the gap this card closes.
- The mock builder (`apps/runner/src/adapters/mock-agent.ts` `buildWork`) commits
  `.guildwise-mock/<REF>.txt` and `<REF>.test.txt` with the subject `mock build round <n>: <REF>`. A and B touch
  different files, so a rebuild of B replays cleanly: outcome `rebased`, never `reset`.
- Mock attempts are counted per card and stage across shifts (`AOM_MOCK_STATE_DIR`), so `['hang','ok']` hangs once and
  then passes, including after a release, cancel or reopen.
- Finalize `merge` creates a merge commit (`git/completion.ts`, parents `[origin main, card sha]`). The card's own
  commits reach origin `main` with their SHAs and subjects. All specs share `paths.origin` (`toy.git`, branch `main`).
- The server test clock: `POST /api/test/clock {advanceMs}` (journey-waits, core-loop, test-loop). Specs already move it
  by hours or days. Events take `created_at` from this clock (`e.createdAt`), so `rebuild_requested_at` is server-clock
  time too.
- The default test timeout is 120 s (`playwright.config.ts`). Long flows use `test.setTimeout(...)`
  (consultation-chain: 420 s). Every spec file is its own Playwright project (`dependencies: ['auth']`) and has its own user
  in `e2e/support/env.ts` and its own runner home `paths.runnerHome('<name>')`.

### 2.2 Product behaviour the tests pin down

- **Rebuild request** (`requestBranchRebuild`): it appends `CardBranchRebuildRequested`, which sets
  `rebuild_state='pending'` and `rebuild_requested_at = event time`, and enqueues `card.rebuild` in `runner_commands`
  (`type='card.rebuild'`, `payload->>'cardId'`). The edge B→A is removed by the `rebuild` answer.
- **Runner** (`Runner.rebuild`, runner.ts ~2275): it answers `{ok:false, busy:true}` when the card's worktree is in
  `busyWorktreePaths()`. Any running shift with a worktree spec adds `paths.worktreePath(project, ref)`
  (`supervisor.ts` `worktreePaths`, ~1530), so a hanging **review** shift of B makes it busy. Otherwise it runs
  `rebuildWithout` (git/rebuild.ts). That function replays B's own commits after `withoutSha` onto origin's working tip
  and checks `merge-base --is-ancestor withoutSha HEAD` is false.
- **Result** (`RunnerHandlers.applyCommandResult` → `applyRebuildResult`). On busy, the function returns early: the
  request stays `pending` and nothing is re-sent. `runner_commands.status` becomes `done` (`completeCommand`), and the busy
  answer itself is not stored. On `rebased`/`reset`, it appends `CardBranchRebuilt` (sets `rebuild_state='done'` and
  `rebuild_result={outcome, head, kept}`), then `CardRestacked{onto:{working}, recheck:true}`, which unstacks B and sets
  `stage='build', status='queued', head_sha=headTo`. A system note on the thread follows.
- **Retry** (`rebuildRetryPass`, run by every dispatcher pass, every 10 s and on triggers). It asks again only when
  `rebuild_state='pending' AND rebuild_requested_at < clock − REBUILD_TIMEOUT_MS (30 min) AND b.claim_id IS NULL`.
  So after a busy answer the rebuild is asked again **30 minutes after the request**, once B is not claimed. It is not
  asked when the shift ends. The unit test `dependency-decisions.test.ts` "a rebuild the runner answers as busy stays
  pending and is not sent again at once" already covers the busy path in the server alone.
- **Visible reason**: `dependencyWaits` (`queries/dependency-wait.ts`) gives a pending rebuild the line
  `{awaited:'update', ref: A.ref}`, but only while B is **not claimed** (`waitLines` returns `[]` for a claimed card).
- **Reopen** (`reopenCard`, `POST /api/cards/:id/reopen {toStage, reason}`). For a cancelled card it emits
  `supersedeDecisionEvents(..., 'reopened')`: the open decision becomes `superseded` and its desk item is resolved.
  `excludedCommits()` only counts cancelled cards, so A's commit may land again through B.

### 2.3 The comments to fix (requirement 4)

| Where | Now | Wrong because |
|---|---|---|
| `apps/server/src/runner-gateway/handlers.ts:750` | "Terminal: a busy rebuild is asked again by its result handler" | The handler returns on busy. Only `rebuildRetryPass` asks again. |
| `apps/server/src/commands/dependency-decisions.ts:710` (docstring of `applyRebuildResult`) | "Busy: asked again." | Same. |
| same file :734-735 (inline, busy branch) | "rebuildRetryPass asks again once the card's shift has ended" | Too loose: it asks once 30 min have passed since the request **and** the card is not claimed. |
| same file :671 / :675 (`REBUILD_TIMEOUT_MS`, `rebuildRetryPass` docs) | "not answered … (an offline runner, a lost answer)" / "still unanswered" | Also covers a busy answer: the request stays pending. |

### 2.4 Migration 3074

- The phrase is there: `3074_dependency_decisions.sql` lines 3–4, "…it never lands through that card, whatever the
  state." It wraps across the line break, so a one-line grep for "whatever the state" misses it (the planning note said
  it was not found).
- The statement is wrong since `excludedCommits()` only excludes while the cancelled card is still cancelled.
- `apps/server/src/db/migrate.ts` hashes the **whole file body** (sha256, comments included) and compares it with
  `schema_migrations.checksum`. An applied file whose hash changed raises `MigrationChecksumError` and the server does not
  start. `SUPERSEDED_CHECKSUMS` exists only for restoring an edited file. 3074 has been applied on every database since
  GWP-613 landed.
- **Decision: leave 3074 unchanged** and say so on the card: "migration 3074 is unchanged: migrate.ts checks the
  sha256 of the whole file, comments included, against schema_migrations, so editing an applied migration stops every
  database that applied it with MigrationChecksumError. The correct rule is documented at excludedCommits()
  (dependency-decisions.ts): a cancelled card's commit is excluded only while that card is still cancelled."

## 3. Options compared

### 3.1 One spec file or three

| Option | For | Against |
|---|---|---|
| **A. One file `build-ahead-rebuild.spec.ts`, serial, one setup, three tests with their own A/B pairs** | Same shape as dependency-kind and dependency-decision. One runner and one project; about 1.5 min less setup. The three ACs map to three named tests. | The tests share one builder, reviewer and tester, so each test must leave them free (designed below). |
| B. Three files, each with its own runner and project | Fully independent | Three times the setup, three users, three config entries; no gain in determinism |

**Chosen: A.**

### 3.2 How to make "busy" reproducible

| Option | For | Against |
|---|---|---|
| **A. B's review shift hangs (`mock: { review: ['hang', 'ok'] }`); answer "rebuild" while it runs** | Uses the product's own busy check (the running shift's worktree). Deterministic: the shift stays until released. | Needs a release afterwards. |
| B. B's build hangs after a review `changes` | Also deterministic | Longer: three build attempts and a rework round |
| C. Stub the runner's answer | — | Not end-to-end; the harness has no hook for it |

**Chosen: A.** Fallback if a review shift ever ran outside the card worktree: B. (Today every shift with a worktree spec
adds the card's worktree path.)

### 3.3 How to drive the retry pass (no fixed sleeps)

| Option | For | Against |
|---|---|---|
| **A. Advance the server test clock past `REBUILD_TIMEOUT_MS` (`POST /api/test/clock {advanceMs: 31 min}`)** | Exercises the real time comparison in `rebuildRetryPass` with server time; the pattern other specs already use | Moves time for everything. Safe only when no card of this project is claimed at that moment (designed below). |
| B. Backdate `dependency_decisions.rebuild_requested_at` by SQL | Narrow | Edits a projection row; skips the clock path |
| C. Wait 30 min | — | Unacceptable |

**Chosen: A.** If the jump disturbs anything else in the run (it should not, see 4.4), fall back to B:
`UPDATE dependency_decisions SET rebuild_requested_at = rebuild_requested_at - interval '31 minutes' WHERE id=$1`.

### 3.4 What shows that "B goes through its checks again" (planning question)

The check must not count builds, reviews or tests done on the old stacked commits. **Chosen signal, all three:**

1. Right after the rebuild, B is back in Build: `stage='build'` (queued or claimed) and `stack_base_card_id IS NULL`.
   This comes from `CardRestacked{recheck:true}`.
2. **New** shift rows for B at `build`, `review` and `test`. Compare `shifts.id` sets before and after the rebuild, not
   timestamps, because they do not depend on the clock.
3. B's final `reviewed_sha` descends from the rebuilt head (`git merge-base --is-ancestor <rebuild head> <reviewed_sha>`
   true). It is not the old stacked head, and none of A's commits is its ancestor. So the review that let B go on was
   done on the new commits.

## 4. Design

### 4.1 Who does what

- **Builder**: the comment fixes (4.5) only. If a test later finds a product fault, the builder also writes the fix and
  its unit test. No migration edit. No e2e files: builders may not edit e2e.
- **Tester** (Test stage): the new spec, its `env.ts` user and its `playwright.config.ts` project. The header line of
  `dependency-decision.spec.ts` is recorded as an e2e change (`aom e2e-change`). The tester also runs the three tests
  three times in a row.
- Not `--tests-only`: product files change (comments).

### 4.2 Files

| File | Change | By |
|---|---|---|
| `apps/server/src/runner-gateway/handlers.ts` | comment at the `card.rebuild` branch | builder |
| `apps/server/src/commands/dependency-decisions.ts` | docstrings of `REBUILD_TIMEOUT_MS`, `rebuildRetryPass`, `applyRebuildResult`; inline busy comment | builder |
| `apps/server/migrations/3074_dependency_decisions.sql` | **unchanged** (2.4) | — |
| `e2e/tests/build-ahead-rebuild.spec.ts` | new | tester |
| `e2e/support/env.ts` | a `REBUILDER` user constant (email `rebuilder@e2e.test`, name `E2E Rebuilder`), built the same way as `DEPENDER`/`DECIDER`, with the one-line doc comment the others have | tester |
| `e2e/playwright.config.ts` | `{ name: 'build-ahead-rebuild', testMatch: 'build-ahead-rebuild.spec.ts', dependencies: ['auth'] }` next to `dependency-decision` | tester |
| `e2e/tests/dependency-decision.spec.ts` | header comment: stacked rebuilds are now covered end to end by `build-ahead-rebuild.spec.ts` | tester (e2e-change) |

### 4.3 Spec skeleton (`e2e/tests/build-ahead-rebuild.spec.ts`)

Header comment (plain): a card built ahead on another card's branch, when that card is cancelled and the branch is
rebuilt, reopened and lands, or the runner is busy when the rebuild is asked; the classic code workflow with a mock
runner and the toy repo.

```ts
test.describe.configure({ mode: 'serial' });
const HOME = paths.runnerHome('build-ahead-rebuild');
// setup: copy dependency-kind's setup verbatim (pairRunner 'Rebuild Box', addRepoRoot, startRunner({AOM_MOCK_STEP_MS:'300'}),
// project key 'BAR', integration-tests local, manual-qa off, toy repo on paths.origin/main, devops on mock,
// hire Bo (builder junior), Rae (reviewer senior), Tess (tester junior), all runtime 'mock').

// helpers (local to the spec, like the sibling specs)
const card = (ref) => q('SELECT id, ref, stage, status, claim_id, head_sha, reviewed_sha, branch_name, worktree_path,
                              stack_base_card_id, stack_base_sha, stack_conflict_onto, landed_at FROM cards WHERE ref=$1', [ref]);
const waitCard = (ref, what, pred, ms = 240_000) => waitFor(`${ref} ${what}`, () => card(ref), pred, ms);
const shiftIds = (cardId, stage) => q('SELECT id FROM shifts WHERE card_id=$1 AND stage=$2', [cardId, stage]);
const rebuildCommands = (cardId) => q(`SELECT id, status FROM runner_commands
                                        WHERE type='card.rebuild' AND payload->>'cardId'=$1 ORDER BY created_at`, [cardId]);
const decisionsOf = (cardId) => q('SELECT * FROM dependency_decisions WHERE card_id=$1', [cardId]);
const events = (cardId, type) => q(`SELECT payload, created_at FROM events WHERE stream_id=$1 AND type=$2 ORDER BY seq`,
                                    [`card-${cardId}`, type]);  // streamId.card(id) = `card-${id}`
const waitOf = (ref) => api.get(`/api/cards/${ref}`) → .workability?.dependencyWait;   // as dependency-decision.spec
const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();
const isAncestor = (dir, a, b) => spawnSync('git', ['-C', dir, 'merge-base', '--is-ancestor', a, b]).status === 0;
const originSubjects = () => execFileSync('git', ['--git-dir', paths.origin, 'log', 'main', '--format=%s'], ...)
                               .split('\n');
/** A's own commits, read in B's worktree before A is cancelled: every commit up to B's base whose subject names A. */
const commitsOf = (wtB, baseSha, aRef) => git(wtB, 'log', '--format=%H %s', baseSha).split('\n')
      .filter(l => l.endsWith(`: ${aRef}`)).map(l => l.split(' ')[0]);  // must include baseSha's own commit; expect non-empty

/** Brings up A (passed review, hanging in test) and B built ahead on it; returns both and A's commits. */
async function stackedPair(title: string, bMock?: Record<string, string[]>) {
  const A = await createCard(`${title}: base`, { mock: { test: ['hang', 'ok'] } });
  await waitCard(A.ref, 'claimed in test', c => c?.stage === 'test' && c.status === 'claimed');
  const B = await createCard(`${title}: built ahead`, { dependencies: [A.id], dependencyKinds: { [A.id]: 'code' }, mock: bMock });
  const b = await waitCard(B.ref, `stacked on ${A.ref}`, c => c?.stack_base_card_id === A.id && !!c.worktree_path);
  ...
}
```

Checked during design: `runner_commands` has `created_at`, `status` (`pending|sent|done|failed`) and `done_at`
(migration 0009). The card stream id is `card-<id>` (`packages/shared/src/ids.ts`). `cards.claim_id` exists (the
candidate and retry queries use it).

### 4.4 The three tests

All three use `test.setTimeout(600_000)` and `waitFor` on state. None has a fixed sleep.

**Test 1: "A is cancelled and rebuild is chosen: B's branch is rebuilt without A's commits and B is checked again"**

1. `stackedPair('Rebuild')`. Wait until B is `stage='test' && status='queued'` (built, reviewed, waiting because Tess
   is held by A's hanging test). B is quiet now, so the rebuild cannot be busy.
2. Read `aCommits = commitsOf(B.worktree_path, B.stack_base_sha, A.ref)`. Expect it non-empty and to contain
   `B.stack_base_sha`. Record `oldHead = B.head_sha` and the B shift id sets for build, review and test.
3. `POST /api/cards/${A.ref}/cancel`. Wait for one `dependency_decisions` row for B: `state='open'`,
   `built_on_sha = B.stack_base_sha`. `waitOf(B)` shows `{ref:A.ref, awaited:'decision', deskItemId}`.
4. Answer `rebuild` on that desk item.
5. Wait for `rebuild_state='done'`. Expect `rebuild_result.outcome === 'rebased'` and exactly **one** `card.rebuild`
   command for B. Take `newHead = rebuild_result.head`.
6. Git checks in `B.worktree_path`: `rev-parse HEAD === newHead`. For **each** sha in `aCommits`,
   `isAncestor(wt, sha, newHead) === false`. B's own subject (`mock build round 1: ${B.ref}`) is in
   `git log --format=%s origin/main..newHead`. `newHead !== oldHead`.
7. B is back for its checks: wait for `stack_base_card_id === null` and `stage === 'build'`. There is no edge to A
   (`card_dependencies` empty for B). The thread has the system note ("rebuilt on the working branch without the
   cancelled card's commit"; match a fragment).
8. Wait for B at `finalize` and `queued`. Expect a **new** shift id for each of build, review and test (3.4).
   `isAncestor(wt, newHead, B.reviewed_sha)`. No sha of `aCommits` is an ancestor of `B.reviewed_sha`.
9. `POST /api/cards/${B.id}/finalize {action:'merge'}`. Wait for `status='done'` and `landed_at` set. In origin:
   `originSubjects()` contains no line ending in `: ${A.ref}`. For each sha of `aCommits`, either the object is missing
   from origin (`git --git-dir origin cat-file -e`) or it is not an ancestor of `main`.

**Test 2: "A is reopened and lands, then B lands normally: no rebuild, no loop, no silent wait"**

1. `stackedPair('Reopen')`. Wait for B at `test` and `queued`. Read `aCommits` as in test 1.
2. Cancel A. Wait for the open decision for B, `awaited:'decision'`.
3. `POST /api/cards/${A.id}/reopen {toStage:'test', reason:'e2e: needed after all'}`. Expect B's decision
   `state='superseded'`, no open row, and its desk item no longer `open`. `waitOf(B)` has no `decision` line.
4. A is tested again (mock attempt 2: `ok`); B is tested while stacked (Tess takes them in any order). Wait for both:
   A at `finalize`/`queued`; B at `finalize`/`queued` and **still stacked** on A. **No silent wait:** `waitOf(B).on`
   contains `{ref:A.ref, awaited:'landed'}`. B is not landed.
5. `POST /api/cards/${A.id}/finalize {action:'merge'}`. Wait for A `done` with `landed_at`.
6. Wait for B to be unstacked (`stack_base_card_id === null`), then to reach `finalize`/`queued` again. It may go
   through a recheck build if the tree changed. Finalize B with `merge` and wait for `done` with `landed_at` ≥ A's.
7. Assertions:
   - **No rebuild:** zero `card.rebuild` commands and zero `CardBranchRebuildRequested` events for B.
   - **No loop:** `stack_conflict_onto` was never set, so there is no conflict build. At most 2 build shifts for B (the
     build ahead plus at most one recheck). Exactly one `CardRestacked` event onto `working` for B.
   - **A's commits once:** for every distinct subject `s` of A's commits, `originSubjects().filter(x => x === s).length`
     is 1. Each sha of `aCommits` is an ancestor of origin `main`, so A landed with its own commits. B's own subject is in
     `main` exactly once.

**Test 3: "The runner answers busy: not asked again at once; the next retry pass asks again and the rebuild completes"**

1. `stackedPair('Busy', { review: ['hang', 'ok'] })`. Wait for B claimed at `review`; its worktree is busy. Read
   `aCommits`.
2. Cancel A. Wait for B's open decision. B stays claimed; the hanging review shift is not stopped.
3. Answer `rebuild`. Wait until B has one `card.rebuild` command with `status='done'`: the runner answered.
   Expect `rebuild_state='pending'`, `rebuild_result` null, and no `CardBranchRebuilt` event. The answer was busy:
   any other answer sets `done` or `failed`.
4. **Not asked again at once.** Get proof that later dispatcher passes ran. Create an unrelated card `U` (no
   dependency) and wait for a `build` shift of `U`: the claim happens in a pass that runs `rebuildRetryPass` first. Then
   `POST /api/cards/${B.id}/release`, wait for B's review shift `status='ended'` and B `claim_id` null, and get the
   same proof again (U's next stage claim, or a second unrelated card). Now expect **still one** `card.rebuild` command,
   `rebuild_state='pending'`, and the **visible reason**: `waitOf(B).on` contains `{ref:A.ref, awaited:'update'}`.
   (Claimed cards show no wait line, so check it only after the release.)
5. Make the clock jump safe: cancel `U` and wait until no card of project BAR is claimed (`claim_id IS NULL` for all).
6. **Drive the retry pass:** `POST /api/test/clock {advanceMs: 31 * 60_000}`. Wait for a **second** `card.rebuild`
   command for B, then for `rebuild_state='done'` with `outcome==='rebased'`.
   - Should the runner still report the released shift as busy for a moment (it holds a slot until its end-of-shift
     cleanup is done), the second answer is busy again and the state stays `pending`. Do not add a sleep. Repeat
     step 6 (another clock jump, which is another retry pass) **at most twice**. Assert that every new `card.rebuild`
     command followed a clock jump: the number of commands equals the number of jumps plus one. Report each extra
     round in the run results. If it never completes, that is a product finding (a released shift keeps the worktree
     busy).
7. Git checks as in test 1, step 6. B is unstacked and back at `build`, and a new build shift for B starts after the
   rebuild. Landing B is not needed here; test 1 covers it.

### 4.5 Comment wording (builder)

```ts
// handlers.ts, card.rebuild branch
// Terminal: a busy answer leaves the rebuild pending and is not sent again here; rebuildRetryPass asks again once
// REBUILD_TIMEOUT_MS has passed since the request and the card is no longer claimed (a cancelled dependency).

// dependency-decisions.ts
/** A rebuild still pending this long after it was asked is asked again: an offline runner, a lost answer, or a busy
 *  answer while a shift worked in the card's worktree. */
export const REBUILD_TIMEOUT_MS = 30 * 60_000;

/**
 * Rebuilds asked more than REBUILD_TIMEOUT_MS ago and still pending (unanswered, or answered busy) are asked again once
 * the card is not claimed (the card stays held meanwhile). Run by the dispatcher next to the build-ahead stack pass.
 * Returns how many were asked again.
 */

/** applyRebuildResult: ... to redo. Busy (a shift works in the card's worktree): the request stays pending and is not
 *  sent again here; rebuildRetryPass asks again once REBUILD_TIMEOUT_MS has passed since the request and the card is
 *  not claimed. An error: `failed`; ... */

// inline, busy branch
// the runner works in the worktree now: the request stays pending; rebuildRetryPass asks again once REBUILD_TIMEOUT_MS
// has passed since the request and the card's shift has ended (not claimed), rather than on every delivery while it runs
```

Keep the existing wording style. Comments only, no code change. The existing unit tests stay green.

### 4.6 If a test finds a product fault

Fix it minimally in the server, runner or shared code. Add a unit test next to the existing ones:
`apps/server/test/dependency-decisions.test.ts`, `build-ahead-restack.test.ts`, `build-ahead-stack.test.ts`, or the
runner's rebuild/restack tests. Describe the fault and the fix on the card. If none is found, the card says so.
Candidates to watch:

- Test 2: a cancelled card's worktree swept before the reopen (the runner's sweep removes cancelled cards' worktrees).
  The reopened A must still finalize from its kept branch.
- Test 3: a released shift that keeps the worktree in `busyWorktreePaths()` after the server has ended it.
- Test 1: `restackPayload(tx, b, base='cancelled A', 'working')` refusing a cancelled base. The unit tests stub around
  this.

### 4.7 Not a fault, but a follow-up

After a busy answer, the rebuild waits until 30 min after the **request**, even if B's shift ends a minute later. The
busy answer is not recorded, so the retry pass cannot tell "busy" from "no answer". That is the designed behaviour, and
this card only documents it. A suggested backlog item: record the busy answer (for example
`rebuild_busy_at`) and let `rebuildRetryPass` ask again as soon as the card is unclaimed after a busy answer.

## 5. Acceptance criteria → design

| AC | Covered by |
|---|---|
| E2E test 1: none of A's commits on B's new branch (git ancestry); B runs its checks again on the new commits | 4.4 test 1, steps 5–9: per-sha `merge-base --is-ancestor` on the rebuilt head and on origin after landing; new build, review and test shifts; `reviewed_sha` descends from the rebuilt head (3.4) |
| E2E test 2: A reopened and lands; B lands with no rebuild, loop or silent wait | 4.4 test 2: decision superseded; zero rebuild commands and events; no conflict build, at most 2 builds, one restack; `awaited:'landed'` while B waits; A's subjects once on main |
| E2E test 3: busy not re-asked at once; the next retry pass asks again; the rebuild completes | 4.4 test 3: one command after the busy answer across proven dispatcher passes (before and after the release); `awaited:'update'`; clock jump past `REBUILD_TIMEOUT_MS`; second command; `rebased` |
| Three green runs in a row, results on the card | Tester: `pnpm -C e2e exec playwright test --project=build-ahead-rebuild` three times on the same commit (fresh global setup each time); post the three summaries (`aom comment`) |
| Comments in handlers.ts and at applyRebuildResult describe the retry pass | 4.5 |
| Migration 3074 corrected or left with the reason | Left unchanged; reason in 2.4, to be posted on the card |
| Product faults fixed with a unit test, or "none found" stated | 4.6 |
| Existing unit tests and typecheck pass | Builder: `pnpm --filter ./apps/server exec vitest run test/dependency-decisions.test.ts test/build-ahead-restack.test.ts test/build-ahead-stack.test.ts` and the server/runner typecheck. These are comment-only changes, so the suites must stay green as they are. |

## 6. Assumptions about unlanded dependencies (GWP-666)

1. GWP-666 does not change the `card.rebuild` protocol, the busy branch of `applyRebuildResult`, or `rebuildRetryPass`
   (`REBUILD_TIMEOUT_MS`, the `claim_id IS NULL` filter). *If wrong:* test 3's drive changes (another clock jump size or
   condition) and the comment wording in 4.5 follows the new rule.
2. For B stacked directly on A with a `code` edge, cancelling A still opens exactly one `dependency_decisions` row
   (`state='open'`, `built_on_sha = B.stack_base_sha`) and one desk item. GWP-666's `stackCancelledPass` and the
   Ada wake add nothing for that card, and B is not unstacked or moved. *If wrong:* the decision lookup filters by
   `cancelled_card_id` and `state`, and the tests assert the extra wake at most once.
3. GWP-666 case 3 (`restack.noMerge` in `rebuildWithout`; merge instead of rebase for a branch with merges) leaves a
   merge-free branch on the rebase path. The mock commits have no merges, so the rebuild answers `rebased` and the
   restack onto working after A lands replays only B's commits. *If wrong:* test 1 accepts `reset` only if the product
   now resets merge-free branches, which would be a regression to report, and test 2's "subjects once" still holds.
4. GWP-666's wait-line text for a cancelled base changes only the `reason` text. The tests assert the structured
   `on[]` fields (`ref`, `awaited`, `deskItemId`), not the text. *If wrong:* nothing changes in the tests.
5. GWP-666 case 1 (trusted e2e base) does not affect mock builders: they never touch e2e paths. *If wrong:* a mock
   build is stopped by the guard, which is a GWP-666 fault to report.

## 7. Risks

- **Run time:** three flows of about 2–4 min each with `AOM_MOCK_STEP_MS=300`. Set `test.setTimeout(600_000)` per
  test.
- **Shared origin `main`:** other specs land on the same toy repo. The checks use subjects that name this spec's refs
  and per-sha ancestry, never counts of all commits.
- **Clock jump (test 3):** done only when no card of the project is claimed. Other specs already jump hours or days.
- **Tester order (test 2):** Tess takes A or B first. The test waits on both end states and does not assume an order.

## 8. Recommendation

Build as designed. The builder fixes the comments (4.5) and leaves migration 3074 unchanged with the reason on the card.
The tester adds `e2e/tests/build-ahead-rebuild.spec.ts` (4.3, 4.4) with its `env.ts` user and config project, records
the header change of `dependency-decision.spec.ts`, and posts three green runs. Any product fault found is fixed in this
card with a unit test (4.6).
