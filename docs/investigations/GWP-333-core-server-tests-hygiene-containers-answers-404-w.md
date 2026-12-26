# GWP-333: hygiene containers test, "404 where 403 is expected"

## The question

The core CI job "Server tests (Postgres 18)" on draft PR #36 (development at `26b946bfe`) reported a failure in
`apps/server/test/hygiene-containers.test.ts`. The failure was summarised as "a request the test expects to be refused
with 403 gets 404". The card asks:

1. Why was 404 returned: is the route missing or renamed for that caller, or was the refusal changed to hide existence?
2. Restore the GWP-277 403 rule unless a later recorded decision changed it.

## Findings

### F1. The test file has no 403 expectation

PR #36 is the development branch at `26b946bfe` (origin/development is `26b946bfe`). This worktree is based on that same
commit, so the file read here is the file CI ran. Only two commits ever touched it: `27c43cd1e` (GWP-183) and
`2fa494612` (GWP-277). It contains no `403`, no `404`, and no refusal case. Its only HTTP status checks are:

| Line | Call | Expected |
|---|---|---|
| 26 (`runHygiene`) | `POST /api/workstations/:id/hygiene/run` as the **workstation owner** | `ok(..., 201)` |
| 147, 180 (`w.card()`) | `POST /api/cards` as the owner | `ok(..., 201)` (helper `test/helpers/world.ts:215`) |

On a mismatch, `ok()` throws `expected <status>, got <actual>: <body>` (`test/helpers/world.ts:22`). A non-owner never
calls anything in this file. The GWP-277 case `hygiene.run_envs` calls `runEnvStates()` directly. That is a function
call with no HTTP and no status code, and for another workstation it returns `null`, which the test checks.

The "403 expected" in the card summary therefore cannot be an assertion in this file. Only one 404 can come from this
file: the owner's `POST .../hygiene/run` answering `404 workstation not found` where the test expects **201**. That
reading fits "got 404". The "403" is most likely a summary mix-up with failure (9) of the parent card
(step-up-routes, "passkey_level 403").

### F2. There is no GWP-277 (or GWP-183) rule that says 403 for hygiene

- The GWP-277 design (`docs/investigations/GWP-277-card-test-environments-leave-postgres-and-mailpit.md`) mentions
  404 and 409 only as Docker daemon answers that count as success when a container is removed. It sets no HTTP
  refusal rule for hygiene routes.
- The only 403 in the GWP-183 design is the runner's Docker proxy refusing a container create without owner labels.
  That is a runner rule (`apps/runner`, `docker-proxy-labels.test.ts`), not the server job, and it does not involve
  hygiene containers.
