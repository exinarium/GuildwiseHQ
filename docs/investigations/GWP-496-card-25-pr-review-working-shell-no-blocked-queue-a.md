# GWP-496: PR review: working shell, no blocked queue, a visible failure reason

Design for three independent fixes. They ship together on one card, as three separate commits (one per part).

- Part 1 (apps/runner): the reviewer's shell fails in the read-only PR review checkout.
- Part 2 (apps/server): PR review stages can starve test deploys; a PR review stage can wait for ever.
- Part 3 (apps/server, apps/web, packages/shared): a failed 'Review on GitHub' journey step shows no reason.

Base: `development` at `fbadafd62`.

---

## Part 1: reviewer shell in the read-only PR review checkout

### Question

In the 2026-12-20 benchmark, every Bash call of the reviewer failed with
`bwrap: Can't mkdir …/reviews/<id>/checkout/node_modules: Read-only file system` (GWP-451 report, section 3). Does this
still happen on `development`, and if so, where is the fix?

### Findings

1. **The card names the wrong code path.** `ensureReadOnlyCheckout` / `readOnlyCheckoutHeld`
   (`apps/runner/src/git/worktrees.ts:476`) build the *architect's* detached design checkout (backlog #80), under
   `worktrees/…-design`. They are not used for PR reviews. The PR review checkout is built by
   `createReviewCheckout` (`apps/runner/src/review/review-checkout.ts:79`), called from `prepareReviewerRun`
   (`apps/runner/src/review/reviewer-sandbox.ts:74`). Its path is `<runner root>/reviews/<runId>/checkout`, which is
   exactly the path in the benchmark error. `sandboxReadEntries` (`apps/runner/src/adapters/read-only-dirs.ts:60`)
   only lists read entries for reference folders. The reviewer policy sets `readDirs: []`, so it is not involved.
2. **The checkout already gets placeholders, but not the scrub folders.** `createReviewCheckout` calls
   `createSandboxPlaceholders(checkout)` and then `setTreeWritable(checkout, false)` (review-checkout.ts:147-148), so
   the mount points are made before the tree loses its write bit. `createSandboxPlaceholders`
   (`apps/runner/src/adapters/sandbox-placeholders.ts`, near line 300) creates `SANDBOX_PROTECTED_FILES`,
   `SANDBOX_PROTECTED_DIRS` (`.vscode`, `.idea`) and the `.git` lock files. It does **not** create `SCRUB_STUB_DIRS`
   (`node_modules`, `node_modules/.bin`, `.claude`, `.claude/commands`, `.claude/agents`, line 66). Those are the
   folders that Claude Code's subprocess-env scrub (on by default since 1.10.0) mounts over or makes at start-up. Today
   that list is only used to *remove* stubs (`removeSandboxStubs`).
3. **No change since the benchmark.** `git log` shows no commit to `sandbox-placeholders.ts` or the scrub list since
   2026-11-21 (8f882a445). The two later commits to `review-checkout.ts` (980665d15, 1ef6debcd) add commit-range
   reviews and do not touch the placeholders. Reading the code, the failure is therefore **expected to still
   happen** on `development`.
4. **Why the existing real-sandbox test did not catch it.** `apps/runner/test/claude-sandbox-real.test.ts`
   ('reviewer with the scrub on', line 305) runs the reviewer in a cwd that the sandbox denies writes to, but that
   is still **writable on disk**. The production review checkout is also `chmod a-w` (`setTreeWritable(false)`).
   The test also only checks for `Can't create file`, not `Can't mkdir`.
