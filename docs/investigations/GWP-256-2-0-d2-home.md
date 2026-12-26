# GWP-256 2.0 D2: Home, design

## 1. Question

Build the 2.0 Home screen (build card D2) inside the D1 shell. Home answers "does anything need me, and is the team working?" in one look, on day one too. Sources: GW2-01-SPEC s4 (words) and s5.11 H5 to H7, GW2-02-SCREENS w-01, w-02, w-03 and p-01, GW2-03 s4, GW2-05, and the prototype route `/home` (GW2-prototype.html, lines 821 to 835).

## 2. Owner decisions taken in this design (2026-12-16)

1. **AI plan tile** (answer to the design question, option 1): build it from data that exists now. The summary carries `share: number | null`. The server never derives the share from tokens or money and never guesses a plan limit, so it stays `null` until a runner reports a share; no card owns that report yet. Value: `{n}% used` when the share is known, the drawn `Not used yet` when no run used the plan today, otherwise `In use` (undrawn, in `words.ts`, pending owner confirmation). Sub-line: provider name, plus ` · resets HH:MM` only while a runner reports the usage limit with a reset time. Never show `0%`. No runner change in this card.
2. **Done when** (option 1): (1) the card's 12 acceptance criteria pass; (2) the new Home unit tests in apps/web (empty, day one, busy, nothing needs you, each section's loading and failed-with-retry, phone width) and the server tests for the summary endpoint (counts, organization and project scoping, no model call) pass; (3) `/` opens the new Home inside the D1 shell and the old "go to last board" redirect is gone; (4) the AI plan tile follows decision 1. The browser E2E is **not** a merge gate (Playwright Chromium is not installed for agent shifts, ledger bdccd8c0). Cover the empty-to-day-one switch and the live needs-you update with component tests (mocked live events) and server tests; leave both flows for manual UAT and say in the handoff that the browser E2E was not run.

Put in the card thread (no backlog cards): the undrawn-data gaps below (no ETA, no "On track"/"Ahead" chip, no progress bar in Live now, nullable plan share), and the label difference: the card says "cards this week", spec H5 and the boards say **"Cards done this week"**. The design wins, so the label is "Cards done this week".

## 3. Findings: what the drawn Home needs and where it comes from

| Drawn element | Source today | Server change? |
| --- | --- | --- |
| Date line `TUESDAY 15 DECEMBER`, `Good afternoon, Sam` | Client clock and `useMe()` display name (first word) | No |
| `N things need you` banner, 3 item chips, `Open Desk` | `useDesk()`: `counts.open` is the same number as the sidebar badge (`deskOpenCountedSql` + `DESK_WAITING_SQL`, apps/server/src/queries/desk.ts:102). Items with `attention === 'waiting'` give the chips. Same query key as AppShell (`['desk','all','open']`), so badge and banner can never differ and share one request | No |
| `Nothing needs you.` callout | Same query, `counts.open === 0` and the organization has a project | No |
| Current project hero (name, phase, ring `14/24 CARDS DONE`, `Open project`) | `useCurrentProject()` (D1 keeps it) for which project; phase name and done/total from the summary (`projects[]`) | Yes (summary) |
| Agents working `5 of 9`, `Grace, Edsger, Atlas…` | No org-scoped source: `/api/shifts` is user-wide, not organization-scoped, and `AgentDto` has no running flag | Yes (summary) |
| AI plan today | Runs today: `shift_costs` (ended runs, `org_id`, `ended_at`) plus running shifts; limit and reset: `RuntimeInfo.usage === 'limited'` and `limitedUntil` on the organization's computers. No share exists anywhere | Yes (summary) |
| Computers `2 of 3 online`, `Cloud VPS is offline` | `/api/workstations` lists only the caller's own machines. `agentHomes()` (apps/server/src/queries/move-targets.ts:56) is organization-scoped (computers that hold the organization's agents, with `connected`), and already applies the "Owner/Admin see all, others their own" rule | Yes (summary, reuses `agentHomes`) |
| Cards done this week `9`, `2 more than last week` | The finalized-card rule of the manager metrics (apps/server/src/hr/metrics.ts: `status='done' AND card_type <> 'regression'`, `finalized_at` in range, projects the user is an active member of in the organization) | Yes (summary, shares the predicate) |
| Projects list (ring, name, key, `Phase 3 · Checkout`, chip) | `useProjects()` for the list; phase and done/total from the summary; chip from the Desk items per project | Yes (summary) |
| Live now (avatar, card title, `GWP-212 · Grace builds`, stage chip, `3 working`) | Running shifts of the organization's agents with card ref, title, stage | Yes (summary) |
| w-01 empty card, `Start your first project` | `useProjects()` with zero projects in the active organization | No |
| `Finish setting up · 3 of 4 steps done · Continue` | Owned by A3 (GWP-235, in build): it says "Home shows a Finish setting up card". D2 leaves a slot and does not build the checklist | No |