- The ledger has no decision on a hygiene 403 or 404 (searched "hygiene containers 403" and "PR #36 server tests
  Postgres 18").

### F3. 404 for a non-owner is the server's existing rule, and it is asserted by a test

- `apps/server/src/commands/hygiene.ts:215` (`runHygieneNow`) and `:243` (`setHygieneInterval`):
  `if (!ws || ws.user_id !== user.id) throw notFound('workstation not found')`. A missing workstation, an inactive
  one and another user's one all give the same answer, so the endpoint does not reveal that the workstation exists.
- The same pattern is used throughout `apps/server/src/routes/devops.ts`, for example the workstation DTO reads at
  lines 100-101 and 132-133 (`w.user_id = $2` then `notFound`).
- `apps/server/test/hygiene-schedule.test.ts:82-92` ("only the owner of the workstation can change it or run it")
  asserts **404** for a stranger on both `PUT .../hygiene` and `POST .../hygiene/run`.

Both routes are registered (`routes/devops.ts:126` and `:139`), so a 404 is never "route not reached". It is always
the command's `notFound`.

### F4. Why the owner can get 404 here

`runHygieneNow` answers 404 to the **owner** only when its workstation query finds no row:
`SELECT ... FROM workstations w WHERE w.id=$1 AND w.status='active'`. With the owner's cookie and the world's
`workstationId`, that happens only if the workstation row is gone or no longer `active` when the call is made. Each
file starts from an emptied database (`createTestApp` calls `resetDb`, `test/helpers/app.ts:81`), and CI runs the
files one at a time (`fileParallelism: false`), so another file cannot remove the row. The candidates are:

1. Something during this file's own flow moves the workstation out of `active`, or removes it. For example, the
   handling of the hygiene report or of `containers.removed` with a `cardRef`, or a later development change in
   workstation status handling that reacts to the fake runner's report, end or close.
2. The owner's session or the world changed. This is unlikely: it would give 401, not 404.

I could not reproduce the failure in this design shift. The test Postgres (127.0.0.1:5433) refuses connections from
the design sandbox, and `aom devops` is not available to this team. **The exact failing line and body therefore still
need to be confirmed by the builder** (see the build plan). Builders have run DB-backed server suites with
`AOM_TEST_RUN_ID=<id> aom-env -- ...` (ledger 01e25510).

## Options

| Option | What it does | Verdict |
|---|---|---|
| A. Change the non-owner refusal to 403 in `runHygieneNow`/`setHygieneInterval` | "restores" a 403 | **Reject.** No 403 rule ever existed (F2). It would break `hygiene-schedule.test.ts:88,92`, which would then have to change, and the card forbids changing tests to fit. It would also reveal that a workstation exists to any signed-in user. And it would not fix this file, which never makes a non-owner call (F1). |
| B. Change `hygiene-containers.test.ts` to expect 404 | aligns the test with the code | **Reject.** The test expects 201 for the owner, and the owner must get 201 (acceptance criterion "allowed callers still get the containers"). Accepting 404 would loosen the test. |
| C. Reproduce, find why the **owner** gets 404 at that point, and fix that cause in product code | keeps the owner-only rule and the 404 convention, and makes the owner flow work | **Recommended.** |

## Recommendation and design

Keep the existence-hiding 404 for non-owners. It is the established rule, and `hygiene-schedule.test.ts` asserts it.
Do **not** introduce 403. The failing case is the owner's run of hygiene, which must answer 201. Find and fix why it
answers 404 in this file's flow.

### Build plan

1. **Reproduce** on the card branch:
   `AOM_TEST_RUN_ID=gwp333 aom-env -- pnpm -C apps/server exec vitest run test/hygiene-containers.test.ts`
   (from the repository root). Record the exact failing `it(...)`, the line, and the `expected 201, got 404: {...}`
   body.
2. **Locate the state change.** Just before the failing `POST`, read
   `SELECT id, user_id, status FROM workstations WHERE id=$1` (a temporary `console.log` or a debugger, not
   committed). If the status is no longer `active`, find the writer: grep `UPDATE workstations` and the projections
   for `Workstation*` events, and check which event the previous `runHygiene` (report `devops_done` with a
   `hygiene.containers` payload, then `r.ended`) or `w.card()` produced. Compare with `hygiene-schedule.test.ts`,
   which runs the same owner flow several times and passes on CI. The differences in this file are the
   `containers` payload (GWP-183/277 handlers `leftoverContainersDeskEvents` and
   `removedTestEnvContainerEvents` in `commands/hygiene.ts`), the `w.card()` call, and the fact that it does not
   reset `devops_requests` or `workstation_repos` between runs.
3. **Fix the cause in product code**, in the smallest place (expected: `apps/server/src/commands/hygiene.ts` or the
   handler or projection that changed the workstation). Do not widen `runHygieneNow`'s owner check, and do not add a
   role or admin bypass.
4. **If the file passes locally** on `26b946bfe` (CI-only failure): run it 5 times in a row. Then run it after the
   files that come before it alphabetically, as CI does (`pnpm -C apps/server exec vitest run test/h` with the same
   env). If it still passes, report it as not reproducible, with the commands and results. Do not change the test
   to hide it, and ask with `aom question` before going further.
5. **If the cause is in a later development change that deliberately makes the workstation non-active in this
   flow** (a recorded decision), stop and ask with `aom question`. Changing the test fixture to fit that decision
   (for example, re-activating the workstation) is the owner's call, not the builder's.

### Data model, API

No schema, API or shared-type change. `packages/shared/src/hygiene` (`HygieneContainers`) is not involved.

### Risks

- The root cause is not yet confirmed (F4). The plan is reproduce-first, and the fix depends on what step 2 finds.
- It may share a cause with GWP-336 (devops-conflict timed out waiting for `shift.start`), which uses the same
  DevOps dispatch flow. If step 2 shows a dispatch or timing cause rather than a 404, say so in the handoff and on
  GWP-336.

## Acceptance criteria mapping

| Criterion | How it is met |
|---|---|
| The failing case passes with 403 | The case never expects 403 (F1). It expects 201 for the owner and passes once the owner's 404 cause is fixed (build plan 2-3). Non-owners keep 404, asserted in `hygiene-schedule.test.ts`. The card's "with 403" wording rests on a misread of the CI summary. Record this on the card. |
| Allowed callers still get the containers | The owner flow (`runHygiene` → 201 → report → Desk item and card line) is the case being fixed. All 6 cases in the file plus `hygiene-schedule.test.ts` stay green. |
| The card says why 404 was returned | F3/F4: `runHygieneNow` answers `notFound('workstation not found')` when the active-workstation query finds no row. That is the existence-hiding rule for non-owners, and here it fires for the owner because the row is missing or not active at that point. The builder adds the confirmed cause from step 2 to the card. |
| No test removed, skipped or loosened; own commit on PR #36 branch | No test edits are planned. The fix is product code, in one commit. |

## Tests to run

- `apps/server/test/hygiene-containers.test.ts` and `apps/server/test/hygiene-schedule.test.ts` (both DB-backed, with
  `AOM_TEST_RUN_ID`), then `repo-hygiene`, `hygiene-routing` and `devops-card-fence-notice`, which also call
  `hygiene/run`.
- The full "Server tests (Postgres 18)" job on PR #36 is for CI or the tester.
