# GWP-274: seat warning on the plan screen (2.0 B3 follow-up)

Status: design, ready for build. Base: `development` at fb19fb183.

## 1. Question

On the plan screen of "A project from one sentence" (`/new`, `PlanView`, boards np-04, w-16, w-17), the user sees the
chosen crew. A warning should show when that crew needs more agents at once than the organisation's AI plan runs. No
warning should show when the crew fits. A drawn waiting/unknown state should show when the seat count is not known. What
is missing today, and what is the smallest change that does this using the existing seat check and capacity data?

## 2. Findings (verified in code)

### 2.1 What already exists

| Piece | Where | State |
| --- | --- | --- |
| Seat count | `apps/web/src/api/queries/crews.ts` `useAiSeats()` | `waiting` while `useAiCapacity()` is pending; `unknown` on a query error or a missing `org`; otherwise `data.org` (`none`, `unknown` or `known {seats, label}`), worked out on the server (GWP-263). No change needed. |
| Seat rule | `packages/shared/src/crews/index.ts` `seatCheck(crew, seats)` | `over` only when `known` and `crew.seatNeed > seats`. `fits` when the need is equal or smaller. `unknown` for `waiting`, `none` and `unknown`. The shared tests (`packages/shared/test/crews.test.ts`, `describe('seatCheck')`) already cover full/3 = over, product/3 = fits (equal), solo/3 = fits, and every not-known state = unknown. No change needed. |
| AI plan card | `apps/web/src/components/crew/AiPlanCard.tsx` | Draws all four states. `waiting`: the title plus a skeleton line. `none`: "Sign in to your AI" with the "Do this" link. `unknown`: "Not known yet", the no-warning sentence and the "Choose your plan" link (when the viewer has a plan to choose). `known`: "{n} agents at once", then either the warning "This crew wants {need}. With your plan they take turns, so it is slower, not more expensive." or "Fits your {label} plan. …". It decides over/fits with `seatCheck`. |
| Crew picker | `components/crew/CrewPicker.tsx` | Shows the "More than your plan runs at once" chip on each over crew, the "Needs more AI capacity…" note, and the crew summary with " · more than your plan runs at once". All of these come from `seatCheck`. |
| Crew hire dialog | `components/crew/CrewHireDialog.tsx` | Renders `CrewPicker` and then `<AiPlanCard crew={preset} seats={seats} />` with **no state guard**, so all four states are drawn there. |
| Plan screen | `apps/web/src/pages/new-project/PlanView.tsx` | Calls `useAiSeats()` (line 82). Passes `seats` to `CrewPicker` in the TEAM section (lines 282–289). Computes `crewOver` from the **saved** crew for the closed TEAM summary (lines 94–96). Renders the AI plan card **only when `seats.state === 'known'`** (lines 406–411), with an extra uppercase label `W.W_AI_PLAN` above it. |

### 2.2 The gaps

1. **Not-known states are not drawn on the plan screen.** Because of the `seats.state === 'known'` guard, nothing is
   shown while capacity loads, after it fails, or when it is `unknown` or `none`. The card requires the drawn
   waiting/unknown state there. The warning itself already works in the known state, and it follows a crew change
   without a reload, because `crew` comes from the open copy `local`.
2. **The title is shown twice.** In the known state, the right column shows "YOUR AI PLAN" (`W.W_AI_PLAN`, a `<p>`) and
   then the card's own `<h3>` "Your AI plan". np-04 draws the block once: "Your AI plan / 3 agents at once / Fits your
   Claude plan. No extra AI charge from Guildwise." The right column's titles are sentence case ("First cards"). The
   card's own title is the drawn one.
3. **Closed TEAM summary.** This uses the saved crew (`plan`), like every other section's summary: the summaries change
   on Close, after the save. See the existing test "saves a changed name on Close and shows it".

### 2.3 What the boards draw

- np-04 (GW2-02-SCREENS.md, around line 728): the Full crew option carries "More than your plan runs at once" and "Needs
  more AI capacity than you have connected." The right column ends with "Your AI plan / 3 agents at once / Fits your
  Claude plan. No extra AI charge from Guildwise." Then come "Start the project" and "About 3 minutes…".
- w-16 draws the Team page's capacity ("3 of 3 seats busy …"). w-17 draws the empty Team page. Neither adds plan-screen
  words. The over text "This crew wants {n}. With your plan they take turns…" and the chip and summary words are
  already the drawn constants in `components/crew/words.ts`.
- No board draws a waiting or unknown AI plan card. The words already used for it are the B3 words `SEATS_UNKNOWN_VALUE`
  "Not known yet" and `SEATS_UNKNOWN_TEXT`, kept in `crew/words.ts` under "not drawn". The CEO accepted them for these
  states (ledger 4a20e396, and fcf7c081 for the B4/B6 rule). The waiting state is the existing skeleton with no words
  (GWP-263 section 7.4). This card adds **no** words.

### 2.4 "Members" vs seats

