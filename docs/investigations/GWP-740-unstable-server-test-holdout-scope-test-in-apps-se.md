# Unstable server test: the holdout scope test in shift-context-metrics

Test: `apps/server/test/shift-context-metrics.test.ts`, describe "the holdout (design section 11)", second case
"the scope a shift gets says off for a holdout card, and a project without an index gets no scope at all".
It failed in core CI run 51857229693 (25 December): `graphScopeFor` returned `undefined` at the first assertion
(line 63), where a scope with `arm: 'off'` and `folder: 'projects/toy'` was expected. It passed in the next run, 51861484527.

## Question

Why did `graphScopeFor` sometimes return `undefined`? Was the project's graph, vault or graph setting missing at that
moment, and did another test remove it? Is the cause in the product code or in the test?

## Findings

### What `graphScopeFor` needs

`graphScopeFor` (`apps/server/src/commands/graph.ts:404`) returns `undefined` unless all four hold:

1. `graphsEnabled(ctx)`: `config.projectGraphs.enabled`. The file's own `createWorld({ env: { AOM_PROJECT_GRAPHS: 'true' } })`
   sets it once per app. It cannot change while the file runs.
2. A `project_graphs` row with `status='indexed'` for the project. Test 1 inserts it (`indexNow()`, line 45). The
   projection never moves a row away from `indexed` (`apps/server/src/projections/graph.ts`: `ProjectGraphRequested` and
   `ProjectGraphFailed` keep `indexed`). Only a DELETE or a projection rebuild removes it.
3. `graphVaultFor(projectId)` (`apps/server/src/commands/vaults.ts:947`): the project's own vault, else the
   organization vault. **Nobody in this file creates one.** The world starts with no vault at all, and the project's
   automatic local vault is created asynchronously by the server when the runner connects (see below).
4. The `projects` row: created by `createWorld`, never removed.

### The project vault appears after `welcome`, and the test only waits for `welcome`

- `World.connectRunner()` (`apps/server/test/helpers/world.ts:185-206`) sends `hello`, waits for `welcome`, then
  `notifier.flush()`. Its doc comment (line 81) says it waits for "welcome + reconcile", but it does not.
- The server's hello handler (`apps/server/src/runner-gateway/handlers.ts`) sends `welcome` at line 1586 and only
  **afterwards** runs `sendStorageSync`, `sendAppSync` and `this.reconcile(conn)` (line 1630). `reconcile` runs about a
  dozen steps (lost claims, DevOps, questions, BA tasks, CEO, chat, sessions, restart notice, ...) and only then, at
  line 1683, `ensureProjectVaultsForWorkstation`, which appends `VaultRegistered` for the project's local vault (the
  projection writes the `vaults` row inside the append).
- `notifier.flush()` (`apps/server/src/eventstore/notifier.ts:161`) waits only for events **already committed**. The
  `VaultRegistered` event is committed later, so the flush does not wait for it.

So after `beforeAll`, the reconcile, and with it the vault, is still racing with the tests:

| step | test side | server side (same process, separate async chain) |
| --- | --- | --- |
| beforeAll | `connectRunner` returns after `welcome` | `reconcile` starts |
| beforeAll | `hire('Ben')` (one HTTP request) | `reconcile`: claims, DevOps, questions, BA, CEO, chat, sessions ... |
| test 1 | 2000 hashes, `indexNow`, four `graphArmFor` queries (none need a vault) | ... still in `reconcile` |
| test 2 | `graphScopeFor` -> `graphVaultFor` -> **no vault -> `undefined`** | `ensureProjectVaultsForWorkstation` not reached yet |

On an idle machine the reconcile finishes well before test 2, so the test passes. On a loaded CI runner the reconcile
can still be running when test 2 starts, and it fails at line 63 exactly as seen. Test 1 passes either way, because
`graphArmFor` reads only `project_graphs` and the clock. This matches the CI result: test 1 green, test 2 red,
`undefined` and not a wrong arm.

### Evidence that this is the known race and that the sibling files handle it

Two other files with the same setup (`createWorld` with `AOM_PROJECT_GRAPHS: 'true'`, then `connectRunner()`) wait for
the vault explicitly before they use it:

- `apps/server/test/decisions-vault-resolution.test.ts:14-19`:
  `await until(async () => (await q('SELECT 1 FROM vaults WHERE project_id IS NOT NULL')).length === 1, 4000, 'local vault')`
- `apps/server/test/org-vault-convert.test.ts:15-19`: the same wait, labelled `'project vault'`.
- `apps/server/test/project-graph-projection.test.ts:32-33` waits for the `graph.index` command, which `reconcile`
  sends after the vault exists (`seedProjectGraphs`, handlers.ts:1686).

