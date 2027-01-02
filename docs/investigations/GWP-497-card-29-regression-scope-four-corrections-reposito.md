# GWP-497: Regression scope follow-ups (suite verdict, health redirects, catalog limits, panel resync, QA after review)

Design for five small corrections in GuildwiseHQ, target branch `development`. Base commit `fbadafd62`.

## The question

The card asks for five local fixes, each with a test that fails before and passes after:

- R1. A suite job where nothing could run must not pass.
- R2. The regression scope health probe must not follow redirects.
- R3. The regression catalog must stay within the shared limits.
- R4. The regression scope panel must show the stored scope after a save.
- R5. A review stage that leads into manual QA must send the QA-open events, once.

For each one, this report says where the defect is, why it happens, what to change (with code sketches) and how to test it.

## Summary of findings

| # | Where the defect is | Why it happens | Size |
|---|---|---|---|
| R1 | `packages/shared/src/testing/suite-job.ts` `suiteJobVerdict` | The rule "the scope selected no end-to-end area means passed" also fires when areas *were* selected but were all unavailable. The server re-checks the verdict with the same function, so both sides say `passed`. | ~40 lines + tests |
| R2 | `apps/runner/src/checks/regression-scope.ts` `checkHealth` | `fetch` follows redirects by default. Checked on Node 22: a 302 to a 200 page gives `status 200, ok true, redirected true`. With `redirect: 'manual'` the 302 and its `Location` are visible. | ~15 lines + tests |
| R3 | `packages/shared/src/runs/regression-scope.ts` `catalogFromListing` | The limits exist only as literal `.max()` calls in `RegressionCatalogAreaSchema` / `RegressionCatalogSchema`, and the producer does not apply them. An over-limit catalog makes the server's `SuiteJobResultSchema.safeParse` fail, so the whole job result is thrown away ("the workstation's answer could not be read"). | ~50 lines + tests |
| R4 | `apps/web/src/components/RegressionScopePanel.tsx` | `useState(stored)` is set once. The save result is ignored (`onSuccess: () => undefined`), and dirty is a raw `JSON.stringify` compare. After the server normalises (dedupes and sorts `e2eAreasOff`), the local state never matches the stored one, so the panel stays dirty and shows the unsorted local edits. | ~20 lines + tests |
| R5 | `apps/server/src/review/workflow-stage.ts` `prReviewStagePass` → `complete()` | (a) The outcome is resolved with `workflowView(card)`, which lacks the derived `manualQa`/`qaAgent` flags (the card has no `qa` doc yet), so the `when`-guarded `qa_steps` and `manual_qa` stages are skipped and the card goes to `done`. (b) Even when the target is a QA stage, no `qaOpenEvents` are appended. Into `qa_steps` this means nobody is ever asked: `QaStepsPosted` sets `qa.state='open'` without an assignee, so the human-step reactor later skips it. | ~40 lines + tests |