Not available anywhere, so not shown (thread note): project ETA (`ETA Wed 16 Dec`), the forecast chips `On track` / `Ahead`, and the per-row progress bar of Live now (shifts report no percentage). w-02/w-03's `Atlas keeps it running` row is a test-copy row from B7; it appears only once a running DevOps shift is in the list, no special case here.

Live updates today: `apps/web/src/ws/invalidate.ts` maps each visible event to query keys to refetch. `desk`, `shift`, `agent`, `workstation`, `card`, `project`, `phase` and `org` streams exist. `useWorkstations` polls 5 s because some workstation changes emit no event; `useRunningShifts` polls 15 s.

## 4. Options compared

**A. Client only, compose existing hooks** (useDesk, useAgents, useRunningShifts, useWorkstations, useProjects, useCosts, phases per project). Rejected: shifts and workstations are not organization-scoped (the scoping criterion fails: a member would see their own machines in another organization and miss the organization's other computers), there is no "used today" data client-side without pulling a whole costs report, phases need one request per project, and the page would make 6+ requests with mixed polling.

**B. One read-only summary endpoint plus the existing Desk and Projects queries** (chosen). `GET /api/home` returns the four stats, Live now and the per-project progress, organization- and permission-scoped, built on `agentHomes`, the metrics finalized-card predicate, `shift_costs`, shifts and phases. The needs-you number keeps coming from `useDesk()` so it is exactly the badge's number, and the project list from `useProjects()` so it is exactly the Projects page's list. This is what requirement 12 asks for: one summary, existing queries.

**C. Several small endpoints (one per stat).** Rejected: more routes, more tests, the same queries; one summary per page is the requirement.

## 5. Design

### 5.1 Shared type: `packages/shared/src/api/home.ts` (new, export from `api/index.ts`)

```ts
export const HomeSummarySchema = z.object({
  /** Start of this week (Monday 00:00) and the zone used for "today" and "this week": the organization's (orgCostCtx). */
  weekStartsAt: IsoTime,
  timezone: z.string(),
  agents: z.object({
    /** The organization's active agents the viewer may see, with a shift that has not ended. */
    working: z.number().int().nonnegative(),
    total: z.number().int().nonnegative(),
    /** First three working agents by shift start (the sub-line adds "…" when working > 3). */
    workingNames: z.array(z.string()).max(3),
  }),
  aiPlan: z.object({
    /** A run used the plan today: a shift_costs row ended today or a shift running now (organization-scoped). */
    usedToday: z.boolean(),
    /** Share of the plan used today, 0..1. Always null until a runner reports it; never derived from tokens or money. */
    share: z.number().min(0).max(1).nullable(),
    /** Display name: Claude, ChatGPT, Gemini, API key; null when the organization has no agent yet. */
    provider: z.string().nullable(),
    /** Earliest reset reported by a computer whose runtime for this provider reports `usage: 'limited'`; else null. */
    resetsAt: IsoTime.nullable(),
  }),
  computers: z.object({
    total: z.number().int().nonnegative(),
    online: z.number().int().nonnegative(),
    /** Name of the only computer when total === 1 ("Sam's PC"). */
    onlyName: z.string().nullable(),
    /** Offline computers, first three by name ("Cloud VPS is offline"). */
    offlineNames: z.array(z.string()).max(3),
  }),
  cardsDone: z.object({
    thisWeek: z.number().int().nonnegative(),
    lastWeek: z.number().int().nonnegative(),
    /** Stage of the oldest open card when none is done yet ("First card is in spec"); null when there is no card. */
    firstOpenStage: z.string().nullable(),
  }),
  live: z.array(z.object({
    shiftId: z.uuid(),
    agentId: z.uuid(),
    agentName: z.string(),
    avatarSeed: z.string().optional(),
    avatarStyle: AvatarStyleSchema.optional(),
    kind: ShiftKind,
    /** Null for a shift without a card, or a card in a project the viewer is not a member of (only the agent shows). */
    card: z.object({ id: z.uuid(), ref: z.string(), title: z.string(), projectKey: z.string() }).nullable(),
    stage: z.string().nullable(),
    startedAt: IsoTime,
  })).max(10),
  projects: z.array(z.object({
    projectId: z.uuid(),
    /** The open phase with the lowest number; null when the project has no open phase. */
    phase: z.object({ number: z.number().int(), name: z.string() }).nullable(),
    /** Over the open phase's members when there is one, else over the project's cards (no cancelled, no regression). */
    cardsDone: z.number().int().nonnegative(),
    cardsTotal: z.number().int().nonnegative(),
  })),
});
export type HomeSummary = z.infer<typeof HomeSummarySchema>;
/** Runtime id to the provider name on Home (same words as the AI sign-in screens). */
export const HOME_PROVIDER_NAME: Record<string, string> = { 'claude-code': 'Claude', codex: 'ChatGPT', gemini: 'Gemini' };
```

Builder: check the runtime ids against `RuntimeInfoSchema`/adapters and the provider words A8a already uses; a direct-model runtime maps to `API key`.

### 5.2 Server: `GET /api/home`

- `apps/server/src/routes/home.ts` (new): `requireOrg(ctx, req)`, then `homeSummary(ctx.pool, { orgId, userId, orgRole, now: ctx.clock.now() })`, response parsed with `HomeSummarySchema`. Register it next to the other route modules. Read only: no command, no event, no write.
- `apps/server/src/queries/home-summary.ts` (new). One function per block, each a single SQL statement, run in parallel:
  - **agents**: the organization's agents with `status='active'`, using the same visibility rule as `GET /api/agents` (reuse its predicate, do not write a new one); `working` = those with `EXISTS shifts s WHERE s.agent_id = a.id AND s.status <> 'ended'`.
  - **computers**: call `agentHomes(db, orgId, userId, { own: !isOrgManager({ orgRole }) })`, keep `status === 'active'`; `online` = `connected`. No new SQL.
  - **cardsDone**: move the finalized-card condition of `hr/metrics.ts` into an exported constant (e.g. `FINALIZED_CARD_SQL` in `queries/cards-finalized.ts`) and use it in both `metrics()` and here; projects = the same member-project list as `metrics()` (extract that query too). Windows `[weekStart, now)` and `[weekStart - 7 d, weekStart)`; week start is Monday 00:00 in `orgCostCtx(db, orgId).timezone`. `firstOpenStage`: stage of the oldest open card in those projects when `thisWeek === 0` and no card was ever done.
  - **aiPlan**: `usedToday` = `EXISTS shift_costs WHERE org_id=$1 AND ended_at >= todayStart` OR a running shift of the organization's agents. Provider rule (deterministic, test it): among today's runs (shift_costs rows ended today plus running shifts), the runtime with the most runs; tie, then the order `claude-code`, `codex`, `gemini`, then alphabetical. With no run today: the most common runtime of the organization's active agents, same tie-break. With no agent: `null`. `resetsAt`: earliest `limitedUntil` later than now among the organization's computers (the `agentHomes` set) whose reported runtime for that provider (or one of its accounts) has `usage: 'limited'`. `share` is the literal `null`.
  - **live**: running shifts (`status <> 'ended'`) of the organization's agents, newest first, at most 10. Join the card only when its project is one the viewer is an active member of (else `card: null`). A shift with no card shows only for an Owner/Admin (same rule as the Desk's project-less items).
  - **projects**: for each project in the viewer's member-project list of this organization: the open phase with the lowest number and its member counts (reuse the phase summary counts: `resolvedCount` / `memberCount`), else the project's cards done / not cancelled (no regression cards).