`shift-context-metrics.test.ts` is the only file that uses the project vault after `connectRunner()` without such a wait.

### Was the graph, vault or setting removed by another test? No.

- **Setting:** per app (`createTestApp` env); nothing changes it during the file.
- **Another file:** each vitest worker process has its own database cloned from the run database
  (`apps/server/vitest.config.ts`, `test/worker-database.ts`). Files in one shared worker run one after another, and
  `createTestApp` truncates every table at the start of each file (`test/helpers/app.ts:81`, `resetDb`). Every
  `project_graphs` delete in other files is awaited inside its own test (`project-graph-projection.test.ts:303`,
  `shift-read-vaults.test.ts:138,154`, `repo-scoping.test.ts:56`). No other file's statement can run inside this file's
  window, and this file does not rely on anything a previous file left behind.
- **This file:** the only delete (`DELETE FROM project_graphs`, line 67) runs after the failing assertion. The
  `rebuildProjections` call (line 166) is in a later describe. Vault rows are event-sourced, so a rebuild keeps them.
- **The missing piece was the vault.** It had not been removed. It had **not been created yet**.

I could not re-run the suite from the design sandbox: the test Postgres on 127.0.0.1:5433 is not reachable from it.
The CI log itself was not available either (the planner could not read it). The cause above is established from the
code path. The builder confirms it with the deterministic reproduction below before fixing it.

### Is the cause in the product code? No.

`graphScopeFor` returning `undefined` for a project without a vault is the documented behaviour: "Undefined when graphs
are off or the project has no graph yet". In production a project cannot have an `indexed` graph without a vault,
because the index command is only built when a vault exists (`graphIndexPayload`, `chooseIndexWorkstation`). The test
creates an `indexed` row by hand (`indexNow`), so it reached a state production cannot reach: index yes, vault not yet.
Sending `welcome` before the reconcile is also intended: the runner must get `welcome` first, and the reconcile may
wait for `outbox.flushed`. **Fix in the test only. No product change.**

## Options

| | Option | Assessment |
| --- | --- | --- |
| A | In this file's `beforeAll`, after `connectRunner()`, wait until the project's vault row exists (`until(... vaults WHERE project_id=$1 ...)`), as the two sibling files do | Waits for the exact precondition. Uses the existing `until` with its standard failure-only bound (`MIN_WAIT_MS`), so the limit is not raised, nothing is retried and the timing does not matter. Same pattern as the repo already uses. **Recommended.** |
| B | Wait for the `graph.index` command, as `project-graph-projection` does | Also waits past the vault, but couples this test to the index dispatch (workstation repo match, `chooseIndexWorkstation`). It only works if the command is sent before `indexNow`. More fragile for no gain. |
| C | Insert a `vaults` row directly in the test | Races with the server's own `VaultRegistered` for the same project (`vaults_one_per_project` unique index): the reconcile could then fail, or the test's row could win and later disappear in the rebuild at line 166, because it is not event-sourced. Rejected. |
| D | Make `World.connectRunner()` wait for the reconcile for every suite | The right long-term helper fix, but it touches hundreds of suites and many have nothing to wait for (graphs off, `outboxPending` cases). Out of scope for a small bug just before UAT. Offered as a backlog suggestion, not part of this card. |
| E | Retry, a longer timeout or skip | Forbidden by the card, and it would hide the race. |

## Design (Option A)

All changes are in `apps/server/test/shift-context-metrics.test.ts`. No product code, no other test files. One optional
comment fix in the helper (below).

1. **Wait for the vault in `beforeAll`**, right after `r = await w.connectRunner();` and before `hire`:

   ```ts
   // The project's local vault is registered by the server's reconcile, which runs after `welcome`: wait for it, the
   // graph scope needs it (graphVaultFor).
   await until(
     async () => (await q('SELECT 1 FROM vaults WHERE project_id=$1', [w.projectId])).length === 1,
     4000,
     'project vault',
   );
   ```

   `until` is already imported. Keep the `4000` argument as the sibling files do: `until` raises it to `MIN_WAIT_MS`, so
   this is not a new or longer limit.

2. **Make test 2 prove the vault, not only that the vault exists.** Read the vault id once and assert it, so a broken
   `graphVaultFor` fails in a readable way:

   ```ts
   const [vault] = await q('SELECT id FROM vaults WHERE project_id=$1', [w.projectId]);
   expect(await graphScopeFor(ctx(), w.projectId, probe)).toEqual({
     vaultId: vault!.id,
     folder: 'projects/toy',
     arm: 'off',
   });
   ```

   `toEqual` instead of `toMatchObject` is fine: `GraphScope` has exactly these three fields (see the `toEqual` in
   `project-graph-projection.test.ts:124`). If the builder prefers to stay close to the original, `toMatchObject` with
   the `vaultId` added is acceptable too.

