# GWP-677: two server tests fail since a cancelled dependency asks for a decision

## Question

Since GWP-613 landed, two server tests fail on `development`:

1. `apps/server/test/desk-levels.test.ts`, "lists every sub-kind the server creates in the table": the new sub-kind
   `dependency_cancelled` has no row in `DESK_SUBKIND_LEVEL`.
2. `apps/server/test/architect.test.ts`, "a card with an open dependency is not investigated until the dependency is
   done": the test cancels the dependency and expects the architect shift at once. Since GWP-613 the card waits for a
   decision instead.

What is the right fix, and which level does `dependency_cancelled` get?

## Findings

### 1. The level table

- `DEPENDENCY_CANCELLED_SUBKIND = 'dependency_cancelled'` is in `packages/shared/src/cards/dependency-wait.ts:43` and
  exported from `@aom/shared`. The server test's `knownSubkinds()` picks it up from the shared exports (the name contains
  `SUBKIND`), so the table must have a row.
- Without a row, `reasonOf()` in `packages/shared/src/desk/levels.ts` returns `unlisted` (passkey, the fail-safe). The
  item is raised as `kind: 'question'` (`commands/dependency-decisions.ts:199`), so the notice fallback does not apply.
- The GWP-613 design (`docs/investigations/GWP-613-...md`, 4.4 and 4.5) says who decides (Ada within her limits,
  otherwise her recommendation goes to the owner). It names no Desk level.