5. **I could not reproduce it in the design shell.** The design sandbox refuses to run `bwrap` outside the
   working directories (`permissions.blockReadsOutsideWorkingDirectories`). This workstation has Claude Code 2.1.332
   at `~/.local/bin/claude` and `/usr/bin/bwrap`, so the builder (or DevOps, if the builder's sandbox refuses as well)
   must run the repro in requirement 1.1. See "Step 0" below.

### Options

| | Fix | For | Against |
|---|---|---|---|
| a | Create `SCRUB_STUB_DIRS` (shallowest first) in `createSandboxPlaceholders`, and remove the ones it made in its cleanup (deepest first) | One place. It covers the review checkout, which calls it before the chmod, **and** every other read-only cwd (the architect's design checkout, a reviewer-role card shift without `node_modules`). Cleanup and `removeSandboxStubs` already know the names. Empty folders never show in `git status`. | Touches the shared placeholder helper, so card worktrees of read-only roles get empty `node_modules`/`.claude` folders for the length of a shift (removed at the end, `rmdir` only when empty) |
| b | Create them only in `createReviewCheckout` | Smallest blast radius | The design checkout (`ensureReadOnlyCheckout`) and other read-only cwds keep the same latent defect, and the list of mount points is kept in two places |
| c | Turn the scrub off for reviewer runs, or make the checkout writable | — | Loosens the sandbox. The constraints (GWP-196, GWP-222) forbid this. |
| d | Change `ensureReadOnlyCheckout` / `sandboxReadEntries` as the card says | — | Wrong path: they do not build or open the PR review checkout |

### Recommendation: option a

**Step 0 (requirement 1.1, before any code).** Reproduce on `development` and post the exact output on the card
thread with `aom comment`. Two ways:

- Real sandbox, the way production runs: prepare a checkout with `createReviewCheckout` (or `git init` + commit +
  `createSandboxPlaceholders` + `setTreeWritable(cwd, false)`, the same order), then run the reviewer with the scrub
  on, using the `runBashAs` helper of `claude-sandbox-real.test.ts` with command `git log -1`. Write the new test case
  first (below) and run it **before** the fix:
  `pnpm --filter @aom/runner exec vitest run test/claude-sandbox-real.test.ts -t "read-only on disk"`.
  Expect red with `Can't mkdir …/node_modules`.
- If the builder's sandbox refuses `bwrap` (it did for the architect), ask DevOps:
  `aom devops "run pnpm --filter @aom/runner exec vitest run test/claude-sandbox-real.test.ts -t 'read-only on disk' in the GWP-496 worktree, before and after the fix commit, and post both outputs"`.

If it does **not** reproduce: do not change product code (requirement 1.3). Keep only the new regression test, and
say on the thread which change fixed it. Finding 3 suggests it will reproduce.

**The change** (`apps/runner/src/adapters/sandbox-placeholders.ts`, `createSandboxPlaceholders`):

```ts
// after the SANDBOX_PROTECTED_DIRS loop; create shallowest first
for (const rel of [...SCRUB_STUB_DIRS].reverse()) {     // node_modules, node_modules/.bin, .claude, .claude/commands, .claude/agents
  const p = join(cwd, rel);
  if (throughLink(cwd, rel)) continue;                   // never create through a symlink (GWP-222)
  if (existsSync(p)) continue;
  mkdirSync(p);                                          // no recursive: the parent was checked or made just before
  dirs.push(p);
}
...
// cleanup: remove deepest first
for (const p of [...dirs].reverse()) { try { rmdirSync(p); } catch {} }
```

- `throughLink(cwd, rel)`: `lstatSync` every existing component of `rel` (for example `node_modules` for
  `node_modules/.bin`). If any component is a symbolic link, skip the name. A PR can ship `node_modules` as a link to
  a folder inside the checkout. Outside links are already replaced by `neutraliseOutsideSymlinks`, but no write may
  go through any link.
- The cleanup must remove in reverse order. Today it removes `dirs` in creation order, which is fine only while
  nothing is nested.
- Wrap each name in its own `try` (today one `try` covers the whole function). Then a name that fails, for example
  on a read-only card worktree, does not stop the rest.
- Update the doc comment on `SCRUB_STUB_DIRS`. It is now also the list of mount points the runner creates.
- No change to `review-checkout.ts`: it already calls `createSandboxPlaceholders` before `setTreeWritable(false)`.
  Add a one-line comment there that the scrub folders are made by that call.
- No change to `claude-policy.ts`, `read-only-dirs.ts`, `worktrees.ts` or the supervisor, and no sandbox policy
  change. This keeps it out of the areas GWP-511, GWP-487 and GWP-480 touch.

**Why requirement 1.4 holds.** Git does not list empty folders, so `git status` stays clean. The folders are empty
and made by the runner inside the checkout, so they hold no outside content. With `setTreeWritable(false)` they are
`0555` like the rest of the tree. `removeRunDir` already makes the tree writable before it deletes it.

### Tests (Part 1)

- `apps/runner/test/sandbox-placeholders.test.ts`, new cases:
  - In an empty dir, `createSandboxPlaceholders` makes `node_modules/.bin`, `.claude/commands` and `.claude/agents`.
    The cleanup removes all of them. An existing `node_modules` with content is kept, and only `.bin` is made and
    removed.
  - `node_modules` is a symlink to a folder inside the dir: nothing is created through it, and the target folder gets
    no `.bin`.
  - A folder the shift filled (a file inside `.claude`) is not removed.
- `apps/runner/test/reviewer-sandbox.test.ts` (or a new `review-checkout-scrub-dirs.test.ts`): `prepareReviewerRun`
  / `createReviewCheckout` on a local repository with no `node_modules`. Assert that `checkout/node_modules/.bin`
  and `.claude/agents` exist, that `git -C checkout status --porcelain --untracked-files=all` is empty, and that
  `writeFileSync(join(checkout, 'x'))` throws `EACCES`. Run as a non-root user; skip with a reason when
  `process.getuid?.() === 0`.
- `apps/runner/test/claude-sandbox-real.test.ts`, new case
  `reviewer with the scrub on in a checkout that is read-only on disk (PR review): git log -1 works`. Use a `before`
  hook or a new `readOnlyOnDisk` option that runs `setTreeWritable(cwd, false)` after `createSandboxPlaceholders`.
  Command: `git log -1 --format=%H; touch NEWFILE 2>&1 | head -1`. Expect no `Can't mkdir`, the commit sha, and a
  read-only or permission-denied error for `NEWFILE`. Make the tree writable again in the cleanup. It is skipped
  automatically without claude + bwrap (`describe.skipIf(!enabled)`), so it is never deleted.

---

## Part 2: review stages must not starve test deploys

### Findings

- `prReviewStagePass` (`apps/server/src/review/workflow-stage.ts:22-28`, `DUE_SQL`) and `testDeployPass`
  (`apps/server/src/commands/test-environments.ts:457-463`, `TEST_DEPLOY_SQL`) both select **every** queued card in
  **any** `server` stage, ordered by `queued_at, created_at`, with `LIMIT 50` and `LIMIT 20`. They filter on the
  action only in application code, after the LIMIT
  (`stage.server?.action !== 'pr_review'` / `!== 'test_deploy'`). Twenty or more older PR review cards fill the
  test deploy pass's whole batch, so the test deploy is never reached. The reverse also happens: fifty test deploy
  cards starve the review pass.
- `workflow_stages` (`migrations/0005_catalogue.sql`) has no action column. The action lives only in
  `workflow_versions.definition` (jsonb), at `stages[i].server.action` (`ServerStageConfigSchema`,
  `packages/shared/src/workflows/schema.ts:130`).
- `Dispatcher.pass` (`apps/server/src/dispatcher/dispatcher.ts:451`) only calls `testEnvironmentPass`, which calls
  both passes. It needs no change.
- Reviewer readiness: a card in the stage links to a `pr_review_requests` row. `state='queued'` means it waits for a
  reviewer run. `markRequestStarted` / `linkQueuedRequestsToRound` set `started` when a round begins. A running round
  has its own timeout (`PR_REVIEW_TIMEOUT_MS`, 10 min, plus `RUN_GRACE_MS`). Nothing bounds the `queued` wait: with
  no reviewer workstation, the card waits for ever (`stageOutcomeOf('queued') === null`).
- The only existing stage wait constant is `PR_REVIEW_STAGE_LIST_WAIT_MS` (30 min, waiting for a pull request to be
  listed). There is no reviewer-wait setting.

### Options for the action filter

| | How | For | Against |
|---|---|---|---|
| a | jsonb containment on the workflow definition in the WHERE clause | No migration and no backfill. Correct for every existing workflow version. Evaluated only on rows already narrowed to queued, unclaimed cards in server stages. | A jsonb test per candidate row. That is cheap at this scale. |
| b | New `workflow_stages.server_action` column, set by the catalogue projector | A plain column filter | Needs a migration with a backfill from `definition` for every existing version (or a projection rebuild), plus a projector change. More moving parts for the same result. |
| c | Raise the LIMIT, or filter after the LIMIT | — | Forbidden by the constraints |

### Recommendation: option a, plus one named reviewer-wait constant

**One shared query.** Add `apps/server/src/commands/server-stage-due.ts`:

```ts
import type { ServerStageConfig } from '@aom/shared';
/** Cards queued in a `server` stage whose action is `action`, oldest first. The action is filtered before the LIMIT,
 *  so the cards of one action never use up another action's batch. */
export async function dueServerStageCards(db: Queryable, action: ServerStageConfig['action'], limit: number) {
  return rows<{ id: string }>(db, `
SELECT c.id FROM cards c
  JOIN projects p ON p.id = c.project_id AND p.status = 'active' AND p.paused_at IS NULL
  JOIN workflow_stages st ON st.workflow_version_id = c.workflow_version_id AND st.stage_id = c.stage
  JOIN workflow_versions wv ON wv.id = c.workflow_version_id
 WHERE st.kind = 'server' AND c.status = 'queued' AND c.claim_id IS NULL
   AND wv.definition @> jsonb_build_object('stages', jsonb_build_array(
         jsonb_build_object('id', c.stage, 'server', jsonb_build_object('action', $1::text))))
 ORDER BY c.queued_at NULLS LAST, c.created_at
 LIMIT $2`, [action, limit]);
}
```

- jsonb array containment: `{"stages":[{"id":S,"server":{"action":A}}]}` is contained in the definition when some
  stage has id `S` and `server.action = A`. This is the same test the passes make in code today.
- `prReviewStagePass`: `dueServerStageCards(ctx.pool, 'pr_review', 50)`. Delete `DUE_SQL`.
- `testDeployPass`: `dueServerStageCards(ctx.pool, 'test_deploy', 20)`. Delete `TEST_DEPLOY_SQL`.
- Keep the in-transaction re-checks (`stage.server?.action !== …`). They guard a race with a workflow change.
- The ordering and batch sizes per action stay as they are (requirement 2.2).

**Reviewer-wait timeout** in `prReviewStagePass` (`workflow-stage.ts`):

```ts
/** A requested review that no reviewer has started is waited for this long; then the stage goes on `not_posted`.
 *  Only the wait for a reviewer: a started (running) review is never timed out here (it has PR_REVIEW_TIMEOUT_MS). */
export const PR_REVIEW_STAGE_REVIEWER_WAIT_MS = 2 * 60 * 60_000; // 2 hours
```

In the `linked` branch, select `requested_at` too, then:

```ts
const outcome = stageOutcomeOf(linked.state);
if (!outcome) {
  if (linked.state !== 'queued') return null;                       // 'started': a review runs, never timed out here
  const since = Math.max(new Date(card.queued_at ?? card.updated_at).getTime(), new Date(linked.requested_at).getTime());
  if (now.getTime() - since < PR_REVIEW_STAGE_REVIEWER_WAIT_MS) return null;
  return complete('not_posted',
    'Review on GitHub: no reviewer was ready within 2 hours, so the review did not run. This never blocks the change.');
}
```

- It uses the existing outcome path (`complete` → `resolveOutcome` → `StageCompleted`) and the existing
  `not_posted` outcome. No new stage state (constraint).
- The wait is measured from the later of "the card entered the stage" and "the request was made". A request made
  earlier by a webhook or a poll does not shorten the card's wait.
- **Leave the request row alone**, still `queued`. It may also serve a pull request trigger or a journey visit. If a
  reviewer starts it later, it posts as usual. Caps (`prReviewQueue`, daily and auto limits) are not read or changed.
- The thread message uses the constant's value (write the text from the constant, for example
  `${PR_REVIEW_STAGE_REVIEWER_WAIT_MS / 3_600_000} hours`).
- Within one action, cards beyond the batch (cards 51 to 60 of 60 PR reviews) are reached once the first ones leave.
  The timeout guarantees they do leave. No change is needed.
- Optional, while there: pass `linked.reason` through the server redaction from Part 3 before it goes into the
  `not_posted` thread message.

**Why 2 hours.** It is long enough for a reviewer workstation to come back from a restart or a sleeping laptop, and
for a short queue behind the reviewer's own caps. It is short enough that a card does not sit in "Review on GitHub"
for a day. The stage is advisory, so moving on is always safe. Record the value in the build handoff (requirement
2.3).

### Tests (Part 2), using `helpers/world.ts` and `helpers/db.ts`

Extend `apps/server/test/pr-review-workflow-stage.test.ts`. It already builds a workflow with a `github_review`
stage (`server: { action: 'pr_review' }`). Do not change the existing cases (test plan). Add the new cases in a
new describe block, or in a new file `apps/server/test/server-stage-starvation.test.ts` that copies the helper:

- **Starvation, review side:** one workflow version with a `pr_review` stage and a `test_deploy` stage. Seed 60 cards
  queued in the review stage with older `queued_at`, and 1 card in the test deploy stage. Run
  `testEnvironmentPass(ctx)` (the dispatcher pass). Assert that the test deploy card was handled: a `run_environments`
  row or a `StageCompleted`, or whatever the lean test deploy tests already assert for a started deploy. Use a
  project whose integration-test settings let the deploy start, or assert the "needs none, moves on" outcome if that
  is simpler. Either proves the card was selected.
- **Mirror:** 60 test deploy cards and 1 review card. One `prReviewStagePass` creates the review card's
  `pr_review_requests` row, or completes it `not_posted` on an unconfigured repository, which also proves it was
  selected.
- **Reviewer-wait timeout:** a configured repository and no reviewer workstation. The first pass creates a `queued`
  request. Set `queued_at` and `requested_at` back by `PR_REVIEW_STAGE_REVIEWER_WAIT_MS + 1 min`, or use the test
  clock if the world exposes one. Run the pass and assert `StageCompleted` with `outcome: 'not_posted'` and a card
  message containing `no reviewer was ready`.
- **Running review not timed out:** the same, but set the request to `state='started'` before moving time back.
  Assert no `StageCompleted`.
- `packages/shared/test/workflow-pr-review-stage.test.ts` runs unchanged.

---

## Part 3: show why a 'Review on GitHub' journey step failed

### Findings

- The reason already exists but is never stored where the API reads. `advanceIn`
  (`apps/server/src/commands/journey-runtime.ts:124`) puts `reason` (cut to 500 characters) and `outcome` on the
  `JourneyStepCompleted` event. The projector (`apps/server/src/projections/journeys.ts:154`) writes only `status`
  and `ended_at` to `journey_step_runs`. `getInstance` (`apps/server/src/commands/journeys.ts:388`) builds `history`
  from `journey_step_runs`, so the reason, and even the fact that the step *failed* rather than being cancelled,
  never reaches the page.
- A failed review step is stored as `status='cancelled'`, and nothing else marks it. For a `pr_review` step,
  `cancelled` happens only through this failure path: instance cancellation does not touch the step run, and a goto
  sets `skipped`.
- Failure reasons come from three places: target errors in `enterPrReviewStep` (already plain sentences),
  `requestReview` results (`no_repo`, `trigger_off`), and the request's `reason` via `failedReason(reason)`. The
  request reason is `<round state>: <end code>`, for example `failed: forbidden` or `timed_out: timeout`
  (`settleEndedRequests`, `apps/server/src/review/requests.ts:205`). The run's error text, which carries the HTTP
  status of a failed post, is in `pr_review_runs.error` (projected from `PrReviewRunFailed`). The round points to it
  through `pr_review_rounds.cause_run_id`.
- `redactSecrets` lives in the runner (`apps/runner/src/secrets/redact.ts:40`). The server cannot import it.
  `packages/shared/src/platform/sanitize.ts` has `maskSecrets`, but its patterns are weaker: no `github_pat_`,
  `glpat-`, `npm_` or private keys.
- `InstanceHistory.tsx` shows only the status badge and the times. No web test covers it yet.

### Design

**packages/shared**
- Move the pattern half of the runner's `redactSecrets` into shared as a pure function, for example
  `redactSecretShapes(text)` in a new `packages/shared/src/security/redact-shapes.ts`, exported from the package
  index. It holds the same `PATTERNS`, `URL_CREDENTIALS` and `KEYED_SECRET`, unchanged. The runner's `redactSecrets`
  becomes `redactSecretShapes(redact(text))`, with no behaviour change, so its existing tests stay green. This is
  "the same redaction the review poster uses", and the server can now use it.
- Add `prReviewFailureText(reason: string | null): string` (pure, next to `PR_REVIEW_FAILURE_CODES` in
  `packages/shared/src/review/pr-review.ts`). It maps known codes in a request reason to plain words and falls back to
  the reason itself:
  `not_found` → "the pull request could not be found on GitHub"; `forbidden` → "GitHub refused the review (no
  access)"; `unreachable` → "GitHub could not be reached"; `timeout` / `timed_out` → "the review took too long and was
  stopped"; `no_token` → "no comment-only GitHub token is set for this repository"; `head_moved` / `stale_head` /
  `heads_differ` → "the pull request changed while it was reviewed"; `runtime_unavailable` / `no_checkout` → "no
  reviewer workstation could run the review"; `post_unfinished` → "posting to GitHub did not finish";
  `model_error` / `bad_output` → "the reviewer model failed"; `cancelled` → "the review was cancelled". It always
  returns a sentence.
