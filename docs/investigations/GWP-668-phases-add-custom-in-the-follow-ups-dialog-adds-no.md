# GWP-668: "Add custom" in the follow-ups dialog adds no item (phases.spec.ts AC3)

Base: `c74b4403d` (origin `development`). Scope: `e2e/tests/phases.spec.ts` AC3, `apps/web` follow-ups editor.

## Question

AC3 of `e2e/tests/phases.spec.ts` stopped once after 120 s, on the branch of GWP-592, at the point where "Add custom"
in the "Edit follow-ups" dialog should have added a third item. Is the product losing the click or the new item
(cause a), or is the test wrong (cause b)? Fix whichever it is, without weakening AC3.

## Findings

### 1. AC3 runs a wait of up to 240 s inside a test budget of 120 s (test cause, most likely)

- `e2e/playwright.config.ts:35` sets `timeout: 120_000` for every test. `phases.spec.ts` has no `test.setTimeout`.
- AC3 starts with `phaseWhen('PHS-P1', 'waiting for approval', …, 240_000)`: it waits for the mock agents to build,
  review, test and merge PHS-1 and PHS-2 and for the BA report. That wait and all the UI steps after it (open the
  Desk, open the item, 6 expects, a full-page screenshot, the dialog, save, approve) share the one 120 s budget.
- So the moment the test dies depends on how long the two cards take to merge, not on the dialog. When the phase
  takes, say, 105 to 115 s, the test timeout fires during whatever UI step is running at 120 s. The failure screenshot
  then shows the open dialog with two items, which reads as "Add custom added no item".
- GWP-592 ("Merge check 2/5: merge queue before finalize, batching and fault finding") changes the server's finalize
  path. It does not touch `apps/web`, but a merge queue before finalize makes "both cards merged" later. That fits a
  failure seen once and only on that branch.
- `waitFor` (`e2e/support/db.ts:28`) is a plain polling loop, so a too-long inner wait never fails with its own clear
  message ("timed out waiting for PHS-P1 waiting for approval; last: …"). It is cut off by the generic test timeout
  instead, at a later and unrelated step.
- AC3 also has no readiness check between opening the dialog and clicking "Add custom", and no check that the third
  row exists before it fills "Instruction". Playwright's auto-wait makes this mostly safe, but when something does go
  wrong the failure lands on `fill` or on the final `followup-3` expect, not on the step that broke.

The same "inner wait longer than the test" pattern exists in AC4 (240 s + 120 s). GWP-656 (same group) is already
changing AC4 to AC7. This card fixes AC3 only.

### 2. The product keeps the edits across a background refresh (product cause not found)

Code read, base `c74b4403d`:

- `PhaseDeskItem` (`apps/web/src/components/PhaseDeskItem.tsx`) keeps `editOpen` and `draft` in local state. The dialog
  shows `draft ?? specs`. "Edit follow-ups" sets `draft = null`. The first edit (`add`, `set`, `move`, remove) calls
  `onChange(setDraft)`, and from then on the dialog shows only the draft. A refetch gives the component a new `item`
  prop, which only changes `specs`, never `draft`. Nothing else calls `setDraft(null)` or `setEditOpen(false)` except
  Cancel, the dialog close and a successful save.
- A Desk refetch does not remount the item. `Desk.tsx` renders `DeskItemView → DeskItem → PhaseDeskItem` without keys
  (`Desk.tsx:1029` has no `key`), at a fixed place in the item pane. Even when the selected item changes, React reuses
  the same `PhaseDeskItem` instance.
- The "phase done" item is not re-issued during AC3. `phaseReportEvents` runs only while the phase is `reporting`
  (`ba-tasks.ts:155`, `:530`), or from `setPhaseFollowups` when the list goes from empty to non-empty or back. Neither
  happens while AC3's dialog is open.
- Live updates (`ws/socket.ts`) only invalidate queries, and `useSetPhaseFollowups` invalidates
  `phases/phase/board/card/desk` on success. `invalidateQueries` keeps the cached data during the refetch, so the Desk
  never falls back to its skeleton.
- `FollowupEditor.add('custom')` does not depend on targets, environments or availability. It always appends
  `{ kind: 'custom', instruction: '', note: '' }`.
- The other users share the same "draft is null until the first edit" pattern and are safe for the same reason:
  `Phase.tsx` `Followups` (`draft ?? server`) and `PhasesPanel.tsx` `FollowupDefaultsPanel` (`draft ?? …`).
  `NewPhaseDialog` holds plain local state.

One product weakness exists, but it is not this failure. The Desk hides the whole item pane while the open-items query
is in the error state (`Desk.tsx`: the grid renders only when `open.isSuccess`). A refetch that fails with a 4xx (no
retry, `main.tsx:33`), or fails three times with a 5xx, unmounts `PhaseDeskItem`. That closes the dialog and drops the
draft. During AC3 this needs a failing `/api/desk`, which the trace would show as an error box. It is not in scope
here; it is offered as a backlog suggestion.