- **Owner decision (asked on the card, CEO decision recorded 2026-12-25): `question` (Routine, "Easy to undo and stays
  inside the private space."), like `tester_loop` and the needs-split question.** Reason: none of the options (drop,
  rebuild the card's own unmerged branch, wait for a replacement, cancel the card, which can be reopened) touches main
  code, a secret or money.
- The level only drives the chip and its sentence (server `levelOf()` in `apps/server/src/queries/desk.ts:669` through
  `deskLevelFields`, and the public event feed in `public-api/events/feed.ts:142`). Answering is not gated by it:
  `dependency_cancelled` is not in `PASSKEY_BOUND_SUBKINDS` and not in `STEP_UP_APPROVALS`, so the row changes no
  behaviour beyond the display.
- The web never classifies: `deskLevelView()` (`apps/web/src/components/DeskLevel.tsx:21`) shows the `level` and
  `levelText` from the DTO, and `DeskItem` (`apps/web/src/pages/Desk.tsx:876`) renders `DependencyCancelledSummary` next
  to it. With the table row in place, no server or web product change is needed.
- Import cycle check: `cards/dependency-wait.ts` imports only `zod` and `./dependency-kind.ts`, so `desk/levels.ts` can
  import it the same way it imports `../cards/needs-split.ts`.

### 2. The architect test

- GWP-613 keeps `landedSql` (a cancelled card still counts as landed) but adds `decisionHoldSql`
  (`dispatcher/dependencies.ts:19`): an open `dependency_decisions` row holds the card at every stage, investigate
  included. `cancelCardIn` opens one decision and one `dependency_cancelled` question per open dependent card.
- The `drop` option is offered when the dependent's branch carries none of the cancelled card's code (`decisionOptions`,
  `dependency-decisions.ts:97`). The waiting card in this test has no branch, so `drop` is offered. Answering it removes
  the edge (`CardUpdated`), marks the decision `decided`, and the hold ends (see `dependency-decisions.test.ts`,
  "drop: the dependency is removed and the card goes on").
- The architect test's `team()` hires no CEO, so `adaFirstRoute` sends the item straight to the owner's Desk. The owner
  can answer it through `POST /api/desk/:id/answer` with `optionId: 'drop'`, the same path the UI uses.

### 3. Other tests that might expect the old behaviour

I read every server test that both creates dependencies and cancels cards:

| File | What it does | Affected? |
|---|---|---|
| `card-reopen.test.ts` | cancels a card with no dependents, then reopens it | no |
| `card-move-blockers.test.ts` | cancels a card with no dependents, checks `moveTargets` | no |
| `design-before-landing.test.ts` ("done and cancelled dependencies still count") | sets `status='cancelled'` by SQL, so no decision row is opened | no: by design (GWP-613 4.3), a cancelled dependency without a decision row stays released |
| `build-ahead-restack.test.ts`, `build-ahead-stack.test.ts` | set `status='cancelled'` by SQL and check the stack hold | no (GWP-613/612 own tests) |
| `questions.test.ts` ("supersedes the open question of a cancelled card") | cancels a card with no dependents | no |
| `ceo-actions.test.ts` (cancel-card) | Ada cancels a card with no dependents | no |
| `dependency-decisions.test.ts` | GWP-613's own test | already the new behaviour |
| `packages/shared/test/desk-levels.test.ts` | checks reasons and labels only, lists no sub-kinds | no |

So I expect only the two named files to change. I could not run the suites here: the server tests need Postgres on
`127.0.0.1:5433`, which the design sandbox cannot reach (`ECONNREFUSED`). The builder runs them (see the test plan
below). If the database is not reachable there either, the builder says so in the handoff and CI is the check.

## Options compared

| Option | Verdict |
|---|---|
| A. Row `question` (Routine) + rewrite the architect test into a done path and a cancelled-then-drop path | **Chosen.** Owner decision on the level; the test keeps its point and covers the GWP-613 behaviour. |
| B. Row `unlisted` (passkey) | Rejected by the owner decision. |
| C. Drop the cancel step from the architect test (done path only) | Rejected: the card requires both paths. |
| D. Change `cancelCardIn` so a card with no branch is released at once | Rejected: it undoes GWP-613 (constraint). |

## Design

### Files

1. **`packages/shared/src/desk/levels.ts`** (product, one row and one import)

   ```ts
   import { DEPENDENCY_CANCELLED_SUBKIND } from '../cards/dependency-wait.ts';
   // ...
   // ---- question: answering changes no code, secret or money
   [DESK_SUBKIND.stopLoss]: 'question',
   // a cancelled dependency: drop it, rebuild the card's own branch, wait for a replacement or cancel the card
   [DEPENDENCY_CANCELLED_SUBKIND]: 'question',
   ```

   Keep the imports in the file's alphabetical order (`../cards/dependency-wait.ts` before `../cards/needs-split.ts`).

2. **`apps/server/test/desk-levels.test.ts`** (test, new assertions only; nothing removed)
   - In "Desk levels: routine", add:

     ```ts
     it('a cancelled dependency waiting for a decision', () => {
       expect(deskLevelOf(rowFacts('question', DEPENDENCY_CANCELLED_SUBKIND))).toEqual({
         level: 'routine',
         reason: 'question',
       });
     });
     ```

   - In "Desk levels on the item DTO" → "toDeskDto sets the level ...", add the tuple
     `['question', DEPENDENCY_CANCELLED_SUBKIND, 'routine']` (or a separate `it` that checks `toDeskDto(row({ kind:
     'question', subkind: 'dependency_cancelled' }))` gives `level: 'routine'`, `levelReason: 'question'`,
     `levelText: DESK_LEVEL_TEXT.question`). This proves the server desk query returns the level (AC2).
   - Import `DEPENDENCY_CANCELLED_SUBKIND` from `@aom/shared`.

3. **`apps/server/test/architect.test.ts`** (test): replace the single test in
   `describe('dependencies hold back the investigate stage')` with two tests. Sketch:

   ```ts
   const aria = (from: number) => r.of('shift.start').slice(from).filter((s) => s.agent.name === 'Aria');

   /** A card that waits for `dep`; nobody builds the dependency. Asserts no investigation while it is open. */
   async function waitsOnOpenDependency() {
     await team();
     await q('DELETE FROM agents WHERE name=$1', ['Bea']); // nobody builds the dependency
     const dep = await w.card({ title: 'dependency' });
     const card = await w.card({ title: 'waits', designNeeded: true, dependencies: [dep.id] });
     await r.barrier();
     const before = r.of('shift.start').length;
     await p.dispatcher().run();
     await r.barrier();
     expect(aria(before)).toHaveLength(0);
     return { dep, card };
   }

   it('a card with an open dependency is not investigated until the dependency is done', async () => {
     const { dep, card } = await waitsOnOpenDependency();
     await q(`UPDATE cards SET status='done', stage='done', merged_into_working_at=now() WHERE id=$1`, [dep.id]);
     const start = await next('Aria');
     expect(start.brief.card.id).toBe(card.id);
   });

   it('a cancelled dependency holds the card until the decision drops it', async () => {
     const { dep, card } = await waitsOnOpenDependency();
     await ok(w.t.req('POST', `/api/cards/${dep.id}/cancel`, { cookie: cookie(), body: { reason: 'not needed' } }));
     // the card waits for a decision, not for the dependency
     const item = (
       await q(`SELECT * FROM desk_items WHERE card_id=$1 AND subkind='dependency_cancelled' AND status='open'`, [card.id])
     )[0];
     expect(item).toBeDefined();
     const before = r.of('shift.start').length;
     await p.dispatcher().run();
     await r.barrier();
     expect(aria(before)).toHaveLength(0);
     // the decision 'drop' releases it
     await ok(
       w.t.req('POST', `/api/desk/${item!.id}/answer`, {
         cookie: cookie(),
         body: { optionId: 'drop', answer: 'Drop it and go on.', ledger: { scope: 'feature' } },
       }),
     );
     expect(await q('SELECT 1 FROM card_dependencies WHERE card_id=$1', [card.id])).toHaveLength(0);
     const start = await next('Aria');
     expect(start.brief.card.id).toBe(card.id);
   });
   ```

   Notes for the builder:
   - Use `DEPENDENCY_CANCELLED_SUBKIND` (from `@aom/shared`) instead of the literal if you prefer; the query above is a
     sketch.
   - Marking the dependency done by SQL is what `dependency-decisions.test.ts` does for "landed". If the project has a
     helper that finishes a card through events (for example in `helpers/pipeline.ts`), that is fine too, as long as
     `status='done'` holds when `next('Aria')` dispatches.
   - The answer goes through the HTTP route on purpose: it is the owner's path (`commands/desk.ts` →
     `dependencyCancelledAnswered`). Do not call `dependencyCancelledAnswered` directly and do not change
     `commands/dependency-decisions.ts`.
   - If the answer route refuses because the item is held for Ada (`triage`), check that `team()` hires no CEO; it does
     not today, so the item goes to the owner at once.