The acceptance text speaks of "a crew of 3 or fewer members". The one shared rule compares the crew's **`seatNeed`** (how
many of the crew run at once: solo 1, product 3, full 5) with the seats, not its member count (3/5/7). The card requires
that one shared check, so the plan screen uses `seatNeed` like the picker and the hire dialog. The test cases map as
follows: **over** = Full crew (need 5) on 3 seats; **within** = Solo builder (need 1) on 3; **equal** = Product crew
(need 3) on 3.

## 3. Options

### 3.1 How to draw the not-known states on the plan screen

- (a) **Drop the `known` guard and render `AiPlanCard` whenever the crew preset resolves, as `CrewHireDialog` does.**
  This is a one-line change. All four states come from the one shared card, and plan screen and hire dialog draw the
  same thing. **Chosen.**
- (b) Draw a separate "unknown" block in `PlanView`. This duplicates the card's states and words. Rejected.
- (c) Change `seatCheck` or `AiSeats`. Not needed: `seatCheck` already returns `unknown` for every not-known state and
  never treats it as 0 or as unlimited.

### 3.2 The `none` state (no AI sign-in at all)

The acceptance text groups "no AI plan" with the waiting/unknown state. `useAiSeats()` returns `none` when the
organisation has no AI account. The shared card draws `none` as the drawn row "Sign in to your AI" with the drawn link
"Do this" (to `/workstations`). That row is not a warning, not an error, and `seatCheck` gives `unknown` for it.
**Chosen: keep the card's `none` row as it is.** It is the drawn words, and it is what the hire dialog and the crew-picker
test already show. Showing "Not known yet" instead would mean special-casing the plan screen and would make the two
screens disagree. If the owner wants the unknown words for `none` too, that is a one-place change in `AiPlanCard`, which
would change the hire dialog as well. Not in this card.

### 3.3 Which crew the card and the TEAM summary follow

- The **AI plan card** follows the open copy `crew = planCrewPreset(local.crew.preset)`, as it does today. While TEAM is
  open, choosing a crew updates the card at once (acceptance 5). When no section is open, `local` equals the saved plan:
  `toggle` resets `local` to `plan` when a section opens, and `save` sets it to the server's answer, which
  `useDraftMutation` also writes into the query cache. So no change is needed.
- The **closed TEAM summary** keeps following the saved crew, as every section summary does. **No change.** While TEAM is
  open, the picker's own `crew-summary` line and the AI plan card both show the open copy, with the over suffix and the
  warning. All three are decided by `seatCheck`.

### 3.4 The duplicated title

**Chosen: remove the outer `<p>{W.W_AI_PLAN}</p>` and its wrapper `div`. Render the card directly in the right column.**
Delete `W_AI_PLAN` from `pages/new-project/words.ts`: its only user is PlanView line 408. No unit test or E2E spec
asserts that label (checked `apps/web/src/test/**` and `e2e/tests/**`).

## 4. Design

### 4.1 `apps/web/src/pages/new-project/PlanView.tsx` (the only product file)

Replace lines 406–411:

```tsx
{seats.state === 'known' && crew && (
  <div className="flex flex-col gap-1">
    <p className="text-xs font-semibold tracking-wide text-subtle uppercase">{W.W_AI_PLAN}</p>
    <AiPlanCard crew={crew} seats={seats} />
  </div>
)}
```

with:

```tsx
{crew && <AiPlanCard crew={crew} seats={seats} />}
```

Leave everything else alone: `crewOver`/`sectionSummaries` (saved crew), the TEAM `CrewPicker`, the Start button and its
`disabled={open !== null || start.isPending}`. The warning is advisory and never blocks "Start the project", and the
card never changes the chosen crew.

`apps/web/src/pages/new-project/words.ts`: delete `export const W_AI_PLAN = 'Your AI plan';` (line 44).

No change to `AiPlanCard`, `CrewPicker`, `CrewHireDialog`, `crew/words.ts`, `ai-capacity/*`, `api/queries/*`,
`packages/shared`, the server or the API.

### 4.2 Tests: `apps/web/src/test/new-project-plan.test.tsx` (extend)

The file already mounts `NewProject` with a fetch mock, and `/api/ai-capacity` answers `fakeAiCapacity([])` (org
`none`). Add a module-level variable for the capacity answer, reset in `beforeEach`:

```ts
let capacity: () => Promise<Response> | Response = () => json(fakeAiCapacity([]));
// in beforeEach: capacity = () => json(fakeAiCapacity([]));
// in the mock: if (path === '/api/ai-capacity') return capacity();
const seats3 = () => json({ org: { state: 'known', seats: 3, label: 'Claude' }, accounts: [] });
const withCrew = (preset: 'solo' | 'product' | 'full') =>
  draft({ plan: { ...bookingPlan(), crew: { preset, reason: 'A site with accounts and payments.' } } });
```

(`AiCapacityResponseSchema` accepts `{ org: { state: 'known', seats, label }, accounts: [] }`.)

New `describe('new project: the AI plan and the seat warning (np-04)')`:

