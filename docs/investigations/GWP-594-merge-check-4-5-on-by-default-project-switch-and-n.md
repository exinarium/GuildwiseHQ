# GWP-594 Merge check 4/5: on by default, project switch, and no duplicate after-merge run

Design report. Repository GuildwiseHQ, target branch `development`.

- Revision 1 was written on `development` at 1a1aac3cd, before GWP-592 landed.
- **Revision 2** (this file) checks it against GWP-592 as it landed (`d45396238`, read at `38c7412b7`).
  - Section 0 lists what changed.
  - Section 8 gives the result for each assumption.
  - Everything else is revision 1, edited only where the landed code made it wrong.

**The owner must approve this design before the build.** Two points need an explicit decision (section 9).

## 0. Revision 2: what the landed GWP-592 changed

| # | Assumption | Result | Change in this design |
|---|---|---|---|
| A1 | No project switch of its own; one queue entry point | **Did not hold (column).** GWP-592 added `projects.merge_check_enabled boolean NOT NULL DEFAULT true` (migration `3071_merge_check_queue.sql`), with no event, setter, route or UI. It has two entry points (`finalizeTail` `finalize.ts:655` and the Desk approval `finalize.ts:948`), and both go through `mergeCheckRoute` (`merge-check-queue.ts:104`), which already reads the column | **Reuse `merge_check_enabled`**: no new `projects` column. `ProjectMergeCheckSet` projects into it. The queue gate needs no change |
| A2 | Per landed card, the tested result with per-suite outcomes | **Partly.** `merge_check_entries` has card, repo, branch, `batch_id` and `merge_commit`; `merge_check_batches.suites` has name + outcome per suite. But (a) `queuePostMergeRun` runs **inside** `applyFinalizeResult`, *before* `MergeCheckEntryLanded`, so the entry is still `landing` and `merge_commit` is still NULL; (b) a card that lands after a **confirm** run has `batch_id` = the confirm job, which ran only the failing test files | Record the covered suites **at the landing request** (`MergeCheckLandingRequested.coveredSuites` → `merge_check_entries.covered_suites`). Look them up by card id with status `landing` or `landed` |
| A3 | cmd/cwd per suite | **Did not hold.** Suite results carry the name only; the command lives only in the `runner_commands` payload, not in events | Add optional `suiteKeys` (name → `unitSuiteKey`) to `MergeCheckBatchDispatched` → `merge_check_batches.suite_keys`. Keep the cmd-aware key (no name-only fallback). A job recorded before this card has no keys, so it covers nothing |
| A4 | Lands only on a verdict on the tested result; failed = not the card's fault | **Held.** Landing only on `judgeBatch` verdict `green`: failures are base or known only, or passed on the confirm run | Flaky suites (failed once, passed on the confirm run) are **not** counted as covered. They run again after the merge (section 4.3) |
| A5 | A way to release waiting and running entries back to the normal finalize path | **Did not hold.** There is only `MergeCheckEntryWithdrawn`, with no landing. `advanceLane` never reads the switch, so entries already queued would keep being tested after it is switched off | This card adds `releaseMergeCheckQueue` in `merge-check-queue.ts` (section 4.3) |
| A6 | Verdicts feed `judgeSuite` | **Partly.** Base failures do (`reportBaseFailure` → `judgeSuite`, one fix card per suite). Passed suites never do, so once their after-merge run is skipped, "green again" on an open post-merge bug card would never come | At landing, call `judgeSuite(outcome 'passed')` for the covered suites that passed (section 4.3) |
| A7 | No images in the merge check | **Held.** No image is built or judged | none |

Found while checking, outside this card (suggested to the backlog, not built here): `judgeBatch`
(`merge-check-verdict.ts`) returns `red` before it looks at `could_not_run`. A one-card batch with a card failure in
suite A and suite B `could_not_run` therefore goes to a confirm run of A only. If that run is green, the card lands while
B never ran. This design never counts B as covered, so B still runs after the merge.

## 1. The question

1. How is the merge check on by default for every project, new and existing?
2. How does the project owner switch it off, with a plain warning first, so that nobody else can?
3. With the merge check on, how does the after-merge run (`post-merge-suites.ts`) skip the suites the merge check
   already ran for that merge, while still running every other suite? With it off, the after-merge run stays as it is
   today.

## 2. Findings

### 2.1 The existing after-merge switch is a different switch