4. **`apps/web/src/test/desk-level.test.tsx`** (test, AC3): add one case that renders `DeskItem` with
   `subkind: 'dependency_cancelled'`, `data: { cancelledRef: 'P5-14', cancelledTitle: 'Base work', kind: 'order',
   builtOnSha: null }`, `level: 'routine'`, `levelReason: 'question'`, `levelText: ROUTINE`, and checks that
   `desk-level` has `data-level="routine"`, `desk-level-text` shows the routine sentence, and
   `dependency-cancelled-summary` is on the item. This proves the Desk shows the item at its level next to its summary.

No other product file changes. No E2E spec changes.

### Risks

- The row turns the chip on these items from "Needs your passkey" into "Routine" on the Desk and in the public event
  feed. That is the intended effect of the owner decision. Answering is unchanged (no passkey gate on this sub-kind).
- The new architect test depends on the dispatcher picking up the card after the decision. `next()` already re-runs
  the dispatcher with a keepalive until the shift arrives (20 s deadline), so no extra wait is needed.

## Acceptance criteria → design

| AC | Covered by |
|---|---|
| desk-levels.test.ts passes, `dependency_cancelled` in `DESK_SUBKIND_LEVEL` | File 1 (row); the existing completeness test then passes unchanged |
| Level from the decision; server desk query returns it | Owner decision: `question` (Routine). File 2: `deskLevelOf` and `toDeskDto` assertions |
| Web Desk shows it at that level | File 4 (new `desk-level.test.tsx` case); the web reads the DTO level, no web product change |
| architect.test.ts covers open / done / cancelled-waits / drop-starts | File 3: the open check in both tests, the done path, then cancelled (desk item, no shift) and drop (shift comes) |
| Full apps/server and packages/shared suites pass, extra updates listed | Section 3 found no other affected test; the builder runs both suites and lists anything else |
| Core CI "Server tests" has no failure from these two files | Follows from the above; GWP-669 (hr-m7) stays out of scope |

## Test plan for the builder

1. `pnpm --dir packages/shared exec vitest run test/desk-levels.test.ts`
2. In `apps/server`, with the test database: `desk-levels.test.ts`, `architect.test.ts`, then
   `dependency-decisions.test.ts` (regression for GWP-613), then the full server suite (unit project; `hr-m7` may still
   fail, which is GWP-669).
3. `apps/web`: `desk-level.test.tsx` and `dependency-cancelled-summary.test.tsx`.
4. Typecheck shared, server and web.