1. **Over**: capacity `seats3`, `current = withCrew('full')`. `findByTestId('ai-plan-card')` has `data-state="known"`
   and contains "3 agents at once" and "This crew wants 5. With your plan they take turns, so it is slower, not more
   expensive." The plan heading, the six sections and `plan-start` (enabled) are present. The closed TEAM summary reads
   "Full crew: 7 agents and Atlas · more than your plan runs at once".
2. **Within**: `withCrew('solo')`. The card shows "Fits your Claude plan. No extra AI charge from Guildwise." and not
   "This crew wants".
3. **Equal**: `withCrew('product')` (need 3 = seats 3). Same as 2: fits, no warning, and the summary has no "more than
   your plan".
4. **Not known**, each with `withCrew('full')`, so a wrong rule would warn:
   - loading: `capacity = () => new Promise(() => {})`. The card has `data-state="waiting"`; there is no "This crew
     wants" and no "agents at once".
   - failed: `capacity = () => json({ error: { code: 'internal', message: 'boom' } }, 500)`. The card has `data-state="unknown"`
     and shows "Not known yet".
   - no seat count: `capacity = () => json({ org: { state: 'unknown' }, accounts: [] })`. The same as failed.
   - no AI at all: the default `fakeAiCapacity([])`. The card has `data-state="none"` and shows "Sign in to your AI".

   In every case: no "This crew wants", the TEAM summary has no "more than your plan", the plan heading and `plan-start`
   render, and `plan-start` is enabled.
5. **Live change**: capacity `seats3`, `withCrew('product')`. Open TEAM (`plan-toggle-team`) and click the radio
   `/Full crew/`. The card now shows "This crew wants 5." and there is no PUT yet. Click `/Product crew/`: the warning is
   gone. Also assert `calls('PUT', '/api/project-plan')` has length 0 throughout, so nothing was saved and there was no
   reload.
6. **Advisory**: in case 1, click `plan-start` and assert one `POST /api/project-plan/start`. Any existing start test
   shape can be reused. Optional: cases 1–5 already show the button enabled.

Use `findBy…`/`waitFor` for the card state, because the capacity query resolves after the draft. Assert words through
the screen text, which is copied from `crew/words.ts`. Product code may not use inline strings; tests may assert the
literal text, as `crew-picker.test.tsx` does.

`crew-picker.test.tsx`, `crew-hire.test.tsx` and `packages/shared/test/crews.test.ts` stay unchanged and must still
pass. They are the proof that the picker and the dialog behave as before.

### 4.3 Commands for the builder

- `pnpm --filter @aom/web exec vitest run src/test/new-project-plan.test.tsx src/test/crew-picker.test.tsx src/test/crew-hire.test.tsx src/test/bring-in-existing-code.test.tsx`
- then the full `apps/web` and `packages/shared` unit suites, the typecheck, and biome.
- E2E (`e2e/tests/project-plan.spec.ts`, `crews.spec.ts`) is not run in a build shift. None of them asserts the
  removed label or the absence of the card. No E2E change is required.

## 5. Risks

- **Group overlap with GWP-273** (same `PlanView.tsx`). Keep this change to the one block in the right column and the
  one words constant, so the two branches merge cleanly.
- **New visible row in setups without AI** (`none`): the plan screen now shows "Sign in to your AI · Do this" where it
  showed nothing. This is intended (3.2) and matches the hire dialog.
- **Polling**: `useAiCapacity` refetches every 5 s. A refetch that fails after a success makes `isError` true, and the
  card falls back to "Not known yet". That is the existing shared behaviour, also on the hire dialog. Do not change it here.
- **Pending words**: "Not known yet" and its sentence are the B3 undrawn words already accepted for these states. If the
  owner changes them, they change in `crew/words.ts` only.

## 6. Acceptance criteria → design

| Criterion | Where it is met |
| --- | --- |
| 3 seats + full crew → warning as drawn | Existing `AiPlanCard` known/over branch (`CREW_WANTS`). The picker chip and summary in TEAM. Test 1. |
| ≤3 → no warning | `seatCheck` = fits → `FITS_PLAN`. Test 2. |
| Equal to seats → no warning | `seatCheck` uses `>` (product need 3 on 3 = fits). Test 3. Shared test `product/3 = fits`. |
| Loading/failed/no seat count → drawn waiting/unknown, no warning, no throw, rest renders | 4.1 removes the `known` guard. The card draws the skeleton, "Not known yet" or the sign-in row. `seatCheck` = unknown. Test 4. |
| Crew change shows/hides the warning without reload | The card reads `local` (the open copy). Test 5. |
| Plan screen, CrewPicker and CrewHireDialog agree | All three call the one `seatCheck` and render the same `AiPlanCard`. No new comparison. |
| Words from the words modules | No new words. `AiPlanCard`/`CrewPicker` read `crew/words.ts` and `ai-capacity/words.ts`. The duplicate `W_AI_PLAN` is removed. |
| Tests for over, within, equal, unknown; suites pass | 4.2 and 4.3. |