### 3. Reproduction runs

The ten runs need a browser and the full stack (server, database, mock runner). The design stage does not run E2E
suites, so the runs are part of the Test stage (see "Plan for the ten runs"). The cause above comes from reading the
code. The tester confirms it and records the evidence on the card.

## Options

| | What | Respects "no longer timeouts" | Fixes the cause |
|---|---|---|---|
| T1 | `test.setTimeout(300_000)` on AC3 | no (the card forbids it as the fix) | yes |
| T2 | Split AC3 into two serial tests: (AC3a) wait for the phase and check the merge commits in the database; (AC3b) the Desk and dialog steps. The inner wait is set to fit the default budget (110 s), so a slow phase fails with its own message. Add readiness checks in AC3b. | yes (no timeout is raised; the inner wait gets shorter) | yes: the UI steps get their own 120 s, and a slow phase is reported as a slow phase |
| T3 | Readiness checks only | yes | no: the budget is still shared |
| P1 | Product change (keep the draft in a store, or keep the Desk pane mounted on error) | n/a | no evidence that the product causes this |

## Recommendation

T2, plus a web test that pins the product guarantee. No product code change.

### Design

**A. `e2e/tests/phases.spec.ts` (tester; recorded with `aom e2e-change`)**

1. Split the current AC3 into two tests, in the same order (the file is `mode: 'serial'`):
   - `AC3: both cards finish and the BA reports the phase with the merge commits`: the `phaseWhen(… 'waiting for
     approval' …)` and the `merges` query with its two expects. Change the wait from `240_000` to `110_000`, so it
     fails with its own message inside the default 120 s budget (shorter, not longer). Keep `merges` for the next
     test in a `let` at file level, the way the spec keeps `workstationId` and `localTargetId`.
   - `AC3: the manager adds a custom item on the desk and approves`: everything from `page.goto('/desk')` to the end,
     unchanged, plus the readiness checks below.
2. Readiness checks in the second test. Each is an `expect` on a real state, with no sleeps and no new timeouts:
   ```ts
   await item.getByTestId('phase-edit-followups').click();
   const dialog = page.getByTestId('edit-followups-dialog');
   await expect(dialog).toBeVisible();
   await expect(dialog.getByTestId('followup-2')).toBeVisible();
   await expect(dialog.getByTestId('followup-3')).toHaveCount(0);
   await dialog.getByTestId('add-custom').click();
   await expect(dialog.getByTestId('followup-3')).toBeVisible();        // the third item appears
   await dialog.getByTestId('followup-3').getByLabel('Instruction').fill('[ba] Write the release notes');
   await expect(dialog.getByTestId('save-followups')).toBeEnabled();
   await dialog.getByTestId('save-followups').click();
   await expect(dialog).toHaveCount(0);
   await expect(item.getByTestId('followup-3')).toContainText('[ba] Write the release notes');
   ```
   Every existing assertion stays: the merge commits, the "Phase done" kind, follow-ups 1 and 2, the dialog closing,
   `followup-3` on the item, the approve, and `running_followups`. Nothing is skipped and nothing is retried.
3. Optional and cheap, so future runs carry their own evidence: in the first test,
   `test.info().annotations.push({ type: 'phase-wait-ms', description: String(ms) })` with the time the phase wait
   took. It shows in `results.json`.
4. Do not touch AC4 to AC7 (GWP-656 changes them). If GWP-656 has merged first, merge `development` and keep both
   changes. The hunks do not overlap (GWP-656 edits near line 122 and in AC4/AC5/AC7).

**B. `apps/web/src/test/phases.test.tsx` (builder): one new test in `describe('PhaseDeskItem')`**

`it('keeps a new custom item and its text when the desk refreshes while the dialog is open; cancel discards, save sends the edited list')`:

```tsx
const user = userEvent.setup();
const { rerender } = setup(deskItem({}));
await user.click(screen.getByTestId('phase-edit-followups'));
const dialog = await screen.findByTestId('edit-followups-dialog');
await user.click(within(dialog).getByTestId('add-custom'));
await user.type(within(dialog).getByLabelText('Instruction'), '[ba] Write the release notes');
// a background refresh: a new item object whose server list does not have the new item (and has changed)
const refreshed = deskItem({ phase: block({ followups: [block().followups[0]!] }) });
rerender(<QueryClientProvider …><MemoryRouter><PhaseDeskItem item={refreshed} /></MemoryRouter></QueryClientProvider>);
expect(within(dialog).getByTestId('followup-3')).toBeInTheDocument();
expect(within(dialog).getByLabelText('Instruction')).toHaveValue('[ba] Write the release notes');
// save sends the edited list
await user.click(within(dialog).getByTestId('save-followups'));
await waitFor(() => expect(bodyOf('PUT', '/followups').followups).toHaveLength(3));
expect(bodyOf('PUT', '/followups').followups[2]).toMatchObject({ kind: 'custom', instruction: '[ba] Write the release notes' });
```