The planning note suggested reusing `projects.post_merge_units` ("Run the full unit suites after each merge"). That
does not work:

- `post_merge_units` (migration `3044`, default true) controls whether the **after-merge** run happens at all. With it
  off, `queuePostMergeRun` returns at once and `dispatchWaiting` cancels a waiting run (`setting_off`).
- Requirement 2: with the merge check off, "failures will only be found **after the merge**". Requirement 3: with it
  off, "today's after-merge behaviour stays". With one column, turning the merge check off would also stop the
  after-merge run.
- The GWP project itself has `post_merge_units` off. Reusing that column would override the owner's choice.

GWP-592 has since added its own column for the merge check, `projects.merge_check_enabled` (default true). The two
settings are independent:

| merge_check_enabled | post_merge_units | Before the merge | After the merge |
|---|---|---|---|
| on (default) | on | merge check runs the confirmed unit suites | only the suites the merge check did **not** cover for the merged cards, plus images |
| on | off | merge check runs | nothing (as today with post_merge_units off) |
| off | on | nothing (today) | every confirmed suite plus images (today, unchanged) |
| off | off | nothing | nothing (today, unchanged) |

### 2.2 Who may change project settings today

- `setPostMergeUnits`, `setRegressionLoop` and most switches in `commands/projects.ts` allow the project Owner **or** an
  organization Owner/Admin.
- Settings about the suites themselves (suite confirmation in `integration-tests.ts`) and other safety-relevant
  settings (`pr-only.ts`, `release-pr.ts`, `component-rules.ts`) allow the **project owner only**
  (`p.my_role !== 'owner'` → `forbidden('only the project owner can do this')`).
- The acceptance criterion says "only the project owner". This design uses the strict check (D1).

### 2.3 The web panel has no warning

`PostMergeUnitsPanel.tsx` is a plain checkbox. The project has `apps/web/src/components/ui/ConfirmDialog.tsx` (title,
body, Cancel with initial focus, confirm button, `tone`).

### 2.4 How the after-merge run is built (unchanged since revision 1)

- `applyFinalizeResult` (`finalize.ts:1285`) fills `PostMergeMerge {orgId, projectId, repoId, branch, cardId, commit,
  workstationId}`. After its own transaction it calls `queuePostMergeRun` (`finalize.ts:1580`).
- For a merge-check landing, `applyMergeCheckLandResult` (`merge-check-queue.ts:1295`) calls `applyFinalizeResult`
  once per card in chain order, then appends `MergeCheckEntryLanded`. So the first card of a chain of two queues a run
  on the intermediate merge commit.
- `queuePostMergeRun` coalesces into the one waiting run per repository and branch (`PostMergeRunCoalesced`).
  `dispatchWaiting` builds the suites from `unitSuites(integrationTestsOf(project), repoId)`.
- `PostMergeMerge.branch` is `card.base_branch ?? 'main'`. The merge-check lane is `COALESCE(card.base_branch,
  repo.working_branch, project.working_branch)`. The coverage lookup therefore matches by **card id**, not by branch.

### 2.5 What GWP-592 stores (new in revision 2)

- `merge_check_entries` has one row per queue entry. `status` moves through queued → testing → landing → landed (or
  red / withdrawn). It also holds `batch_id` (the last job), `landing_id` and `merge_commit` (set by
  `MergeCheckEntryLanded`).
- `merge_check_batches` has one row per job, `kind` `cards` | `base` | `confirm`.
  - `suites` holds `MergeCheckSuiteResult[]`: name, outcome `passed|failed|could_not_run|timed_out`, failing tests.
    There is **no** cmd/cwd.
  - `tested` holds the base, the merges, the commit and the tree.
- The tested suites: a `cards` job runs every confirmed unit suite whole (`nextLaneJob`, `tests: suites.map(suite =>
  ({suite}))`). A `confirm` job runs only the failing files of the failing suites on the same candidate.
- Landing (`dispatchLanding`, `merge-check-queue.ts:1219`) happens only on the `land` step (verdict `green`). It knows
  the batch, its result and `reported.baseFailing` / `reported.flaky`.

## 3. Options compared

### 3.1 The switch

| Option | For | Against |
|---|---|---|
| A. Reuse `post_merge_units` | No new setting | Contradicts requirements 2 and 3; overrides owners who switched the after-merge run off |
| **B. Separate setting: GWP-592's `merge_check_enabled`** | Matches every requirement; already default true and already read by the queue gate | One more event and panel |