- No change to `JourneyPrReviewStep` or `JourneyStep`. Those are definition types; the reason is runtime state.

**apps/server**
- Migration `apps/server/migrations/3067_journey_step_failure_reason.sql`. Check the latest number on the branch at
  build time: four `3066_*` files exist.
  ```sql
  ALTER TABLE journey_step_runs ADD COLUMN IF NOT EXISTS outcome text;
  ALTER TABLE journey_step_runs ADD COLUMN IF NOT EXISTS failure_reason text;
  -- no backfill: old rows keep NULL ("No reason recorded"); a projections:rebuild fills them from the events
  ```
  No CHECK on `outcome`, so it stays lenient for old events.
- Projector `JourneyStepCompleted`: also set `outcome = p.outcome ?? NULL` and `failure_reason = p.reason ?? NULL`.
- `advanceIn`: redact before the event is written, because the event store keeps it for ever:
  `reason: redactSecretShapes(reason).slice(0, 500)`.
- `pr-review-step.ts`:
  - `failedReason(reason, runError?)` returns `prReviewFailureText(reason)`, and adds
    ` (<redacted runError, first 200 chars>)` when there is one. Example result: "posting to GitHub failed (GitHub
    answered 422 …)".
  - `settleJourneyReviewSteps` and the "already ended" branch of `enterPrReviewStep` also read the run error:
    `LEFT JOIN pr_review_rounds x ON x.id = q.round_id LEFT JOIN pr_review_runs r ON r.id = x.cause_run_id`, selecting
    `r.error`.
  - Leave `pr_review_requests.reason` unchanged. The workflow stage's message reads it.