Plus a second case, or a second half after a fresh `setup`: Add custom, type, Cancel, open the dialog again. The
dialog shows the server list (2 items, no "Instruction" field) and no `PUT` was sent.

Notes for the builder:
- `renderWith` creates its own `QueryClient` and returns RTL's `render` result. To `rerender` with the same client,
  either let `renderWith` take an optional client, or add a small wrapper that returns `rerender` re-wrapped. Keep the
  existing helpers' behaviour for the other tests.
- `setup`'s fetch mock answers `json({})` for anything that is not `/deploy-targets`. The `PUT` then resolves and
  `onSuccess` closes the dialog. That is enough for the assertions above.
- This test passes on today's code. It is a characterization test: it proves the product keeps the edits across a
  refresh, which is the evidence that rules out cause (a). It is not a fix test. If it fails, stop: then the cause
  is in the product, and requirement 3 of the card applies (report back to design).

**C. No product code change.** Constraint check: nothing in `apps/server` or `packages/shared`, and what is saved and
how it is validated stay the same.

### Plan for the ten runs (Test stage)

AC3 cannot run on its own: it needs the setup, AC1 and AC2 of the same serial file, and `--repeat-each` would reuse
the database (project PHS already exists). So "ten runs of AC3" means ten fresh runs of the `phases` project, each
with its own global setup:

1. On `development` (base), before the spec change: run `pnpm -C e2e exec playwright test --project=phases --no-deps`
   ten times in a row. For each run, record pass/fail and AC3's duration, and how long the phase wait took. Without
   the annotation, use the trace: the time from the test start to `page.goto('/desk')`. Keep the trace and screenshot
   of any failure, and note what step was running at the timeout and the network calls around the click (`/api/desk`
   refetches and their status).
2. If all ten pass: run it ten more times with a forced refresh while the dialog is open. Either use
   `page.evaluate` to trigger a `visibilitychange`/focus (the app has `refetchOnWindowFocus`), or slow the CPU with
   CDP `Emulation.setCPUThrottlingRate` at 4. This checks for a refresh race. The web test in B covers the same case
   deterministically.
3. On the card branch, after the spec change: ten fresh runs of `--project=phases --no-deps`, all passing, and the
   whole of `phases.spec.ts` passing once (AC4 to AC7 skip inside an agent session once GWP-656 has merged; outside,
   they run).
4. Write on the card: the table of runs (base and branch), the phase-wait durations, the cause (test budget), and why
   the old test was wrong.

If step 1 shows a failure whose trace shows the dialog closing or the third row vanishing without the test timing
out, the cause is the product. Then stop and send the card back to design with the trace.

## Acceptance criteria mapping

| AC | How it is met |
|---|---|
| Cause stated with the evidence of ten runs | Findings 1 and 2 here; the tester adds the run table (plan steps 1 to 4) on the card |
| If product: keeps the item and text across a refresh | Not the cause. Pinned anyway by web test B (refresh via `rerender` with server data without the new item) |
| If product: new web test fails without the fix | No fix, so there is no failing-before test. B is a characterization test that passes on base and guards the guarantee |
| If test: waits on readiness, still asserts the third item, says why | Design A.1 and A.2: real readiness expects, the third-item assertion kept (twice: in the dialog and on the item), the budget split instead of a raised timeout. The "why" is finding 1 |
| AC3 passes ten times on the branch | Plan step 3 |
| Existing web tests (phases, convert, releases) and the rest of phases.spec.ts pass | Builder runs `pnpm -C apps/web test` (or vitest on `phases.test.tsx`, `convert.test.tsx`, `releases.test.tsx`), typecheck and lint. The tester runs the whole spec once |

## Risks

- If the phase on some branch really needs more than 110 s, the first AC3 test now fails with "timed out waiting for
  PHS-P1 waiting for approval; last: {status…}" instead of in the dialog. That is the intended honest signal. On
  GWP-592's branch it would point at its merge queue making finalize slower, which is for that card to judge. GWP-592's
  branch is not changed here.
- Splitting renames AC3 in reports. Both new titles start with "AC3", so `-g AC3` still selects them.
- The group card GWP-656 edits the same file; there are no overlapping hunks (see A.4).

## Follow-up (suggested to the backlog, not this card)

The Desk unmounts the item pane while the open-items query is in the error state, which drops an open dialog and its
draft. It should keep showing the last good list, with the error box above it.