Recommended: **B** (revision 2: GWP-592's column, not a new one).

### 3.2 What the skip is based on

| Option | For | Against |
|---|---|---|
| a. Commit-based: skip S if the merge check ran S on exactly the run's commit | Simple lookup | A chain lands as several merge commits and only the chain head was tested. Runs on intermediate commits would rerun everything |
| **b. Merge-based: each landed card carries the suites the merge check covered on the tested result that landed it. A run skips S only if **every** merge folded into it has S covered** | Exact meaning of "for that merge"; works with chains and with coalescing | Needs the covered set recorded at landing (revision 2: this card adds it) |

Recommended: **b**.

## 4. Design

### 4.1 Data model

**Migration** `apps/server/migrations/<next free number>_merge_check_switch.sql`. At the time of writing the highest
prefix is 3075, so the next is 3076; check at build time.

```sql
-- GWP-594: the unit suites the merge check already covered for every merge folded into this after-merge run
-- (unitSuiteKey); null: none (runs queued before this column skip nothing).
ALTER TABLE post_merge_runs ADD COLUMN IF NOT EXISTS skip_suites text[];
-- The suites a merge-check job ran whole: lower(name) -> unitSuiteKey (null: a job recorded before this column).
ALTER TABLE merge_check_batches ADD COLUMN IF NOT EXISTS suite_keys jsonb;
-- The suites the merge check covered on the tested result that landed this entry: [{name, key, passed}].
ALTER TABLE merge_check_entries ADD COLUMN IF NOT EXISTS covered_suites jsonb;
```

- No `projects` column: `merge_check_enabled boolean NOT NULL DEFAULT true` exists since `3071`. PostgreSQL filled the
  default into existing rows, so AC1 holds already. This card proves it with tests and exposes the value.

**Suite key**: a new shared helper in `packages/shared/src/runs/integration.ts`, next to `unitSuites`:

```ts
/** A unit suite's identity for the merge check: its name and the command it ran (an edited command is another suite). */
export const unitSuiteKey = (s: Pick<IntegrationSuite, 'name' | 'cmd' | 'cwd'>): string =>
  `${s.name.trim().toLowerCase()}:${fnv1a64(JSON.stringify([s.cwd, s.cmd]))}`;
```

- `@aom/shared` has no exported hash: `review/replay.ts` and `blog/hashtags.ts` have private ones. Add a small 64-bit
  FNV-1a (BigInt), because `node:crypto` must not go into shared browser code.
- Suite names are `[A-Za-z0-9 _.\-/]`, max 60, with no `:`, so the key is unambiguous. Keys fit in 120 characters.

### 4.2 Events (packages/shared)

- `packages/shared/src/events/project.ts`: new `ProjectMergeCheckSet { projectId: Id, enabled: boolean, by: Id }`, next
  to `ProjectPostMergeUnitsSet`.
- `packages/shared/src/events/merge-check.ts` (new in revision 2). All new fields are **optional**: old events replay as
  NULL, which covers nothing.
  - `MergeCheckBatchDispatched` gets `suiteKeys: z.record(z.string().max(60), z.string().max(120)).optional()`. It
    holds lower(name) → `unitSuiteKey` for every test the job runs **whole** (no `files`), so a confirm job's file
    reruns are not listed.
  - `MergeCheckLandingRequested` gets `coveredSuites: z.array(z.object({ name: z.string().max(60), key:
    z.string().max(120), passed: z.boolean() })).max(UNIT_SUITES_MAX).optional()`.
- `packages/shared/src/events/run.ts`:
  - `PostMergeRunQueued` gets `skipSuites: z.array(z.string().max(120)).max(UNIT_SUITES_MAX).optional()`;
  - `PostMergeRunCoalesced` gets the same field: the **new** skip set of the waiting run (the intersection is computed
    in the command).
- `packages/shared/src/runs/post-merge.ts`:
  - `PostMergeReasonKindSchema` gets `'merge_check'`;
  - `SetMergeCheckRequestSchema = z.object({ enabled: z.boolean() })`.
- `packages/shared/src/api/projects.ts` (project detail): `mergeCheck: z.boolean().optional()`.
- `packages/shared/src/protocol/runner.ts` `brief.project` (optional, step 7): `mergeCheck: z.boolean().optional()`.

### 4.3 Server

**Setter**: `apps/server/src/commands/projects.ts`, new `setMergeCheck`, modelled on `setPostMergeUnits`:

```ts
/**
 * "Test before the merge" (the merge check): on by default. Only the project owner switches it off or on; off, cards
 * land untested and failures are found only after the merge.
 */
export async function setMergeCheck(ctx: Ctx, user: AuthSession['user'], projectId: string, enabled: boolean) {
  const sent = await withAppendTx(ctx.pool, async (tx) => {
    const p = await loadVisibleProject(tx, user.id, projectId);
    if (p.my_role !== 'owner') throw forbidden('only the project owner can do this');
    if ((p.merge_check_enabled ?? true) === enabled) return [];
    await ctx.store.append([{ streamId: streamId.project(projectId),
      event: { type: 'ProjectMergeCheckSet', payload: { projectId, enabled, by: user.id } },
      actor: userActor(user.id), scope: projectScope(p.org_id, projectId) }], { tx });
    // switched off: the cards waiting in the merge check land as today, with the run after the merge
    return enabled ? [] : await releaseMergeCheckQueue(ctx, tx, projectId);
  });
  for (const ws of new Set(sent)) void Promise.resolve(ctx.services.gateway.deliverPending(ws)).catch(() => undefined);
}
```

- **Projection** (`apps/server/src/projections/projects.ts`, next to `ProjectPostMergeUnitsSet`): `UPDATE projects SET
  merge_check_enabled=$2 WHERE id=$1`.
- **Route** (`apps/server/src/routes/projects.ts`, next to the post-merge-units route): `PUT
  /api/projects/:id/merge-check`, body `SetMergeCheckRequestSchema`, returns `getProjectDetail(...)`.
- **Query** (`apps/server/src/queries/misc.ts`, project detail): `mergeCheck: p.merge_check_enabled !== false`.
- **Brief** (`apps/server/src/runner-gateway/brief.ts`, optional step 7): `mergeCheck: project.merge_check_enabled !==
  false`.
- The queue gate needs **no change**. Both entry points call `mergeCheckRoute`, which reads `merge_check_enabled`, and
  the lane arming reads it too (`merge-check-queue.ts:125,136`).

**Release on switch-off**: new `releaseMergeCheckQueue(ctx, tx, projectId): Promise<string[]>` in
`merge-check-queue.ts`. It returns the workstations to deliver to.

- For each lane of the project with open entries, under `lockLane`:
  - A **running** job of kind `cards` or `confirm`: append `MergeCheckBatchFinished` with `status: 'cancelled'`,
    `verdict: 'cancelled'`, reason "the project owner switched the merge check off", and enqueue `mergecheck.cancel`
    (the same shape as `cancelLeftJob`; factor the common part out). The late result is ignored because the batch is no
    longer `running`. A running `base` job is left alone; its result only arms the lane.
  - Each entry in `queued` or `testing`:
    - append `MergeCheckEntryWithdrawn` (reason "the project owner switched the merge check off");
    - land it as today: `queueExecute(tx, card, e.action, { expectedSha: e.card_sha })`;
    - append `FinalizeRequested` from `e.request` (`requestedBy`, `actor`, `waiver`, as `dispatchLanding` builds it);
    - post a card message: "The merge check was switched off by the project owner; landing without it. The unit suites
      run after the merge."
    - `FinalizeRequested` moves `finalize_state` from `checking` to `running`.
  - Entries in `green` or `landing` are left alone: they land exactly the tested result.
  - The lane's `paused` and `armed` state is not touched. When the switch goes back on, an armed lane holds cards at
    once, and a paused lane still waits for its Desk answer.

**Recording what the merge check covered** (new in revision 2, in GWP-592's module):

1. `dispatchBatchEvents` (`merge-check-queue.ts:454`) adds `suiteKeys` to `MergeCheckBatchDispatched`: lower(name) →
   `unitSuiteKey(suite)` for each `b.tests` entry without `files`. The projection stores it in
   `merge_check_batches.suite_keys`.
2. A new pure function in `merge-check-verdict.ts`, so it can be unit tested:

   ```ts
   /**
    * The suites a landing covered: every suite the whole-suite run of the tested tree ran whole and judged (passed, or
    * failed only in base or known failures), except flaky suites (they failed once and run again after the merge) and
    * suites that could not run or timed out. A suite without a recorded key is not covered.
    */
   export function coveredSuites(
     whole: readonly Pick<MergeCheckSuiteResult, 'name' | 'outcome'>[],
     keys: Readonly<Record<string, string>> | null,
     flaky: readonly SuiteFailing[],
   ): Array<{ name: string; key: string; passed: boolean }>
   ```

   - With a `cards` landing, `whole` = this batch's `result.suites` and `keys` = this batch's `suite_keys`. The verdict
     is green, so every failed suite in it failed only in base or known failures.
   - With a `confirm` landing, `whole` and `keys` come from the `cards` job that ran this one entry on the **same
     tested tree**: `kind='cards' AND status='done' AND $entry = ANY(entry_ids) AND tested->>'tree' = $tree ORDER BY
     finished_at DESC LIMIT 1`. Its failed suites are either flaky (in `flaky`, so excluded) or base/known (covered).
     If no such job is found, nothing is covered.
3. `dispatchLanding` computes `coveredSuites` and puts it on `MergeCheckLandingRequested.coveredSuites`. The projection
   sets `merge_check_entries.covered_suites` on every entry of the landing, because one tested tree serves the whole
   chain.

**Coverage lookup**: new `apps/server/src/commands/merge-check-coverage.ts` (or an export of `merge-check-queue.ts`):

```ts
/**
 * The unitSuiteKeys the merge check covered on the tested result that landed this card. Empty when the card did not
 * land through the merge check (switched off, not armed, no service, a merge recorded before this column).
 */
export async function mergeCheckCoverage(db: Queryable, m: Pick<PostMergeMerge, 'repoId' | 'cardId' | 'commit'>): Promise<Set<string>> {
  // queuePostMergeRun runs inside applyFinalizeResult, before MergeCheckEntryLanded: the entry is still 'landing'
  const r = await one(db, `SELECT covered_suites FROM merge_check_entries
     WHERE card_id=$1 AND repo_id=$2 AND (status='landing' OR (status='landed' AND merge_commit IS NOT DISTINCT FROM $3))
     ORDER BY queued_at DESC LIMIT 1`, [m.cardId, m.repoId, m.commit]);
  return new Set(((r?.covered_suites ?? []) as Array<{ key: string }>).map((s) => s.key));
}
```

**Green again (A6)**: in `applyMergeCheckLandResult`, after the loop, once per landing in which at least one card
landed:

- call `judgeSuite(ctx, outcome, { name, outcome: 'passed', failing: [], reason: null, … })` for each `covered_suites`
  item with `passed: true`;
- build the outcome object as `reportBaseFailure` does: `runId` = the landing batch id, `commit` = the last landed
  merge commit, `cardIds` = the landed cards;
- run it outside the landing transactions and catch errors (as `toJudge` does).

This closes a "failing" post-merge bug card when its suite passes in the merge check, now that its after-merge run is
skipped. A suite already marked green returns at once, so an after-merge run of the same suite posts no second
comment.

**queuePostMergeRun** (`post-merge-suites.ts:95`), inside the existing lock:

```ts
const project = await one(tx, 'SELECT post_merge_units, merge_check_enabled, integration_tests FROM projects WHERE id=$1', [m.projectId]);
if (!project || project.post_merge_units === false) return;                 // unchanged
const cfg = integrationTestsOf(project);
const all = unitSuites(cfg, m.repoId);
const images = postMergeImages(cfg, m.repoId);
if (all.length === 0 && images.length === 0) return;                          // unchanged
const covered = project.merge_check_enabled === false ? new Set<string>() : await mergeCheckCoverage(tx, m);
const skip = all.map(unitSuiteKey).filter((k) => covered.has(k));
const waiting = await one(tx, `SELECT id, skip_suites FROM post_merge_runs WHERE ... status='waiting'`, [...]);
if (waiting) {
  const kept = ((waiting.skip_suites ?? []) as string[]).filter((k) => skip.includes(k));   // intersection
  append PostMergeRunCoalesced { ...as today, skipSuites: kept };
  return;
}
// every suite was already covered before the merge and there is no image: no after-merge run at all (AC3)
if (skip.length === all.length && images.length === 0) return;
append PostMergeRunQueued { ...as today, skipSuites: skip };
dispatchWaiting(...)
```

- **Projection** (`apps/server/src/projections/runs.ts`):
  - Queued inserts `skip_suites = p.skipSuites ?? NULL`;
  - Coalesced sets `skip_suites = p.skipSuites ?? NULL`.
  - An old event gives NULL, which means skip nothing.
- **Coalescing caution:** a `PostMergeRunCoalesced` without `skipSuites` (written by an older server) sets NULL. That
  is safe: nothing is skipped.

**dispatchWaiting** (`post-merge-suites.ts:228`):

```ts
const all = project ? unitSuites(integrationTestsOf(project), repoId) : [];
const skip = project?.merge_check_enabled === false ? new Set<string>() : new Set<string>((run.skip_suites ?? []) as string[]);
const suites = all.filter((s) => !skip.has(unitSuiteKey(s)));
...
if (!project || project.post_merge_units === false || !repo || (all.length === 0 && confirmedImages.length === 0)) {
  finish('cancelled', 'setting_off', ...)                                    // unchanged condition, on `all`
}
if (suites.length === 0 && confirmedImages.length === 0) {
  await finish('cancelled', 'merge_check', 'the merge check already ran every unit suite of these merges before they landed');
  return null;
}
```

`runBudgetMs` and the payload use the filtered `suites`. The runner is unchanged.

Why this is right:

- **The intersection:** a waiting run holds merges A, B, … and runs once, on the newest head. Suite S may be skipped
  only if every one of those merges had S covered on the result that landed it. Otherwise S runs. This keeps the
  constraint "never skip an after-merge suite the merge check did not run".
- **Flaky, could-not-run, timed-out and keyless suites** are never covered.
- **The edited-command case:** a suite whose command changed after the merge-check job has another key, so it runs.
- **The switch at dispatch:** if the owner switches the merge check off while a run waits, the run reverts to today's
  full run (AC4).

**finalize.ts: no change.** It already passes `cardId`, `repoId` and `mergeCommit`, which are all the lookup needs.

### 4.4 Web

New `apps/web/src/components/MergeCheckPanel.tsx`. It sits in `ProjectSettings.tsx` directly **above** the post-merge
panel (`id="merge-check"`, under the same `repoUi` condition) and follows the style of `PostMergeUnitsPanel`.

- **Heading and state:** "Test before the merge", with an On/Off badge (`data-testid="merge-check-state"`).
- **Checkbox:**
  - label "Test every card before it lands", `data-testid="merge-check-toggle"`;
  - `checked={project.mergeCheck ?? true}`;
  - disabled unless `project.myRole === 'owner'` (D1).
- **Description:** "Before a card lands, its merge with the newest working branch is tested with all confirmed unit
  suites. A card that turns a suite red goes back and never lands. Suites tested here do not run again after the merge."
- **Non-owner note** (`data-testid="merge-check-readonly"`): "Only the project owner can change this setting."
- **Switching on:** `set.mutate(true)` at once.
- **Switching off:** the checkbox does **not** mutate. It opens `ConfirmDialog` (`data-testid="merge-check-off-confirm"`,
  `tone="danger"`):
  - title: "Turn off the merge check?"
  - body: "Cards will then land on the working branch without being tested first. Test failures will only be found
    after the merge, and a card that breaks the tests will already be on the working branch. Cards waiting in the merge
    check now will land without their test."
  - when `project.postMergeUnits === false`, add: "The unit suites after each merge are also off, so failures will not
    be found automatically at all."
  - confirm "Turn off", cancel "Keep it on"; `onConfirm` → `set.mutate(false, { onSuccess: close })`.
- **Hook:** new `useSetMergeCheck(id)` in `apps/web/src/api/queries/projects.ts`, a copy of `useSetPostMergeUnits` with
  `PUT /projects/${id}/merge-check`.
- **Post-merge panel:** in `PostMergeUnitsPanel`, when `project.mergeCheck !== false`, add one line: "The merge check is
  on: suites it already ran before a merge are not run again here."

### 4.5 Runner (optional, step 7)

- In `related-scope.ts`, `relatedScopeNote(postMergeUnits)` becomes `relatedScopeNote({ mergeCheck, postMergeUnits })`:
  - merge check on → `${RELATED_SCOPE_BASE}; the full unit suites run before the merge`;
  - else post-merge on → today's text;
  - else the base text.
- Caller: `supervisor.ts` passes `mergeCheck: s.msg.brief.project.mergeCheck === true`. An older server sends no
  `mergeCheck`, so the result is today's text.
- Update `check-services.test.ts` and `handoff-checks-offline.test.ts` where they assert the note.

### 4.6 Docs

- `docs/ARCHITECTURE.md` event table: add `ProjectMergeCheckSet` (project owner only, `projects.merge_check_enabled`,
  default true), the `skipSuites` field on Queued and Coalesced, and `suiteKeys` / `coveredSuites` on the merge-check
  events.
- `docs/RUNNER.md` post-merge section: one sentence saying that with the merge check on, the after-merge run carries
  only the suites the merge check did not cover for its merges.

## 5. Build steps (in order)

1. Migration (`skip_suites`, `suite_keys`, `covered_suites`) and the shared changes: `unitSuiteKey` + FNV-1a,
   `ProjectMergeCheckSet`, the optional event fields, the reason kind, the request schema, the project detail field.
2. `setMergeCheck` + projection + route + query field. Server test: default on, owner only, idempotent, event.
3. `releaseMergeCheckQueue` (switch-off release).
4. Recording coverage: `suiteKeys` at dispatch, `coveredSuites` (pure) + the `dispatchLanding` field + the projections,
   `mergeCheckCoverage`, and the green-again `judgeSuite` call at landing.
5. `queuePostMergeRun` and `dispatchWaiting` changes, plus the projection for `skip_suites`.
6. Web panel, hook, ConfirmDialog, the post-merge panel line, web test.
7. (Optional, small) brief `mergeCheck` and the runner note.
8. Docs.

**Ordering with GWP-664** (same group, in build): it changes `merge-check-queue.ts` too. The group's builder does
GWP-664 first, then this card on top of it.

Size: about 450–550 changed lines including tests, across shared, server, web and (optionally) runner. Large.

## 6. Tests (map to acceptance criteria)

Server: `apps/server/test/merge-check-setting.test.ts` (new), new cases in `post-merge-queue.test.ts`,
`merge-check-queue.test.ts` and `merge-check-verdict.test.ts`:

| AC | Test |
|---|---|
| AC1 new + existing on | a new project's detail has `mergeCheck: true`; a row inserted without `merge_check_enabled` reads `true`; `mergeCheckRoute` queues for such a project (existing GWP-592 tests already cover the gate) |
| AC2 owner only | owner PUT false → 200, `mergeCheck:false`, one `ProjectMergeCheckSet`; same value again → no new event; a project **manager** → 403; an **org Owner/Admin who is not the project owner** → 403 (D1); the value is unchanged after the 403s; owner PUT true → back on |
| AC2 switch-off release | one queued entry and one entry in a running `cards` job: switching off → both `withdrawn`, `FinalizeRequested` + `finalize.execute` queued for each with `expectedSha = card_sha`, the job `cancelled` + `mergecheck.cancel` queued; a late `mergecheck.run` result for that job changes nothing; an entry in `landing` is untouched; the next card in finalize lands directly (`mergeCheckRoute` → direct) |
| AC2 warning | web `apps/web/src/test/merge-check-panel.test.tsx`: unchecking opens the dialog with the warning text and does **not** call the mutation; "Keep it on" closes it, still on, no call; "Turn off" calls `PUT …/merge-check {enabled:false}`; switching on calls it with no dialog; a non-owner (manager, org admin) sees the toggle disabled with the read-only note; the extra sentence appears when `postMergeUnits` is false |
| AC3 coverage recorded | `coveredSuites` unit cases: passed → covered with `passed:true`; failed with base/known only on a green `cards` landing → covered `passed:false`; flaky → not covered; `could_not_run`/`timed_out` → not; no key → not. Queue test: a green `cards` landing writes `covered_suites` on every entry of the chain; a confirm landing takes the earlier `cards` job on the same tree; `MergeCheckBatchDispatched.suiteKeys` lists only whole-suite tests |
| AC3 no duplicate run | a project with `server` and `web` confirmed, no images; a card lands through the merge check with both covered (drive `applyMergeCheckLandResult`, or `queuePostMergeRun` with the entry in `landing`) → **no** `post_merge_runs` row and no `postmerge.run` command |
| AC3 chain of two | two cards land in one landing, both covered → neither queues an after-merge run (the first card's run is not dispatched on the intermediate commit) |
| AC3 others still run | M covered only `server` → one run, payload suites `['web']`, `skip_suites` = [key(server)] |
| AC3 coalescing | run R1 running; waiting R2 from merge A (covered `server`); merge B covered `server` and `web` → R2 skip stays [server]; merge C covered nothing (direct landing) → R2 skip = [] and the dispatched payload has both suites |
| AC3 edited command | M covered `server` with an older `cmd`; the suite's `cmd` has changed since → `server` runs |
| AC3 all skipped at dispatch | a waiting run whose every suite is skipped and no images → finished `cancelled`, `reasonKind:'merge_check'`, no command |
| A6 green again | an open post-merge bug card for `server` in state `failing`; a landing with `server` passed and covered → `PostMergeSuiteBugUpdated state:'green'` |
| AC4 off = today | `merge_check_enabled=false` with `covered_suites` present → the run carries every confirmed suite; switching off while a run waits with a skip set → dispatched with all suites; the existing "queues exactly one run with the full cmd" passes unchanged |
| regression | the whole existing `post-merge-queue`, `post-merge-deadline`, `post-merge-bugs`, `post-merge-images`, `merge-check-queue`, `merge-check-projections`, `merge-check-verdict` files stay green; `post_merge_units=false` still cancels or does not queue (`setting_off`) |

- Runner (if step 7): the `relatedScopeNote` cases for the three states.
- E2E: no existing spec covers the post-merge panel or the project switch, so no `aom e2e-change` is needed. A new spec
  for the switch is the tester's call.

## 7. Risks

- **Coverage storage**: all knowledge of GWP-592's tables sits in `coveredSuites`, `dispatchLanding` and
  `mergeCheckCoverage`. A job dispatched before this card has no `suiteKeys`, so cards landing from it cover nothing and
  the full after-merge run happens. This is safe and lasts one queue cycle after the update.
- **Timing**: `queuePostMergeRun` runs before `MergeCheckEntryLanded`. The lookup therefore reads `status='landing'`.
  A test drives the real landing path so the order cannot regress unnoticed.
- **Blame range** (`postMergeRange`): a fully covered merge creates no `post_merge_runs` row, so it never shows up as a
  candidate in a later after-merge bug card. That is correct: every suite was judged on its landed result. Follow-up
  (not this card): let `postMergeRange` also use merge-check greens as the "last green".
- **Release on switch-off** queues `finalize.execute` for cards that were waiting. Those cards rebase as today, and the
  after-merge run tests them (AC4).
- **Replay**: every new event field is optional, and NULL covers or skips nothing.

## 8. Assumptions about GWP-592 (checked after it landed)

| # | Assumption | Result (revision 2) |
|---|---|---|
| A1 | No project switch of its own; one queue entry point | Did not hold: it added `merge_check_enabled` (reused here). The two entry points both use `mergeCheckRoute`, already gated |
| A2 | Per landed card the tested result with per-suite outcomes | Partly: per-batch only; the entry is still `landing` at post-merge time; a confirm landing points at the confirm job. This card records `covered_suites` at the landing request |
| A3 | cmd/cwd per suite | Did not hold: this card records `suiteKeys` at dispatch |
| A4 | Lands only on a verdict on the tested result | Held. Flaky suites are excluded from coverage |
| A5 | A release back to finalize exists | Did not hold: this card adds `releaseMergeCheckQueue` |
| A6 | Verdicts feed `judgeSuite` | Partly: base failures only. This card adds green-again for covered passed suites |
| A7 | No images in the merge check | Held |

## 9. Decisions for the owner (approval of this design)

- **D1. Who may switch it.** The AC says "only the project owner". Most neighbouring switches also allow an
  organization Owner/Admin. Recommended: **project owner only**, as the AC says and as suite confirmation already
  works.
- **D2. A separate setting from "Unit suites after each merge".** Recommended: **separate** (section 2.1). Revision 2:
  this is GWP-592's existing `merge_check_enabled` column, not a new one.

## 10. Acceptance criteria → design

| AC | Covered by |
|---|---|
| New and existing projects have the merge check on without any action | `merge_check_enabled boolean NOT NULL DEFAULT true` (GWP-592, existing rows filled by the column default); `mergeCheck` in the project detail and the panel |
| The project owner can switch it off; a plain warning first; only the project owner can change it | `setMergeCheck` (strict owner), `PUT /merge-check`, `MergeCheckPanel` with `ConfirmDialog` before off, `releaseMergeCheckQueue` |
| With it on, no after-merge run for suites the merge check already ran for that merge | `suiteKeys` at dispatch, `coveredSuites` at landing, `mergeCheckCoverage`, the `skip_suites` intersection in `queuePostMergeRun`, the filter in `dispatchWaiting`, no run when everything is covered |
| With it off, the after-merge run behaves as today | coverage ignored when `merge_check_enabled` is false (at queue and at dispatch); `post_merge_units` logic untouched |