- Nothing in this module may import a provider client, the CEO/assistant code or any secret store: the "no model call" test asserts this (see 7).

### 5.3 Web

Files (new unless marked):

- `apps/web/src/api/queries/home.ts`: `useHomeSummary()`, query key `['home']`, `refetchInterval: 30_000` as a fallback for changes that emit no event (computer connected or not).
- `apps/web/src/ws/invalidate.ts` (change): add `['home']` to the `card`, `shift`, `agent`, `workstation`, `project`, `phase` and `org` cases. The Desk count already refreshes through `['desk']`.
- `apps/web/src/pages/Home.tsx`: the page. Order exactly as drawn: date line and greeting; needs-you banner (or the "Nothing needs you" callout); setup slot; then, with a project, two rows: [hero | stats 2x2] and [Projects | Live now]; without a project, the w-01 empty card. Business mode: the page keeps today's org terms where the app already themes them.
- `apps/web/src/components/home/`: `Greeting.tsx`, `NeedsYouBanner.tsx`, `CurrentProjectHero.tsx`, `HomeStats.tsx` (four `Stat` tiles), `HomeProjects.tsx`, `LiveNow.tsx`, `HomeEmpty.tsx`, `SectionState.tsx` (shared loading skeleton and failed callout with `Try again` calling `refetch()`), `words.ts` (every undrawn word, marked pending owner confirmation, following ledger fcf7c081), `format.ts` (pure helpers below, unit-tested).
- `apps/web/src/router.tsx` (change): delete the `Home()` redirect function and its `getLastProjectKey` use there; route `/` renders `<Home />` from `pages/Home.tsx`; add `/home` as `<Navigate to="/" replace />` (the prototype's route), unless D1 already made `/home` the Home entry (see 8).

Section data and states (each section reads only its own query, so one failure never blanks the page):

| Section | Query | Loading | Failed |
| --- | --- | --- | --- |
| Greeting | `useMe` (shell already has it) | renders date only | renders date only |
| Banner | `useDesk()` | banner-shaped skeleton | failed callout + `Try again` |
| Hero, Projects, empty state switch | `useProjects()` + `useHomeSummary()` for progress | skeletons | failed callout + `Try again`; if only the summary failed, rows show without ring/phase |
| Stats | `useHomeSummary()` | four tile skeletons | one failed callout over the stats area + `Try again` |
| Live now | `useHomeSummary()` | list skeleton | failed callout + `Try again` |

The empty/day-one switch waits for `useProjects()`: while it loads, show the greeting and the banner area only, never a zero-filled stat. Wrap each section in a small error boundary as well, so a render error in one section stays in that section.

Words and formatting (drawn words verbatim; anything else in `words.ts`):

- Date: `en-GB` weekday, day, month (`Tuesday 15 December`), shown upper-case by the label style. Greeting: `Good morning` before 12:00, `Good afternoon` before 18:00, else `Good evening` (evening is undrawn, words.ts), then `, {first name}`.
- Banner: `{n}` and `thing needs you` / `things need you`; up to 3 chips with the waiting item titles cut at 34 characters with `…` (prototype rule) and the kind icon; button `Open Desk` to `/desk`. The banner is the only lime element here (GW2-05). With `n === 0` and a project: callout `Nothing needs you.` + `The team is working. You will hear from them on your Desk.` (the phone/watch variants of that sentence wait for C4; use the Desk variant). With `n === 0` and no project: nothing.
- Hero: project name upper-case; big line = open phase name, else the project name; small line = `just started` when no card of the project is done yet, else `Phase {n}`; ring = `cardsDone/cardsTotal` with `CARDS DONE`; button `Open project` to the project (today `/p/{key}/board`; D6 may change it). No ETA.
- Stats (labels exactly: `Agents working`, `AI plan today`, `Computers`, `Cards done this week`):
  - Agents working: `{working} of {total}`; sub-line the names joined by `, ` with `…` when more than three; with nobody working: words.ts (`Nobody is working right now`). With no agent at all: `0` and the drawn `Hire a team with your first project`.
  - AI plan today: per decision 1: `{round(share*100)}% used` / `Not used yet` / `In use`; sub-line `{provider}` + ` · resets HH:MM` (viewer's time, 24 h, the `formatUntil` helper of UsageLimitBanner) when `resetsAt` is set. Never `0%`.
  - Computers: `None yet` + `Connect one to start` (drawn) when total is 0, linking to the Computers page; `1 online` + its name when total is 1 and it is online; otherwise `{online} of {total} online` (drawn) with sub-line `{name} is offline` for one offline computer and words.ts `{n} computers are offline` for more; all online: words.ts `All online`.
  - Cards done this week: `{thisWeek}`; sub-line `{d} more than last week` (drawn), `{d} fewer than last week` / `Same as last week` (words.ts); with nothing ever done: `First card is in {stage}` (drawn, stage in lower case), no card at all: words.ts `No cards yet`.
- Projects card: header `Projects` and `All` to `/projects`; row: ring `cardsDone/cardsTotal`, name, key, sub-line `Phase {n} · {phase name}` (or nothing without a phase), chip: `{n} question(s)` when waiting Desk items of kind question hold the project, else `Approve` when a waiting decision does, else `Starting` when no card is done yet, else no chip.
- Live now: header `Live now` and chip `{n} working`; row: agent avatar, card title (or the shift kind in words for a card-less shift), sub-line `{ref} · {agent} {verb}` with a verb per stage kind in words.ts (spec `writes the spec`, design `designs`, build `builds`, review `reviews`, test `tests`, finalize `merges`, else `works on it`), stage chip. No progress bar. Nobody working: words.ts `Nobody is working right now.`
- Empty organization (w-01): greeting, setup slot, and the `.empty` card: `G` avatar, `Your organization is empty, for now`, `Tell Ada what you want to build. She plans it, hires the team and gets a first version running on your computer.`, primary `Start your first project`. Target: B4's `/new` when that route exists at build time, else the same New project action D1's sidebar button opens. Keep the target in one constant.
- Setup slot: if A3 (GWP-235) has landed and exports its "Finish setting up" card, render it here; otherwise render nothing. Do not build the checklist in this card.
- Phone (p-01, below the 820 px container width GW2-05 names): one column in the drawn order (greeting, banner, hero, stats 2x2, Projects, Live now); the tab bar is D1's. Use the app's existing breakpoint hooks (`useIsTabletUp`/`useIsMobile`) or container classes, so the test can switch layout by mocking the hook.

## 6. Risks

- **Two counts drifting**: avoided by reading `useDesk().counts.open` (the badge's own number) rather than adding a count to the summary.
- **Scoping**: every block filters by `org_id` of the request's organization and by active project membership; `agentHomes` brings the Owner/Admin rule. Tests cover another organization and a non-member (7).
- **Load**: the summary is a handful of indexed queries (`shift_costs_org_time`, shifts by agent, cards by project); the page is refetched on events and at most every 30 s.
- **Tour**: `e2e/tests/tour.spec.ts` opens `/` and expects the tour's third step to be titled `Board` with the menu open on phone (lines 231 to 236). D1 re-anchors the tour; if the tour still assumes `/` shows the board after this change, the tester adjusts that spec. Builders do not edit E2E specs.
- **Unit tests that relied on the redirect**: search apps/web/src/test for tests that render `/` expecting the board and update them.
- **Old way**: nothing here touches the installer, SSH keys or hiring one agent; `/projects`, `/p/:key/board` and the last-project memory (`lastProject.ts`) stay as they are.

## 7. Tests

Web (apps/web/src/test/home-*.test.tsx, mocked queries in the existing test style):
- Empty organization: w-01 card and `Start your first project`; no stats, Projects or Live now rendered; banner only when items wait.
- Day one (1 project, 0 done): hero `just started`, `0/4`, `First card is in spec`, `1 online` + computer name, Projects row chip `Starting`.
- Busy: greeting, banner with the right N and 3 chips, hero, the four labels verbatim, Projects, Live now with `{n} working`, in the drawn order.
- Needs-you 0 with a project: `Nothing needs you.` and no banner.
- AI plan tile: share null and no usage, `Not used yet`; share null with usage, `In use`; share 0.62, `62% used`; resetsAt set, ` · resets HH:MM`; never `0%`.
- Each section: pending shows its skeleton; error shows the failed callout, the other sections still render; `Try again` calls refetch.
- Live updates: dispatch a mocked `shift` / `desk` visible event through `invalidateForEvent` and assert `['home']` / `['desk']` refetch and the new numbers render without remount.
- Phone width: p-01 single-column order with the breakpoint hook mocked.
- `format.ts` helpers (greeting by hour, verbs, sub-lines) as plain unit tests.
- Router: `/` renders Home (no redirect to a board); `/home` lands on `/`.

Server (apps/server/test/home-summary.test.ts, seeded DB like the desk tests):
- Counts: agents on shift vs active agents, names order; computers total and online (and the Owner/Admin vs member rule of `agentHomes`); cards done this week and last week across a week boundary in a non-UTC organization time zone; `firstOpenStage`; usedToday from shift_costs and from a running shift; provider tie-break rule; `resetsAt` from a limited runtime; `share` always null.
- Scoping: a user of another organization gets nothing of this one; a member who is not on a project does not get its cards, card titles in Live now, or its done count.
- No model call: the route answers with the provider clients and the CEO/assistant entry points stubbed to throw; and a static check that `queries/home-summary.ts` and `routes/home.ts` import nothing from provider/assistant modules.
- `metrics()` still returns the same throughput after the predicate moved (existing metrics tests).

Left for testers/manual UAT: browser E2E of Home (not a gate), fresh org empty to day one, live needs-you update and answering a decision lowering the count, comparison with w-01, w-02, w-03, p-01 and the prototype.

## 8. Assumptions about unlanded dependencies (GWP-234, D1)

1. D1 keeps `/` as the Home route and its sidebar/tab-bar `Home` entry points to `/`. If D1 uses `/home` instead, swap: render Home at `/home` and redirect `/` to it.
2. D1 renders routed pages inside its `AppShell` content area (page title `Home` in the breadcrumb, as on the boards), so Home only renders its body, not a sidebar or tab bar.
3. D1 keeps `useCurrentProject()` (components/shell/useCurrentProject.ts) with the same return shape. If it moves or changes, Home picks the current project the same way (URL, last project, first).
4. D1 keeps `useDesk()` as the source of the Desk badge, so the banner and badge use one cache entry. If D1 switches the badge to another count, the banner must use the same source as the badge.
5. D1's "New project" action (sidebar button / plus sheet) exists and can be opened from a page; Home's empty-state button reuses it until B4's `/new` exists.
6. D1 does not add its own Home page or Home sections. If it did, D2 replaces that page body instead of adding a second one.

Also outside the formal dependency: A3 (GWP-235, in build) owns the "Finish setting up" card; D2 only mounts it if it exists.

## 9. Acceptance criteria mapping

| Criterion | Where |
| --- | --- |
| Empty org shows w-01, nothing zero-filled | 5.3 Empty organization, empty/day-one switch waits for projects; web test "Empty organization" |
| One project matches w-02 | 5.3 hero/stats/projects day-one words; web test "Day one" |
| Busy matches w-03, order and words | 5.3 order and labels; web test "Busy" |
| N equals waiting items; opens Desk; 0 variant | `useDesk().counts.open` (DESK_WAITING_SQL via deskOpenCountedSql); `Open Desk` to `/desk`; `Nothing needs you.` |
| Agents working, computers, cards done, AI plan match server records | 5.2 summary blocks; server count tests |
| Live updates without reload | `['home']` added to `invalidate.ts`, `['desk']` already there, 30 s fallback; web live-update test |
| Per-section loading and failed with retry | 5.3 states table, `SectionState`, error boundaries; web section tests |
| Phone matches p-01 | 5.3 phone layout; web phone test |
| Data scoped | 5.2 scoping rules; server scoping tests |
| No model call, no sign-in stored | 5.2 read-only module; server "no model call" test |
| Old way keeps working | No change to installer, SSH keys, hiring; risks 6 |
| Typecheck, lint, tests pass | 7 |