- `getInstance` history: add `outcome: r.outcome ?? null`, `failureReason: r.failure_reason ?? null`, and
  `failed: r.outcome === 'failed' || (kindOf(def, r.step_id) === 'pr_review' && r.status === 'cancelled')`. The
  second half covers rows from before this change.

**apps/web**
- `apps/web/src/api/queries/journeys.ts` `InstanceView.history[]`: add `outcome: string | null`,
  `failed: boolean`, `failureReason: string | null`. Make them optional, so an older server response does not break
  the page.
- `InstanceHistory.tsx`: when `h.failed`, show a `danger` badge "failed" instead of "cancelled", and under the times
  `<p data-testid="journey-step-failure">Why it failed: {h.failureReason ?? 'No reason recorded'}</p>`. Render it as
  plain text, never as HTML. No other page change.

### Tests (Part 3)

- Shared: `redactSecretShapes` masks `ghp_…`, `github_pat_…`, a `https://user:pw@` URL and `token=…`. Give
  `prReviewFailureText` one case per mapped code and one unknown fallback.
- Runner: the existing redact tests run unchanged.
- Server (new `apps/server/test/journey-review-step-reason.test.ts`, or extend the existing GWP-390 journey review
  step test):
  - (1) A journey whose review step has no previous card fails at once. The instance API (`GET` the instance route,
    or `getInstance`) returns `failed: true` and `failureReason` "there is no previous card in this journey".
  - (2) A step waiting on a request. Set the request `failed` with reason `failed: forbidden`, and a run whose
    `error` holds `ghp_<36 chars>` and "HTTP 403". Run `settleJourneyReviewSteps`. The stored `failure_reason` and the
    API reason contain "403" and not the token.
  - (3) A row with `status='cancelled'`, NULL `outcome`, NULL `failure_reason` on a `pr_review` step (an old row)
    returns `failed: true, failureReason: null`.