The card says the change is in packages/shared, apps/runner and apps/web. The real change also touches apps/server (R1's reason fallback, and R5). The planner already flagged this.

---

## R1. Suite job verdict when nothing could run

### Findings

- The verdict model is `SUITE_JOB_VERDICTS = ['passed', 'failed', 'incomplete', 'no_suite']`. There is no `not_run` or `inconclusive` verdict. **`incomplete` is the existing non-pass outcome for "could not be judged"**: it is already used for lost and runner-error jobs and for runs with tests left over. The job **status** stays `done`, because the run did finish. Only the verdict changes.
- `suiteJobVerdict` (shared, used by the runner in `finish()` and re-applied by the server in `applySuiteJobResult`) has this rule:

  ```ts
  // the scope selected no end-to-end area: nothing to run is not an incomplete run
  if (c.total === 0 && summary.scopeReport && summary.scopeReport.ran.length === 0 && summary.batches.length === 0)
    return 'passed';
  ```

  `planRegression` leaves out a selected hosted/desktop area whose probe failed (`excluded: {reason:'not_available', selected:true}`), so it is not in `ran`. If every selected area is like that, `ran` is empty, no batch runs, and the job is **passed**. That is the bug.
- Docker is a different case. Docker areas stay in the plan and run as `not_run` batches. With only Docker unavailable, the verdict is already `incomplete` (`c.passed === 0`), but the job `reason` is still null.
- The job `reason` comes from the runner's `finish(status, {reason})`. Today it is only set for "no suite" and timeouts. The server stores `r.reason` as is.

### Design

1. **packages/shared/src/testing/suite-job.ts**: add one exported helper and use it in `suiteJobVerdict`. It needs a value import of `REGRESSION_PART_LABEL` from `../runs/regression-scope.ts`; that file already imports the schemas from there, so this adds no cycle.

   ```ts
   /**
    * Nothing could run: the scope selected parts, and every one of them was unavailable on the computer (its probe failed,
    * or no Docker). Returns the job reason naming those parts, or null when something ran or nothing was selected.
    */
   export function nothingCouldRunReason(
     summary: Pick<SuiteJobSummary, 'status' | 'counts' | 'batches'> & {
       docker?: { available: boolean };
       scopeReport?: SuiteJobSummary['scopeReport'];
     },
   ): string | null {
     const r = summary.scopeReport;
     if (!r || summary.status !== 'done') return null;
     const c = summary.counts;
     if (c.passed + c.failed + c.timedOut + c.skipped > 0) return null;           // a test really ran
     // the only batches are Docker batches skipped for lack of Docker
     if (!summary.batches.every((b) => b.runsIn === 'docker' && b.status === 'not_run')) return null;
     if (summary.batches.length > 0 && summary.docker?.available !== false) return null;
     const parts = r.excluded
       .filter((x) => x.selected && x.reason === 'not_available')
       .map((x) => `${REGRESSION_PART_LABEL[x.part]}${x.name ? ` "${x.name}"` : ''}${x.detail ? ` (${x.detail})` : ''}`);
     if (!parts.length) return null;                                                  // nothing was selected: not this case
     return `nothing could run: every selected part was unavailable: ${parts.join('; ')}`.slice(0, 500);
   }
   ```

   In `suiteJobVerdict`, put the check **before** the "selected no end-to-end area" `passed` rule:

   ```ts
   if (c.failed > 0 || c.timedOut > 0) return 'failed';
   if (nothingCouldRunReason(summary)) return 'incomplete';
   // the scope selected no end-to-end area ...  (unchanged)
   ```

   The parameter type already carries `docker` and `scopeReport`, so the signature does not change.

2. **apps/runner/src/checks/suite-jobs.ts** `finish()`: set the reason.

   ```ts
   reason: extra?.reason ? mask(extra.reason).slice(0, 500)
         : (() => { const n = nothingCouldRunReason(base); return n ? mask(n).slice(0, 500) : null; })(),
   ```

   (Or compute `const nothing = nothingCouldRunReason(base)` next to `verdict`.) The verdict follows from `suiteJobVerdict` without other changes.

3. **apps/server/src/commands/suite-jobs.ts** `applySuiteJobResult`: the server already re-computes the verdict with `suiteJobVerdict`, so a runner without this fix still ends `incomplete`. Also fill in the reason for those runners:

   ```ts
   const nothing = r.status === 'done' && summary ? nothingCouldRunReason({ status: 'done', counts: summary.counts, batches: summary.batches, docker: summary.docker, scopeReport: summary.scopeReport }) : null;
   ... reason: r.reason ?? nothing,
   ```

   Keep `appendFinished`'s `.slice(0, 500)`.

### What does not change

- A job where at least one test ran (passed, failed, timed out or skipped): the helper returns null and every later rule is unchanged.
- A scope that selected nothing at all (no `selected: true` exclusion): it is still `passed`. The existing shared test `regression-scope.test.ts:150` must stay green. That behaviour is outside R1.
- Build failure, listing failure, cancel and timeout produce sandbox batches or a non-`done` status, so they never match.

### Tests (fail before, pass after)

- `packages/shared/test/regression-scope.test.ts` (or a new `suite-job-verdict.test.ts`):
  - Hosted selected and unavailable, e2e off: `planRegression(sc({ e2e:false, docker:false, hosted:true }), catalog, {areas:{'hosted-x':{ok:false,detail:'curl not installed'}}, docker:{ok:true}})` gives `ran: []`. Then `suiteJobVerdict({status:'done', counts:zero, batches:[], scopeReport})` is `'incomplete'` (it is `'passed'` today), and `nothingCouldRunReason` matches `/nothing could run/` and `/hosted-x/`.
  - Regression: one batch that ran with passing tests gives `passed`; one with a failed test gives `failed`; selecting nothing still gives `passed`.
- `apps/server/test/suite-jobs.test.ts`: follow the "reads the verdict itself" case (line 101). Send a `suite.run` result whose summary has `verdict:'passed'`, `ran:[]`, no batches and an excluded hosted `not_available selected` row, with `reason: null`. The stored job verdict must be `incomplete`, and its reason must contain "nothing could run" and the area name.
- `apps/runner/test/suite-jobs.test.ts`: if the test fakes there make it cheap (an injectable `probe` dep exists: `deps.probe`), run a job with `scope.hosted:true, e2e:false` and a probe that reports the hosted area unavailable. Assert `result.summary.verdict === 'incomplete'` and that `result.reason` names the area. Optional if the shared and server tests already cover it.

---

## R2. The health probe does not follow redirects

### Findings

`checkHealth(url, doFetch)` calls `doFetch(url, { signal })`, and the default `fetch` follows redirects. I checked on the workstation's Node 22.23:

```
default 200 true (redirected)      <- the probe calls this healthy today
manual  302 false http://127.0.0.1:<port>/ok
```

Node's fetch with `redirect: 'manual'` returns the real 3xx response (type `basic`, not opaque) with its `Location` header. A redirect to a non-loopback host would also bypass the probe's "health URL must be loopback" rule today, so the fix also closes that hole.

### Design (apps/runner/src/checks/regression-scope.ts only)

```ts
export interface ProbeDeps {
  onPath?: (name: string) => boolean;
  fetchFn?: (
    url: string,
    init: { signal: AbortSignal; redirect: 'manual' },
  ) => Promise<{ ok: boolean; status: number; headers?: { get(name: string): string | null }; body?: { cancel(): Promise<void> } | null }>;
}
...
const r = await doFetch(url, { signal: ctl.signal, redirect: 'manual' });
void r.body?.cancel().catch(() => {});           // free the socket; not needed for the verdict
if (r.status >= 300 && r.status < 400) {
  const to = r.headers?.get('location');
  return { ok: false, detail: `${url} answered ${r.status} (redirect to ${to ?? 'no Location'}); redirects are not followed`.slice(0, 300) };
}
return r.status >= 200 && r.status < 300 ? { ok: true } : { ok: false, detail: `${url} answered ${r.status}`.slice(0, 300) };
```

- Use an explicit `status` 2xx check, not just `r.ok`. A stub could return `ok: true` with a 3xx; explicit is clearer.
- Cut every detail to **300**. `RegressionExclusionSchema.detail` is `.max(300)`, and `planRegression` runs `RegressionScopeReportSchema.parse`, which throws on a longer detail. A long `Location` must not crash the plan.
- The existing stubs (`async () => ({ ok: true, status: 200 })`) keep type-checking because `headers` and `body` are optional.
- **Do not touch** `apps/runner/src/delivery/exec.ts` (`DeployExecutor.checkHealth`) or `packages/shared/src/delivery/setup-compile.ts` (`healthUrlCheck`). Those are the deploy checks and are out of scope.

### Tests (apps/runner/test/regression-scope.test.ts)

- Real loopback server: start `http.createServer` on `127.0.0.1:0`, where `/h` answers `302 Location: http://127.0.0.1:<port>/ok` and `/ok` answers 200. Call `probeAvailability([area({ healthUrl: '<base>/h' })], null)` with **no** `fetchFn`, so the real fetch runs. Expect `ok: false` and a detail matching `/302/` and the `/ok` target. Today this is `{ ok: true }`. Repeat for 301, 307 and 308; a parametrised `it.each` is fine. Close the server in `afterAll`. This works in the sandbox because the server and client are in the same process.
- The same server's `/ok` probed directly gives `{ ok: true }`.
- Stub test: a `fetchFn` that records `init` shows that `init.redirect === 'manual'`.
- The existing cases (503, refused, non-loopback) stay green.

---

## R3. Catalog values are cut to their limits

### Findings

- The limits are the `.max()` values in `RegressionCatalogAreaSchema` and `RegressionCatalogSchema`:
  - name, teardownOf and each dependency: 120
  - dependencies: 50 per area
  - requires: 10 entries of 60 characters
  - healthUrl: 300
  - areas: 500
  - warnings: 20 entries of 300 characters
  - commit: 64; listedAt: 40

  The producer and the validator share no constant.
- `catalogFromListing` copies these fields from the listing without limits. `RegressionProjectMetaSchema.requires` has `.max(10)` entries but no length limit, and its `healthUrl` has no length limit. Today the runner pre-caps only `projects` (500) and test titles. So `dependencies > 50`, a `requires` entry over 60 characters or a `healthUrl` over 300 characters produce a catalog that `RegressionCatalogSchema` rejects. On the server, `SuiteJobResultSchema.safeParse` then fails, and **the whole result is lost**: the job ends `not_run/incomplete` with "the workstation's answer could not be read".
- The card names `validateRegressionScope`, but that function checks the *scope* against catalogs. The catalog itself is validated by **`RegressionCatalogSchema`**, both directly and inside `SuiteJobSummarySchema.catalog` and the `RegressionCatalogListed` event. The tests must use the schema.

### Design (packages/shared/src/runs/regression-scope.ts)

1. Move the existing literal limits into one exported constant, and use it in both schemas. The values stay the same, so validation does not change.

   ```ts
   /** The limits of a listed catalog: the schema checks them, `catalogFromListing` cuts to them. */
   export const REGRESSION_CATALOG_LIMITS = {
     name: 120, dependencies: 50, requires: 10, require: 60, healthUrl: 300,
     areas: 500, warnings: 20, warning: 300, commit: 64, listedAt: 40,
   } as const;
   const L = REGRESSION_CATALOG_LIMITS;
   // RegressionCatalogAreaSchema: name: z.string().max(L.name), dependencies: z.array(z.string().max(L.name)).max(L.dependencies) ...
   ```

   Leave the scope and report schemas (`e2eAreasOff`, `ran`, `excluded`, ...) alone. The card does not ask for them.

2. In `catalogFromListing`, apply the limits (`const cut = (s: string, n: number) => s.slice(0, n)`):
   - `listing.projects.slice(0, L.areas)`. If more were listed, add a warning: `"${n} projects listed; only the first ${L.areas} are kept"`.
   - `name: cut(p.name, L.name)`, `teardownOf: cut(..., L.name)`.
   - `dependencies: (p.dependencies ?? []).slice(0, L.dependencies).map((d) => cut(d, L.name))`.
   - `requires: meta.requires.slice(0, L.requires).map((r) => cut(r, L.require))`.
   - `healthUrl`: cut to `L.healthUrl`, and add a warning that it was cut. Cutting a URL changes it. The probe then checks the cut URL, which in practice fails, so the area counts as unavailable and is reported. That is the safe direction, and the warning explains it.
   - The invalid-metadata warning text is cut to `L.warning`. `warnings.slice(0, L.warnings)` already exists; keep it.
   - `commit: cut(opts.commit, L.commit)`, `listedAt: cut(opts.listedAt, L.listedAt)`.

   **Order matters for an in-limit listing:** do not sort, dedupe or reshape anything. An in-limit input must give exactly today's output. The existing tests already check this indirectly; add an explicit `toEqual` check.

3. A related crash on the same path, in `planRegression`. For a part that is off, the detail ``${names.length} areas: ${names.slice(0, 8).join(', ')}...`` can go past the report's `detail` limit of 300 (8 names of 40 or more characters). `RegressionScopeReportSchema.parse` then throws inside the runner, and the job fails on a verbose suite. Hosted and desktop are off by default, so this triggers easily. Add `.slice(0, 300)` to that detail. It is a one-word change with the same aim as R3 (a verbose suite must not break the job). Test it with the R3 test.

### Known limit, not fixed here

A Playwright project name over 120 characters is also limited elsewhere: batch `targets`, `SuiteTestResult.project` and the progress payload all have `max(120)`. Cutting the name in the catalog keeps the catalog valid. That project would then not match the listing in `planSuiteBatches`, so it would not get a batch. Supporting such names end to end is a separate change. I am filing it as a backlog suggestion; this card does not fix it.

### Tests (packages/shared/test/regression-scope.test.ts)

- Over-limit listing: a 200-character project name, 60 dependencies, `requires: ['x'.repeat(80)]`, a `healthUrl` of 400 characters, 520 projects, and 25 projects with invalid metadata (for the warnings). Expect:
  - `RegressionCatalogSchema.safeParse(c).success === true`. It is false today.
  - Every name is at most 120 characters, `areas.length <= 500`, `dependencies.length <= 50`, `warnings.length <= 20` and each warning is at most 300 characters.
  - `SuiteJobSummarySchema.parse({ ...base, catalog: c })` succeeds.
  - `validateRegressionScope(sc({ e2eAreasOff: [c.areas[0].name] }), REGRESSION_SCOPE_DEFAULT, [c])` gives `[]`.
- In-limit listing: `catalogFromListing(listing, opts)` deep-equals a hand-written expected catalog (the existing `listing` fixture).
- `planRegression(sc({ hosted: false }), catalogWith9LongHostedNames, okAv)` does not throw.

---

## R4. The panel is in sync after a save

### Findings

- `PUT /api/projects/:id/regression-scope` (`apps/server/src/routes/projects.ts:529`) already returns `getProjectDetail(...)`, the full `ProjectDetailResponse` with the **stored, normalised** `project.regressionScope`. `setRegressionScope` normalises with `normalizeRegressionScope`: it dedupes case-insensitively and **sorts** `e2eAreasOff`.
- `useSetRegressionScope` ignores the response and only invalidates `['project', id]` and `['projects']`.
- The panel:
  - `const [scope, setScope] = useState(stored)` is set only on mount.
  - `changed = JSON.stringify(scope) !== JSON.stringify(stored)`.
  - `onSuccess: () => undefined`.

  Example: untick `billing`, then `auth`. The local list is `['billing','auth']`, and the server stores `['auth','billing']`. After the refetch, `stored` differs from `scope` as JSON, so the Save button stays enabled and the panel keeps the local order (and any duplicate case variants). After a reload it shows the sorted values. That is the "not in sync" the card describes.

### Design

1. **apps/web/src/api/queries/projects.ts** `useSetRegressionScope`:

   ```ts
   mutationFn: (scope: RegressionScope) => put<ProjectDetailResponse>(`/projects/${id}/regression-scope`, { scope }),
   onSuccess: (detail) => {
     if (detail?.project) qc.setQueryData(['project', id], detail);   // the panel's `stored` is the server's value at once
     qc.invalidateQueries({ queryKey: ['project', id] });
     qc.invalidateQueries({ queryKey: ['projects'] });
   },
   ```

   Check that the `['project', id]` query (`useProject`, line ~93) holds a `ProjectDetailResponse`. It does: `get<ProjectDetailResponse>(...)`. Do not parse the response with `ProjectDetailResponseSchema` in the mutation; the other mutations do not either.

2. **apps/web/src/components/RegressionScopePanel.tsx**:

   ```ts
   const changed = !sameRegressionScope(scope, stored);     // was a raw JSON compare
   ...
   onClick={() =>
     save.mutate(scope, {
       onSuccess: (detail) =>
         setScope(detail?.project ? (detail.project.regressionScope ?? REGRESSION_SCOPE_DEFAULT) : normalizeRegressionScope(scope)),
     })
   }
   ```

   - On success the local state becomes exactly the server's stored scope, normalisation included, so `changed` is false.
   - A null `regressionScope` means the defaults. The server leaves it null when the saved scope equals the stored defaults.
   - On failure nothing resets: the edits stay, and `<ErrorBox error={save.error} />` already shows the error. Do not add `onError` handling that clears anything.
   - The fallback `normalizeRegressionScope(scope)` covers a response without `project`. The existing test mocks `json({})`, and an old server could do the same.
   - `sameRegressionScope` and `normalizeRegressionScope` are already exported from `@aom/shared`.
3. `ProjectSettings.tsx` needs no change. A reload re-creates the panel from the fetched project, so it shows the same values.

### Tests (apps/web/src/test/regression-scope-panel.test.tsx)

- **Saving shows the server's value and clears dirty:** untick `billing` then `auth`. Mock the PUT to answer `json({ project: { ...project(), regressionScope: { ...REGRESSION_SCOPE_DEFAULT, e2eAreasOff: ['auth', 'billing'] } }, regressionCatalogs: [catalog] })` and make the other calls answer `json({})`. Click save. Then wait until `scope-save` is disabled (it stays enabled today) and `scope-area-auth` and `scope-area-billing` are unchecked.
  - For a stricter normalisation check, render with a stored `e2eAreasOff: ['Billing']` and have the server return `['billing']` with a different case.
- **A failed save keeps the edits and shows the error:** the PUT answers `new Response(JSON.stringify({ error: { code: 'unknown_area', message: 'unknown area "x"' } }), { status: 422 })`. Use whatever shape `client.ts` turns into an `ApiError`; check `ErrorBox`. The area stays unchecked, `scope-save` stays enabled, and the error text is on screen.
- The existing "sends it in e2eAreasOff" test must stay green (its `json({})` answer takes the fallback path).

---

## R5. QA-open events when a review stage leads to manual QA

### Findings

There are four ways a card gets into QA today:

| Path | Who opens QA | Status |
|---|---|---|
| Finalize → `qa_steps`/`manual_qa` (built-in) | `applyFinalizeResult` (`finalize.ts:1040-1083`) appends `qaOpenEvents` with `CardFinalized` | OK, once |
| Finalize → custom `human` step with `purpose: 'qa'` | the reactor `sweepSubworkflows` → `enterHumanStep` (`approval.ts:264-275`). It is idempotent: it returns early when `qa.state` is `open` or `steps` | OK, once |
| `qa_steps` → `steps` → `manual_qa` | QA was opened at Finalize. `QaStepsPosted` sets `state='open'`, so `enterHumanStep` returns early | OK, once |
| **Finalize → "Review on GitHub" (`server`/`pr_review`) → QA** | `prReviewStagePass.complete()` appends only `StageCompleted` and a message | **broken** |

The broken path has two defects:

1. **Wrong target.** `complete()` resolves the outcome with `workflowView(card)`. That view sets `manualQa`/`qaAgent` only when `card.qa` exists, and Finalize did not open QA because the next stage was the review. So `when: manualQa` and `when: qaAgent` are false, `skipInactive` skips `qa_steps` and `manual_qa`, and **the card goes straight to `done`**. `finalizeNext` works around the same thing with the derived flags (`manualQaApplies`, `qaAgentAvailable`); the review stage does not.
2. **No events.** Even with an unguarded QA target:
   - Into **`qa_steps`** (an agent stage), nothing opens QA. Then `QaStepsPosted` writes `qa = {steps, state:'open'}` with **no assignee and no desk item**, and on the move to `manual_qa`, `enterHumanStep` sees `state 'open'` and returns. Nobody is ever asked.
   - Into **`manual_qa`** directly, the reactor's `enterHumanStep` opens QA later, with the custom-step text "waits at ...". It works only because a custom workflow (the only kind that has a `pr_review` stage; `pr_review_not_after_finalize` requires one after Finalize) makes the reactor scan.

`manual-action.ts` (`manualReviewAction`) only decides which manual PR-review action is allowed. It never moves a card between stages, so it needs no change. The board's agent Review stage (`review` → `approve`) leads to test/docs/finalize, never to QA, in every built-in. GWP-481 (shifts.ts review verdicts) does not overlap.

### Design

1. **apps/server/src/commands/qa-flow.ts**: take the derived flags out of `finalizeNext` so both callers use them. This is a pure move with the same behaviour.

   ```ts
   /** The derived QA flags of the workflow view, as Finalize decides them. */
   export async function qaFlags(db: Queryable, card: Row): Promise<{ manualQa: boolean; qaAgent: boolean }> {
     const applies = await manualQaApplies(db, card);
     return { manualQa: applies, qaAgent: applies && (await qaAgentAvailable(db, card)) };
   }
   // finalizeNext: const view = { ...workflowView(card), ...(await qaFlags(db, card)) };
   ```

2. **apps/server/src/commands/qa.ts**: add one helper next to `qaOpenEvents`. It uses the module's private `nameOf`.

   ```ts
   /**
    * A server stage (Review on GitHub) routes a card into a built-in QA stage: QA opens as it does after Finalize.
    * A custom `human` QA step is opened by `enterHumanStep` (the reactor). Already open: nothing (once per entry).
    * Nobody to test it: the card is done, as after Finalize.
    */
   export async function qaEntryEvents(db: Queryable, card: Row, toStage: string): Promise<{ toStage: string; events: AppendInput[] }> {
     if (toStage !== QA_STEPS_STAGE && toStage !== QA_STAGE) return { toStage, events: [] };
     const qa = card.qa as { state?: string } | null;
     if (qa && (qa.state === 'open' || qa.state === 'steps')) return { toStage, events: [] };
     const assignee = await qaAssignee(db, card);
     if (!assignee) return { toStage: 'done', events: [] };
     return { toStage, events: qaOpenEvents(card, assignee, toStage, await nameOf(db, assignee.userId)) };
   }
   ```

   Import `qaAssignee` from `./qa-flow.ts`, which `qa.ts` already imports.

3. **apps/server/src/review/workflow-stage.ts** `complete()`:

   ```ts
   const resolved = resolveOutcome(wf.definition, { ...workflowView(card), ...(await qaFlags(tx, card)) }, stage.id, outcome).toStage;
   const qa = await qaEntryEvents(tx, card, resolved);
   await ctx.store.append([
     { streamId: streamId.card(card.id), event: { type: 'StageCompleted', payload: { cardId: card.id, fromStage: stage.id, toStage: qa.toStage, outcome } }, actor: SYSTEM_ACTOR, scope },
     cardMessage(card, { kind: 'system' }, 'system', text),
     ...qa.events,
   ], { tx });
   ```

   The order mirrors Finalize: the stage event first, then the QA events. Everything runs in the same transaction under the card's `FOR UPDATE` lock.

### Why each path emits exactly once

- **Review → `qa_steps`/`manual_qa`**: the review pass emits once. The card then leaves the `server` stage, so the pass never sees it again. The reactor then handles the `StageCompleted`:
  - at `qa_steps`, an agent stage, `enterHumanStep` returns false;
  - at `manual_qa`, `qa.state` is already `open`, so it returns false.
- **Review → custom `human` QA step** (another stage id): no events in the review pass; the reactor opens it once, as today.
- **Finalize paths**: unchanged. `qaFlags` is a pure move inside `finalizeNext`.
- **Human step path**: `approval.ts` is unchanged.
- **A card coming back after a QA send-back**: its `qa.state` is `sent_back`, so the review pass re-opens QA with a fresh desk item, as Finalize does on the second round.

### Tests (apps/server, DB-backed like the existing files)

- `apps/server/test/pr-review-workflow-stage.test.ts`: add a workflow variant whose `github_review` `posted` outcome goes to `qa_steps`, with `manual_qa` reached after it, as in the built-in `code` stages. The project has `manual_qa` on and the card has an `owner_user_id` that is an active member. Link a `posted` request, then run `prReviewStagePass(ctx)`. Expect:
  - `cards.stage = 'qa_steps'`. Today it is `done`, so this fails before the fix.
  - Exactly one `QaOpened` for the card, with `assigneeUserId` = the owner and `toStage` `qa_steps`.
  - Exactly one `QuestionRaised` with subkind `manualQa` addressed to them.

  Then run `sweepSubworkflows(ctx)`, which is the reactor. There must still be one `QaOpened`.

  A second case: no tester or BA hired, so `qaAgent` is false and the card goes to `manual_qa` with one `QaOpened` (`toStage: 'manual_qa'`). After the reactor runs, there is still one.
- `apps/server/test/manual-qa.test.ts` (finalize path) and `apps/server/test/approval-step.test.ts` (custom QA human step): add a count assertion, `SELECT count(*) FROM events WHERE type='QaOpened' AND payload->>'cardId'=$1` = 1, after the entry **and** after one extra `sweepSubworkflows` or `enterHumanStep` call. This guards against double events.

---

## Options considered

- **R1, a new `not_run` verdict.** Rejected: the card says to use the existing outcome, and a new enum value would need changes in the web, the brief schema and `suitePassProblem`. `incomplete` already blocks `aom test pass` (`suitePassProblem`), and it lets `aom test fail` through with no failed test to name.
- **R1, only on the server.** Rejected: the runner's own summary `verdict` would still say `passed`, and the runner writes it into `summary.json`, which the tester reads. A shared helper keeps the runner and server in step, and the server re-check also covers older runners.
- **R2, follow the redirect but check the final host.** Rejected: the card says a 3xx is not healthy.
- **R3, drop the over-limit entries instead of cutting them.** Rejected: the card says to cut. For `healthUrl`, the cut-plus-warning choice and its trade-off are described above.
- **R4, `useEffect` syncing `scope` from the `stored` prop.** Rejected: it would overwrite unsaved edits when a background refetch lands. Setting the local state from the mutation result touches only the success path.
- **R5, emit in `enterHumanStep` for the built-in `manual_qa` too.** Rejected: that does not fix `qa_steps` (an agent stage), and the reactor is asynchronous and skipped when no custom human step exists. Emitting in the transaction that moves the card is what Finalize does.

## Acceptance criteria → design

| Criterion | Design | Test |
|---|---|---|
| All parts unavailable: not passed, `incomplete`, reason names the parts | R1 `nothingCouldRunReason` in `suiteJobVerdict`, runner `finish()`, server fallback | shared verdict test; server suite-jobs test |
| A part ran: verdict unchanged | the helper returns null once any test ran | shared regression cases (pass, fail) |
| No redirect following; 301/302/307/308 unavailable with status and Location | R2 `redirect:'manual'` and the 3xx branch | runner loopback-server test, `it.each` over the four codes |
| Direct 2xx healthy; deploy checks unchanged | explicit 2xx; `exec.ts` and `setup-compile.ts` untouched | runner direct-200 test; the diff shows neither deploy file |
| Over-limit catalog cut and capped, and valid | R3 `REGRESSION_CATALOG_LIMITS` and cuts in `catalogFromListing` | shared `RegressionCatalogSchema.safeParse` test |
| In-limit catalog unchanged | no reshaping | shared deep-equal test |
| Successful save shows the server value, dirty cleared, reload the same | R4 `setScope(detail.project.regressionScope)`, `setQueryData`, `sameRegressionScope` | web test with a normalised response |
| Failed save keeps edits and shows the error | no reset on error; `ErrorBox` | web 422 test |
| Review → QA emits once; finalize and human step still once | R5 `qaFlags`, `qaEntryEvents` in `prReviewStagePass` | server pr-review-workflow-stage, manual-qa and approval-step count assertions |
| Each fix has a test that fails before | as above | see each section |
| Typecheck, lint, unit tests | no new deps; shared types widened compatibly (`ProbeDeps` optional fields, new exports only) | `pnpm -r typecheck`, `lint`, per-package unit runs |

## Risks and traps

- **R1 keeps the "selected nothing → passed" rule.** Do not remove it; the existing test asserts it.
- **R1 Docker case:** the verdict was already `incomplete`. It now also gets a reason. That is intended, and the job verdict does not change.
- **R2:** cut the detail to 300, or a long Location will throw in `planRegression`. Keep the loopback check before the fetch.
- **R3:** the constants must keep exactly today's numbers. Changing a limit is a validation change, which the card forbids.
- **R4:** the existing test mocks every fetch with `json({})`, so keep the fallback for a response without `project`.
- **R5:** use `QA_STEPS_STAGE` and `QA_STAGE` (built-in ids) only. Do not emit for custom human QA steps, because the reactor already does. Do not change `finalize.ts` beyond the `qaFlags` extraction in `qa-flow.ts`. `nameOf` in `qa.ts` is module-private: put the helper in `qa.ts`, or export `nameOf`.
- **Server tests are DB-backed** (`test/helpers/db.ts`). Run them per file, as the repository already does for the server suite. GWP-474 notes red runner and server tests on `development`: compare any failure against the base commit `fbadafd62` before counting it.
- **E2E:** no spec change is needed.