3. **Scope the delete to this file's project** (line 67): `DELETE FROM project_graphs WHERE project_id=$1`,
   `[w.projectId]`. It does not change the behaviour here (the worker database is per file and was truncated at the
   start), but the test then owns only its own data, as the card asks. Keep the `indexNow()` that restores the row, and
   keep the `toBeUndefined()` assertion: "a project without an index gets no scope at all".

4. **Do not touch** the holdout rate, the holdout pick (`find(graphHoldout)` over 50 ids: a miss is under 1 in 70,000,
   and it would show as `arm: 'on'`, not as `undefined`), the clock handling of test 1, or anything outside the file.

5. **Optional, comment only:** the doc comment of `connectRunner` in `apps/server/test/helpers/world.ts:81` says
   "wait for welcome + reconcile", but the helper does not wait for the reconcile. Correct it to say that it waits for
   `welcome`, and that the reconcile (vault, graph requests) continues afterwards and tests that need its effects must
   wait for them. No code change in the helper.

### Deterministic reproduction (local only, never committed)

Prove the cause before and after the fix:

1. Temporarily add a delay just before `await ensureProjectVaultsForWorkstation(ctx, conn.workstationId);` in
   `apps/server/src/runner-gateway/handlers.ts:1683`, e.g. `await new Promise((r) => setTimeout(r, 3000));`.
2. Without the fix: `pnpm --filter @aom/server exec vitest run test/shift-context-metrics.test.ts` fails at the first
   assertion of test 2 with `undefined`, as in CI. Test 1 still passes.
3. With the fix: the same command passes. `beforeAll` simply waits the extra 3 s.
4. Revert the delay (`git diff apps/server/src` must be empty before committing).

Mutation checks (test plan item 3, local only, reverted):
- Make `graphScopeFor` skip the `status='indexed'` check: the `toBeUndefined()` assertion fails.
- Make `graphArmFor` always return `'on'`: the `arm: 'off'` assertion fails (test 1 fails too).

### Stability runs (acceptance criterion 5)

From `apps/server` (use the package's own test command if it differs; one run at a time, in the foreground):

```sh
# 30 in a row, idle
for i in $(seq 1 30); do timeout 300 pnpm exec vitest run test/shift-context-metrics.test.ts || { echo "FAIL $i"; break; }; done
# 30 in a row under CPU load (one busy loop per CPU, stopped afterwards)
for c in $(seq 1 $(nproc)); do (timeout 1800 sh -c 'while :; do :; done' &) ; done
for i in $(seq 1 30); do timeout 300 pnpm exec vitest run test/shift-context-metrics.test.ts || { echo "FAIL $i"; break; }; done
pkill -f "while :; do :; done"
# with the full server suite, a few times
timeout 1800 pnpm exec vitest run
```

Write the commands and the pass counts on the card. Then run the type check and lint of the server package.

## Risks

- None for the product: no source file changes.
- The new wait adds nothing to an idle run: the vault normally exists before `hire` returns.
- If a future change stops creating the local vault on connect, the test fails in `beforeAll` with
  "timed out waiting for project vault". That is the right, readable failure.

## Acceptance criteria mapping

| Criterion | Where it is met |
| --- | --- |
| Cause found and written, with evidence (graph/vault/setting, which test removed it) | This report, "Findings". The vault had not been created yet: reconcile runs after `welcome`, and `connectRunner` only waits for `welcome`. Nothing was removed: no other test can reach this file's database, and the setting is fixed per app. The builder posts the summary and the reproduction result on the card. |
| Product code fixed if the cause is there | Not in product code (see "Is the cause in the product code?"). The test is fixed to wait for its real precondition. Nothing is hidden. |
| No longer limit, retry, skip or flaky marker | Design item 1 waits on a condition with the standard `until` bound. No timeout is raised, nothing is retried or skipped. |
| Both behaviours still checked | Test 2 keeps `arm: 'off'` (now with the exact vault id) and `toBeUndefined()` without an index. |
| 30× alone, 30× under load, with the full suite; commands and results on the card | "Stability runs" above. |
| Full server suite, type check, lint | The builder runs them. Only one test file changes. |

## Follow-up (not this card)

`World.connectRunner()` could get an opt-in to wait for the end of the reconcile (for example, wait until
`conn.reconciled`, or an `outbox.flushed` acknowledgement), so suites stop each guessing which reconcile effect to poll
for. I suggest it as a backlog item.