- Web (new `apps/web/src/test/journey-instance-failure-reason.test.tsx`): render `InstanceHistory`. A failed step
  with a reason shows the reason. A failed step without one shows "No reason recorded". A done step shows neither.

---

## Acceptance criteria → design

| Criterion | Where |
|---|---|
| Reviewer runs `git log -1` in its read-only checkout, no bwrap error; a write fails; `git status` clean | Part 1: scrub folders made by `createSandboxPlaceholders` before `setTreeWritable(false)`; real-sandbox test (read-only on disk) and checkout unit test |
| Thread records whether the bwrap failure still happened before the change, with output | Part 1 Step 0 (builder, or DevOps if `bwrap` is refused), `aom comment` with the red test output |
| 60 waiting reviews, 1 test deploy → the next dispatcher pass starts the test deploy | Part 2: `dueServerStageCards(…, 'test_deploy', 20)`; starvation test |
| 60 test deploys → the review pass still picks up a review | Part 2: `dueServerStageCards(…, 'pr_review', 50)`; mirror test |
| No ready reviewer → leaves after the limit via the timeout/failure outcome, thread says so; a running review is not timed out | Part 2: `PR_REVIEW_STAGE_REVIEWER_WAIT_MS` (2 h), `queued` only, `complete('not_posted', …)`; two timeout tests |
| Failed 'Review on GitHub' step shows its reason, without secrets | Part 3: projector columns, `advanceIn` redaction, `failedReason` with the run error, `InstanceHistory` |
| An old failed step shows 'No reason recorded'; the page renders | Part 3: `failed` derived for old rows, `?? 'No reason recorded'`, optional fields |
| Typecheck, lint, unit tests of runner, server, web, shared | All parts; the existing tests unchanged |

## Risks and traps

- **Do not edit `worktrees.ts` or `read-only-dirs.ts` for Part 1.** The card names them, but the PR review checkout
  is `review-checkout.ts`, and the fix belongs in `sandbox-placeholders.ts`. This is a deliberate deviation from the
  card's file list; say so in the handoff.
- In `createSandboxPlaceholders`, keep each name best effort, never write through a symlink, and remove the folders
  deepest first. Never `rm -r`, only `rmdir`, so a real `node_modules` is never touched.
- The real-sandbox test needs bwrap and claude. In a sandbox that refuses them it is skipped, so say which run (yours
  or DevOps's) produced the before/after evidence.
- jsonb containment needs `$1::text`, or Postgres cannot infer the type inside `jsonb_build_object`.
- Do not skip or cancel the queued request on timeout: other waiters (journey visits, triggers) may share it.
- The redaction moves into shared. Keep the runner's export name and behaviour, because the review poster and the
  deploy log tail use it.
- Commits: one per part (`Part 1` runner, `Part 2` server passes and timeout, `Part 3` shared, server, web), as the
  constraints ask. The shared redaction move goes in the Part 3 commit.
- No E2E spec has to change. The journey and PR review E2E specs are left to the tester.

## Follow-ups (not this card)

- A journey 'Review on GitHub' step that waits on a `queued` request has the same unbounded wait as the stage. Today
  only the journey's own wait or gate timeouts end it. If the owner wants it, a later card can apply
  `PR_REVIEW_STAGE_REVIEWER_WAIT_MS` there and fail the step with "no reviewer was ready".
