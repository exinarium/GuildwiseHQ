# GWP-253: 2.0 D6, project page (design)

Status: design, first written before D1 (GWP-234) and B7 (GWP-237) had landed (base `c1ede9519`). Reviewed against
`development` at `5e932444e`, where both have landed. Section 6 lists each assumption and what the landed code showed;
sections 2.3, 5.4, 5.5, 5.6, 5.10 and 7 are updated to name the landed code. Risk: large (four tabs, all states, phone
layout, the shared project header, about 15 web files plus tests).

## 1. The question

Build the 2.0 project page in `apps/web`: four tabs, **Overview, Board, Stack and tools, Where it runs**, in that order
and with those words. Each tab has its own address. Board reuses today's board. Stack and tools shows what the project is
built with and the tools its agents use. Where it runs explains test copies, the test site and the live site, and asks
nothing about hosting until the user picks "go live" on that tab. Every drawn empty, waiting and failed state is built,
and so is the phone layout (p-07). The old project pages (Backlog, Pull requests, PR replay, Archive, Environments,
Research, Project settings) keep working.

Sources read: GW2-01-SPEC (s3 G1 to G7, s4 words, s5.5 P6, s5.6 B4r, s5.11 H1 and H7), GW2-02-SCREENS (w-10, w-11, w-12,
w-13, w-14, w-15, p-07, np-03, np-05, np-08), GW2-04-BUILD-CARDS (B1, B2, B4 to B7, D1, D6),
`GW2-prototype.html` (the project route, lines 799 to 815). Design reports: D1 (GWP-234), B4 (GWP-240), B7 (GWP-237), and
B2's built code (GWP-242). Code: router, `ProjectTabs`, `ui/Tabs`, `pages/Board.tsx`, `pages/ProjectEnvironments.tsx`,
`components/environments/*`, `pages/ProjectSettings.tsx`, the shared DTOs for projects, phases, shifts, runs, agents,
desk and environment reports; after the review also `components/shell/{nav-config,useNav,AppShell,MobileTabBar}`,
`index.css` (the phone tab bar rule), `components/copy-address/CopyAddress.tsx`, `api/queries/copy-addresses.ts` and
`packages/shared/src/copy-address/index.ts`.

## 2. Findings

### 2.1 What the boards and the prototype draw

Header on all four tabs (w-12 to w-15, p-07): breadcrumb `Projects › <name>`, the key chip (`PAW`), the project name,
the button `New card`, then the tab row `Overview · Board · Stack and tools · Where it runs`. The prototype addresses are
`/project/PAW`, `/project/PAW/board`, `/project/PAW/setup` and `/project/PAW/env`. Not found (prototype only):
"No project with the key {KEY}" and the button "All projects".

| Tab | Board | Sections, in order | Variants and states drawn |
| --- | --- | --- | --- |
| Overview | w-12, p-07 | 1. Hero: progress ring `4%`, `Current phase`, phase name, a line (`4 cards planned · first one in spec`; busy: `14 of 24 cards done · 1 day ahead`). 2. `WORKING NOW`: avatar, agent name, what it does (`writes PAW-1`, `runs the test copy`). 3. `NEEDS YOU`: count and `Open Desk`. 4. The starter frame (B7): `paw-test.sams-pc.guildwise.run`, project name, "Your starter app is running. The team builds from here." 5. `Next up`: the first four cards (ref and title). | new project (all five); busy project (1 to 3 only, no frame, no Next up) |
| Board | w-13 | Columns Spec, Build, Review, Test, Done with counts; card: ref, avatar, title, `Needs you` chip | empty column: `Nothing here yet` |
| Stack and tools | w-14 | Left: `Built with` (starter name, its why, part chips, button `Ask Ada to change it`); `Tools on Sam’s PC` (subtitle `Atlas keeps these up to date`; rows: tool, size, `Installed`; a tool waiting: `Waiting for you` + `Decide`). Right: `Code` (Repository, Access "GitHub sign-in on Sam’s PC. No keys.", Commits as, Main branch "Protected. Merges ask you, with a passkey."); `Team on this project` (chips, button `Team`) | populated only |
| Where it runs | w-15 | Three cards: `Test copies` / `Ready` / "One per card, on Sam’s PC. You click through a change before approving it."; `Test site` / `Later` / "A shared address for people you invite. Not set up yet."; `Live site` / `Later` / "Atlas offers hosting choices with costs when version 1 is ready." Then the callout "You do not need to decide hosting today. The team builds and tests on this computer until you say “go live”." | never live (above); live project (prototype SHOP): test site `uat.shop.northwind.dev` chip `Healthy`, live site `shop.northwind.dev · version 1.4.2` chip `1.4.2`, no callout |

**Not drawn anywhere:** a go-live action or button, the hosting step, an empty Overview (no cards), no detected stack, a
test copy that is starting or failed, a project with no repository, loading and error states for the three new tabs.
Following the B4/B6/A8b rule (ledger fcf7c081, 42cd7525), every undrawn word goes into one words file (5.9), built only
from drawn words and existing app words, and is listed in the card thread for the owner.

### 2.2 Conflicts between the sources (decisions taken here)

1. **"Test site (the test copy with an address, from B7)"** (card requirement 5). w-15 draws the test site as "A shared
   address for people you invite"; B7's address is owner-only. These are two things: B7's address belongs to **Test
   copies** (and the Overview frame); **Test site** is today's environment with role `test` (`ROLE_TITLE.test` in
   `environments/model.ts`, the GWP-95/96/113 test sites). The design shows each where w-15 puts it. If the owner means
   otherwise, only `whereItRuns()` in 5.6 changes. (B7's landed report says the same: its addresses are for "the starter
   and card test copies", and w-15's Test copies card is D6's.)
2. **Four tabs vs. the old Backlog and Pull requests tabs.** The AC says four tabs. Backlog and Pull requests are not
   drawn. Decision: the main tab row has exactly the four drawn tabs. A `More` menu at the end of the row opens the
   other project pages. On a page that is not one of the four (Backlog, Pull requests, PR replay), the row shows the four
   tabs and one more selected tab with that page's name, so the user can see where they are and the existing unit tests
   that look for a selected `Backlog` or `Pull requests` tab keep passing.
3. **Addresses.** The app uses `/p/:projectKey/<tab>`, and hundreds of links, breadcrumbs, `g b` and E2E specs point at
   `/p/KEY/board`. Decision: keep the app's scheme. Overview `/p/KEY`, Board `/p/KEY/board` (unchanged), Stack and tools
   `/p/KEY/stack`, Where it runs `/p/KEY/where-it-runs`. The design's own addresses redirect to them
   (`/project/KEY[/board|/setup|/env]`, plus `/p/KEY/setup`, `/p/KEY/env`), so a link copied from the prototype works.
4. **Projects list landing.** w-10 suggests that a click on a project opens the Overview. The Projects page is not D6's
   board, and E2E specs and video scripts open projects through the board. Decision: the Projects list keeps linking to
   `/p/KEY/board` in this card. D2 Home's `Open project` (and a later w-10 card) can point at `/p/KEY`. Note in the thread.
5. **"Atlas"** is the prototype's DevOps agent. Real organizations name their DevOps agent differently. The words use
   `{devops}`: the name of the DevOps agent of the project's computer, falling back to "The team" when there is none.

### 2.3 What exists today, and what each tab can read without a new endpoint

| Need | Existing source |
| --- | --- |
| Project, key, name, type | `useProjects()` (find by key), `useProject(id)` (detail: `repos`, `environments`, `members`) |
| Board data and actions | `pages/Board.tsx` with `useBoard`, `BoardView`, filters, mobile sheets, `RunList` |
| Phase progress | `usePhases(id)`: `PhaseSummaryDto {name, status, memberCount, resolvedCount}` |
| Working now | `useRunningShifts()`: `ShiftDto {agentName, cardRef, stage, status}` (filter by the project's card refs) |
| Needs you | `useDesk({ projectId })` (open items) |
| Next up | `useBoard(id)`: first open cards in column order |
| Detected stack, tools per computer | `useProject(id).environments[]`: `{workstationName, state, report: {stacks[{id,name,repo}], tools[{stack,tool,status,version}], summary}}` (`devops/environment.ts`) |
| Starter (Built with) | B1 `starterById(id)` (`packages/shared/src/stacks`), merged. Which starter a project uses is stored by B4 (5.8) |
| Repositories, access, commits as | `useProject(id).repos`, `useCommitAs(id)` |
| Team on this project | `useAgents(projectId)` |
| Test copies | `useRuns({projectId})`: `RunEnvDto {purpose, cardRef, state, expiresAt, lastError}`; `useRunPlanOverview(id)` (start steps known, computers) |
| Test site and live site | `useSetupState(id)`, `useEnvStatus(id)`, `usePlacesApi(id)`, `allEnvironments`, `roleOf`, `cardInfo`, `hostOf` |
| Hosting step | `components/environments/EnvironmentDialog` with `initialRole="live"` (what for, where it runs, server, host, domain) |
| Address of a copy (B7, **landed**) | `api/queries/copy-addresses.ts`: `useCopyAddresses(projectId, enabled)` → `CopyAddressDto[]` (403/404 not retried, polls 5 s while one is `waiting`, else 60 s) and `useIsOwnerCached()` (owner check from the cached `me`, no request). `@aom/shared` `copy-address`: `CopyAddressDto {id, projectId, kind: 'starter'\|'card', card: {id, ref}\|null, url, host, computerName, state: 'empty'\|'waiting'\|'running'\|'failed', failure: {code, detail}\|null, canRetry, updatedAt}`, `copyFailureText(code, {computer, detail})`, `COPY_ADDRESS_WORDS`. `components/copy-address/CopyAddress.tsx`: `StarterCopyAddress({projectId, projectName})` (owner-gated, finds `kind === 'starter'`, draws `CopyAddressFrame`), `CopyAddressFrame`, `CopyAddressTile`, `CardCopyTile`. **There is no `row` variant**; `AddressLink` and `CopyButton` are private to that file |
| Gated list of project pages (D1, **landed**) | `useNav().moved` from `components/shell/useNav.ts` → `buildNav(...).moved`, `group === 'project'`: `board`, `backlog`, `environments` (code projects, not in the Business view), `research` (published notes or started as research) |
| Ada (D1, **landed**) | `AppShell`: an Owner's Ada is `/ceo-chat` when the chief of staff is live (`useCeoStatus`: hired, has an agent, state not `disabled`/`none`), else `/org/ceo` |
| Tool waiting on the Desk | B2 `useTools().waiting` (if merged) |

So **no new server endpoint is needed.** One optional, additive server field is needed for "Built with" on projects
started from a plan (5.8). Nothing on the server calls a model or stores a sign-in.

### 2.4 Code facts that shape the design

- `ui/Tabs` renders `role="tab"` buttons and leaves navigation to the caller. `ProjectTabs` navigates to
  `/p/KEY/<id>` and hides Pull requests unless a repository is PR-only.
- `Board.tsx` owns the header (name, `KEY · type · N open · N blocked · spend` with `board-spend`, Pause, Archive,
  Settings, New card, the phone `project-actions-open` sheet). Board tests (`board-spend`, `mobile-board`,
  `project-pause`, `repo-less`, `usage-limit-banner`, `archive`) depend on these test ids and texts.
- Board resolves the key: loading, error, an interest's hidden project (redirect), not found. The new tabs need the
  same resolution.
- Board renders B7's `<StarterCopyAddress projectId projectName />` right under `ProjectTabs` (`Board.tsx` near line 298).
  No unit test or E2E spec mounts Board to find the frame (`copy-address.test.tsx` mounts `StarterCopyAddress` alone;
  `e2e/tests/copy-address.spec.ts` uses the API only), so moving it is safe. B7 also draws the frame on the ready screen
  (`pages/new-project/SettingUp.tsx`) and the tile on Desk items; those stay.
- `/p/KEY/environments` is the full Environments page (DevOnly in the Business view). It shows hosting, servers and keys
  at once. It stays as the old way, reachable from `More`.
- D1's phone shell: the tab bar (`MobileTabBar`) is the last child of the app frame, **under** the scrolling area
  (`index.css`, the rule above `--app-bottom-inset`), so page content needs no bottom padding for it.
  `--app-bottom-inset` is only for `position: fixed` things (Board's FAB, toasts). Projects is active on `/p/*` in both the
  sidebar (`nav-config`) and the phone tab bar.

## 3. Options

### 3.1 Page structure

| Option | Verdict |
| --- | --- |
| A. One `ProjectPage` route with nested child routes per tab (`<Outlet>`), Board moved inside | Clean, but it moves Board's header into the layout and changes Board's render tree, which most board tests mount directly. Too much churn for the regression criteria. |
| **B. A shared `ProjectFrame` (key resolution, header, tabs) used by the three new pages; Board keeps its body and swaps its header for the same shared header** | **Chosen.** Each tab stays a plain route element (`/p/KEY/...`), so a reload opens the same tab. Board keeps its test ids. One header component gives all four tabs the same look. |
| C. Tabs inside one page with `?tab=` | Rejected. The prototype and the AC want an address per tab, and it breaks existing `/board` links. |

### 3.2 Where it runs and the hosting step

| Option | Verdict |
| --- | --- |
| A. Embed parts of the Environments page (places, servers) in the tab | Rejected. It asks for a server and keys on day one, which goes against P6 and the AC. |
| **B. Three read-only status cards (w-15), the callout, and a `Go live` button. The button opens the hosting step on the same tab: a short panel whose action opens today's `EnvironmentDialog` with `initialRole="live"`.** | **Chosen.** Nothing about hosting is in the DOM before the click. The hosting flow that already works is reused, not rebuilt. The step's address (`?step=go-live`) keeps it open across a reload. |
| C. `Go live` asks DevOps for hosting choices on the Desk (the prototype's chat line) | It needs a new agent task and a Desk kind, so it is out of scope. Noted as a possible follow-up in the thread (no backlog item). |

## 4. Recommendation (summary)

Option 3.1 B and 3.2 B. Web only, plus one optional server field when B4 has merged. Four routes, one shared frame and
header, three new tab pages, one words file and one small pure model per tab, so every state is unit-testable without
React. B7's landed components are reused; one small `CopyAddressRow` is added next to them (5.6).

## 5. Design

### 5.1 Routes (`apps/web/src/router.tsx`)

```tsx
{ path: '/p/:projectKey', element: <ProjectOverview /> },
{ path: '/p/:projectKey/board', element: <Board /> },                 // unchanged
{ path: '/p/:projectKey/stack', element: <ProjectStack /> },
{ path: '/p/:projectKey/where-it-runs', element: <ProjectWhereItRuns /> },
// the design's addresses and short aliases
{ path: '/p/:projectKey/overview', element: <ProjectAlias to="" /> },
{ path: '/p/:projectKey/setup', element: <ProjectAlias to="stack" /> },
{ path: '/p/:projectKey/env', element: <ProjectAlias to="where-it-runs" /> },
{ path: '/project/:projectKey', element: <ProjectAlias to="" /> },
{ path: '/project/:projectKey/:tab', element: <ProjectAlias /> },     // board | setup | env → mapped, else ''
```

`ProjectAlias` is a `<Navigate replace>` that keeps `search` and `hash`. Every other `/p/...` route stays as it is (checked
on `5e932444e`: D1 kept them all, and there is no `/p/:projectKey` route yet). Breadcrumbs (`shell/Breadcrumbs.tsx`): add
`/p/:key` → `[Projects, <name>]`, and `/p/:key/stack` and `/p/:key/where-it-runs` → `[Projects, <name> → /p/KEY, <tab
label>]`. Existing crumbs that link to `/p/KEY/board` stay. D1's `projects` entry already matches `/p/*` (sidebar and phone
tab bar), so the active state needs no change.

### 5.2 Tabs (`components/ProjectTabs.tsx`, rewritten, same export)

```ts
export type ProjectMainTab = 'overview' | 'board' | 'stack' | 'where-it-runs';
export type ProjectExtraTab = 'backlog' | 'pull-requests';
export const PROJECT_TABS: { id: ProjectMainTab; label: string; path: (key: string) => string }[] = [
  { id: 'overview', label: 'Overview', path: (k) => `/p/${k}` },
  { id: 'board', label: 'Board', path: (k) => `/p/${k}/board` },
  { id: 'stack', label: 'Stack and tools', path: (k) => `/p/${k}/stack` },
  { id: 'where-it-runs', label: 'Where it runs', path: (k) => `/p/${k}/where-it-runs` },
];
export function ProjectTabs(props: { projectKey: string; projectId?: string; active: ProjectMainTab | ProjectExtraTab })
```

- Renders `<Tabs label="Project sections" prefix="project">` with the four tabs (test ids `project-tab-overview`,
  `project-tab-board`, `project-tab-stack`, `project-tab-where-it-runs`). When `active` is an extra tab, it adds one
  more tab with that page's name (`Backlog` / `Pull requests`, test ids as today), selected.
- After the tab list, outside its scroll area, a `More` menu (`ui/Menu`, button `aria-label="More project pages"`,
  `data-testid="project-more"`) with links: Backlog, Pull requests (only when a repository is PR-only, as today), Archive,
  Environments, Research, Project settings. D1 has landed: build Backlog, Environments and Research from
  `useNav().moved.filter((m) => m.group === 'project' && m.id !== 'board')` so the gating stays in one place
  (Environments: code projects outside the Business view; Research: published notes or started as research), and add
  Archive (`/p/KEY/archive`), Pull requests (today's PR-only rule) and Project settings (`/projects/:id/settings`)
  locally. `useNav` reads the project from `useCurrentProject` (the URL), so it is the same project the tabs show.
- The callers stay the same: Backlog (`active="backlog"`), PullRequestsPage, PrReplayPage and PrReplayDetailPage
  (`active="pull-requests"`), Board (`active="board"`).
- The tab panel: each page wraps its body in `<div role="tabpanel" id={panelId('project', active)} aria-labelledby=...>`.

### 5.3 Shared frame (`components/project/ProjectFrame.tsx`, `ProjectHeader.tsx`, `useProjectByKey.ts`)

`useProjectByKey(key)` returns `{ state: 'loading' } | { state: 'error', error, retry } |
{ state: 'interest', interestId } | { state: 'missing' } | { state: 'ok', project }`. This is Board's current logic, moved
here. Board uses it too, with no change in behaviour or words.

`ProjectHeader({ project, sub?, actions?, documentTitle })` is Board's `PageHeader` block taken out of `Board.tsx`
unchanged: title = name, sub = `KEY · type` plus whatever the caller adds (Board adds open, blocked and the
`board-spend` span), actions = Pause, Archive, Settings and `New card` on desktop, and the `project-actions-open` sheet
on the phone. Keep every test id and text. Add the key chip (`KeyChip` from `shell/ProjectSwitcher.tsx`) in front of the
title, as drawn. The Board-only `PhaseFilter` and `RunBranchDialog`/`RegressionDialog` stay Board's (passed in
`actions`).

`ProjectFrame({ projectKey, tab, children(project) })`, used by the three new pages, does this:

- loading: `PageHeader` with a skeleton title and a `PageSkeleton`;
- error: `ErrorBox` with retry;
- interest: `<Navigate to=/interests/:id>` (as Board);
- missing: the prototype's state, `EmptyState` title "No project with the key {KEY}", action `All projects` → `/projects`
  (`data-testid="project-missing"`);
- ok: `setLastProjectKey`, then `ProjectHeader`, `ProjectTabs`, the existing banners (`ProjectPausedBanner`,
  `UsageLimitBanner`, `PlatformPauseBanner`, as on Board), then `children(project)` in the tab panel.

### 5.4 Overview (`pages/project/ProjectOverview.tsx`, `pages/project/overview-model.ts`)

Pure model:

```ts
export interface OverviewVm {
  progress: { pct: number; label: string; name: string | null; line: string };
  working: { agent: string; initials: string; doing: string; to?: string }[];
  needsYou: number | null;          // null while loading or failed
  nextUp: { ref: string; title: string }[];
  empty: boolean;                   // no cards at all
}
export function overviewOf(i: { phases; board; shifts; runs; devops: string | null; projectKey }): OverviewVm
```

Rules:

- **Progress.** The current phase is the newest phase whose status is not completed. With one:
  `pct = round(resolvedCount / memberCount * 100)` (0 when it has no cards), label `Current phase`, name = phase name.
  Without a phase: all cards on the board (`pct = done / total`), label `Current phase`, name = `W.noPhase`.
  Line: when no card is done, `${total} cards planned · first one in ${firstStage.toLowerCase()}`, as drawn. Otherwise
  `${done} of ${total} cards done` (the drawn busy line without "1 day ahead", which has no data).
- **Working now.** Running shifts (`status !== 'ended'`) whose `cardRef` starts with `KEY-`, one row per shift:
  `doing = W.doing[stage] + ' ' + cardRef` (spec/investigate/design → "writes", build → "builds", review → "reviews",
  test → "tests", finalize → "finishes"; others → "works on"), linking to `/cards/<ref>`. Then, when a test copy of the
  project is live (`useRuns`), one row `{devops} · runs the test copy` (drawn). None: `W.nobodyWorking`.
- **Needs you.** `useDesk({ projectId }).data.items.length`, the drawn label `NEEDS YOU`, the count, and `Open Desk`
  (→ `/desk`).
- **Starter frame (B7, landed).** Render B7's `<StarterCopyAddress projectId={project.id} projectName={project.name} />`
  as it is. It already asks only for the owner (`useIsOwnerCached`), picks the `kind === 'starter'` address, draws
  nothing for `empty`, a missing address or a 403, and draws B7's running, waiting and failed (with `Try again`) states.
  Do not wrap or re-implement it. **Remove it from `Board.tsx`** (the line under `ProjectTabs`, and its import); leave
  `SettingUp.tsx` (ready screen) and the Desk tile as they are.
- **Next up.** The first four cards that are not Done, in board column order and rank, as `ref` + title links.
  Hidden when there are none.
- **Layout (w-12).** Row 1: three columns `1.3fr 1fr 1fr`: the dark hero (ring in lime, using the GW2-05 tokens), the
  `Working now` stat and the `Needs you` stat. Row 2: two columns, the frame and `Next up`. When the frame draws nothing
  (no starter address, not the owner, the busy variant), `Next up` takes the row. `StarterCopyAddress` returns `null` in
  those cases, so lay row 2 out with a CSS grid that collapses an empty cell (for example `grid-cols-1
  md:grid-cols-[repeat(auto-fit,minmax(0,1fr))]`), not with a fixed two-column grid.
- **States.** Loading: skeleton per block (each block loads on its own, so one slow query does not blank the page).
  Failed: one block shows `ErrorBox` with retry, and the others still render. Empty project (no cards and no phase):
  the hero and the stats are replaced by Board's existing empty state ("No cards yet", "Create the first card, or bring
  work in from Jira or GitHub.", `New card`), the same words the Board tab shows.

### 5.5 Board (`pages/Board.tsx`)

Only the header, the tabs and the B7 frame change: `useProjectByKey`, `ProjectHeader` (with the Board extras),
`ProjectTabs active="board"` (now four tabs and More), and the `StarterCopyAddress` line moves to the Overview (5.4).
Everything else is untouched: filters, sheets, `RunList`, `BoardView`, empty state, FAB (it keeps its
`--app-bottom-inset` offset and the `pb-20 md:pb-0` wrapper that clears it). The `Nothing here yet` column text is
`BoardView`'s job. Check that an empty column shows it, and add it there if it does not (the drawn word).

### 5.6 Where it runs (`pages/project/ProjectWhereItRuns.tsx`, `pages/project/where-model.ts`, `pages/project/copies.ts`)

Pure model:

```ts
type Chip = { label: string; tone: Tone };
export interface PlaceCardVm { id: 'copies' | 'test-site' | 'live-site'; title: string; chip: Chip; text: string;
  rows?: CopyRowVm[]; action?: { label: string; to: string } }
export interface CopyRowVm { ref: string | null; state: 'starting' | 'running' | 'failed'; reason: string | null;
  stopsAt: string | null; address: CopyAddressDto | null }
export function whereItRuns(i: { runs: RunEnvDto[]; plan: RunPlanOverview | null; setup: SetupStateDto | null;
  status: EnvStatusDto[]; places: PlaceVm[]; copies: CopyAddressDto[]; computers: string[];
  devops: string | null }): { cards: PlaceCardVm[]; everLive: boolean }
```

`pages/project/copies.ts` is the one adapter to B7: `addressOf(run, copies)` returns the `CopyAddressDto` whose
`card?.ref === run.cardRef` for a card copy, or the `kind === 'starter'` one for the starter copy (purpose `manual`),
else `null`; an address in state `empty` counts as `null`. The page reads `useCopyAddresses(project.id,
useIsOwnerCached())`, so a member makes no request and gets `[]` (rows without an address, as before B7). A 403 also
gives `[]`.

**Test copies** (`data-testid="where-copies"`), text as drawn: `One per card, on ${computers}. You click through a
change before approving it.` (computers joined with " and "; none known: "on your computer").

| State | When | Chip | Extra |
| --- | --- | --- | --- |
| Ready (drawn) | start steps known (`plan.projectPlan`, or a starter copy), nothing failed | `Ready` green | live copies listed as rows |
| Not set up | no start steps | `Not set up` (existing TestCopiesCard word) | existing callout "Card tests need your start steps." with `Set them up` → `/p/KEY/environments#start-steps` |
| Starting | a copy is `requested`, `preparing` or `starting` | `Starting` amber | row: `W.copyStarting` |
| Failed | the newest copy is `failed` | `Failed` red (existing word) | row: the reason (see below) and the card link |

Each row: the card ref (link `/cards/<ref>`, or "Starter" for the starter), the state, `W.stops(expiresAt)` ("Stops at
14:30", or "Stops when the card is done" when there is no expiry, the existing TestCopiesCard word), and the address,
**only from B7**, through a new `CopyAddressRow({ address })`.

`CopyAddressRow` (B7 shipped no row variant; its report 5.6 describes one): add it as an export of
`components/copy-address/CopyAddress.tsx`, next to `CopyAddressFrame`, so it can reuse the file's private `AddressLink`
and `CopyButton` (do not copy them). One line, `data-testid="copy-address-row"`, `data-state={address.state}`:

- `running`: lock icon, `AddressLink` (host, opens in a new tab), `CopyButton`;
- `waiting`: lock icon and the host in muted text, no link and no Copy (as the frame);
- `failed`: `copyFailureText(failure.code, { computer: computerName, detail: failure.detail })` (B7's sentence);
- `empty` or no address: nothing.

The row reason for a failed copy is B7's failure sentence when the row has a failed address, else the first line of the
run's `lastError` (300 characters). A member (not the owner) sees the rows without any address, never a hint that one
exists.

**Test site** (`where-test-site`): the environments with `roleOf(...) === 'test'`.

- None (drawn): chip `Later` (neutral), text `A shared address for people you invite. Not set up yet.`
- One: chip and tone from the existing `cardInfo(...)`/`SERVER_CHIP` (for example `Healthy` green as in the prototype,
  `Updating` amber, `Failed` red). Text `A shared address for people you invite. ${hostOf(appUrl)}` as the prototype draws
  it, with the host as a link. Failed: `cardInfo`'s failure sentence.

**Live site** (`where-live-site`): the environments with role `live`.

- None (drawn): chip `Later`, text `${devops} offers hosting choices with costs when version 1 is ready.` Then the drawn
  callout (`where-not-yet`): "You do not need to decide hosting today. The team builds and tests on this computer until
  you say “go live”." Under it, for a user who may change environments (`setup.canEdit`), the button `Go live`
  (`data-testid="go-live"`). Others see the callout only.
- One: text `${host} · version ${version}` and chip = the version (green), as in the prototype. Waiting and failed:
  `cardInfo` chips and sentences. No callout and no `Go live`.

**Hosting step** (`where-hosting`): shown only when the URL has `?step=go-live` and no live site exists. `Go live` sets
the parameter (push, so Back closes it). The panel has the heading `W.goLiveTitle`, one sentence `W.goLiveText`, the
button `W.chooseHosting`, which opens `<EnvironmentDialog projectId state={setup} initialRole="live" onClose
onAdvanced={() => navigate('/p/KEY/environments')} />`, and `Not now`, which removes the parameter. When the dialog has
saved a live environment, the live card shows its state and the panel goes away. The panel and the dialog are the only
places on this tab where host, domain, server, address or sign-in fields can exist. **Test:** before the click, no
`textbox`, `combobox` or text matching `/host|domain|server|ssh|sign[ -]?in|password|key/i` is inside the `main`
element apart from the three drawn sentences (they do not match). Run this check with no copy addresses (`[]`): a
running copy's row shows a host name by design, which is the test copy's address, not a hosting question.

Layout: three cards in a row (`cols3`), the callout under them, then the hosting step. Phone: one column.

Page states: loading (three skeleton cards); setup-state error (`ErrorBox` for the test-site and live-site cards, while
the test copies card still renders from `useRuns`); a project without repositories (`traits.usesRepos` false): one
`EmptyState` with `W.noCodeWhere` instead of the cards.

### 5.7 Stack and tools (`pages/project/ProjectStack.tsx`, `pages/project/stack-model.ts`)

Read-only. Two columns (w-14); one on the phone.

**Built with** (`stack-built-with`), source in order:

1. `detail.builtWith` (5.8), the project's chosen B1 starter: title `starter.name`, text `starter.why`, chips
   `starter.parts`.
2. Otherwise the stacks DevOps found: `environments[].report.stacks`, deduplicated by id, title = names joined with
   " · ", one chip per repository (`repo`), and no why line.
3. Waiting: no stacks yet, and an environment is `preparing`: `W.stackChecking`.
4. Failed: the environment is `failed` or `needs_access`, with no stacks: its `summary` and a link `W.seeDetails` →
   `/projects/:id/settings#environment` (the existing panel and its fixes).
5. Empty (no detected stack, AC): `W.stackUnknownTitle` / `W.stackUnknownText`. A project with no repository:
   `W.noCode`.

Action `Ask Ada to change it` (drawn): for the organization's Owner with a live chief of staff, a link to `/ceo-chat`. Use
the same rule as D1's `AppShell` (owner, `useCeoStatus(owner)` with `hired`, an `agent` and a state that is not `disabled`
or `none`). It is hidden for everyone else (D1 sends an Owner without a live chief of staff to `/org/ceo`, which is not a
place to ask for a change, so the button is not shown then).

**Tools on {computer}** (`stack-tools-<workstationId>`), one card per entry of `environments[]`, title
`Tools on ${workstationName}`, subtitle `${devops} keeps these up to date` (drawn with Atlas). Rows from `report.tools`:
`tool` and `version`. Status → chip: `ok` and `installed` → `Installed` (drawn, green). `missing` or `needs_access` with a
matching tool request on the Desk → `Waiting for you` (drawn) + `Decide` → that Desk item (B2's `useTools().waiting`,
matched by label). Otherwise → `W.toolMissing` (amber). `failed` → `W.toolFailed` (red) with `detail` as the title. Sizes
are drawn (58 MB) but no source holds them today: show a size only if a later B2 field has it. No environments:
`W.noComputerYet`. An environment with no tools: `W.noToolsYet`.

**Code** (`stack-code`), one block per active repository: `Repository` (`owner/name` from the normalized remote, or the
local folder name), `Access` (`W.access(method, host, computer)`: a host sign-in reads like the drawn "GitHub sign-in on
Sam’s PC. No keys."; SSH reads `W.accessSsh`), `Commits as` (`useCommitAs`: name, or `W.notSet`), `Main branch` (the
working branch; the drawn sentence "Protected. Merges ask you, with a passkey." only when the project's merges need the
owner's passkey approval (C1/C3 setting); otherwise `W.mergesFollowRules`). No repository: `W.noCode`.

**Team on this project** (`stack-team`): `useAgents(projectId)` (active, not the chief of staff), chips with face and
name. Button `Team` → `/agents`. None: `W.noTeamYet`.

### 5.8 Server (optional, only when B4 has merged)

Add to `ProjectDetailResponseSchema` (`packages/shared/src/api/projects.ts`):

```ts
/** The starter the project was started with (B4's plan, frozen at "Start the project"); null when it was not made from a plan. */
builtWith: z.object({ starterId: z.string() }).nullable().default(null),
```

Fill it in the project detail read (`apps/server/src/routes/projects.ts`/its query) from B4's `project_plan_drafts`
(state `started`, `project_id = :id`, `plan.builtWith.chosen`), only if it is a B1 starter id. The value is an id, not a
secret. Add a route test: the field is present and holds only `{starterId}`. If B4 has not merged when D6 is built, leave
this out, use source 2 in 5.7, and say so in the thread.

No other server change. Nothing calls a model, and nothing stores a sign-in.

### 5.9 Words (`apps/web/src/pages/project/words.ts`)

All drawn words are used as written in the components. This file holds only the undrawn ones, for the owner to change
in one place (same rule as B4/B6/A8b), and they are listed in the card thread. B7's words (`COPY_ADDRESS_WORDS`,
`copyFailureText`) are used from `@aom/shared` as they are, not copied here.

```ts
export const W = {
  noPhase: 'No phase yet',
  nobodyWorking: 'Nobody is working on it right now.',
  doing: { spec: 'writes', investigate: 'writes', design: 'writes', build: 'builds', review: 'reviews',
           test: 'tests', finalize: 'finishes', other: 'works on' },
  copyStarting: 'The test copy is starting.',
  stops: (t: string | null) => (t ? `Stops at ${t}` : 'Stops when the card is done'),
  goLive: 'Go live',
  goLiveTitle: 'Go live',
  goLiveText: 'Choose where the live site runs. Nothing changes until you save.',
  chooseHosting: 'Choose hosting',
  notNow: 'Not now',
  noCodeWhere: 'This project has no code, so nothing runs anywhere.',
  stackChecking: 'Checking what it is built with…',
  stackUnknownTitle: 'Not known yet',
  stackUnknownText: 'This shows once the code is on a computer and has been checked.',
  seeDetails: 'See details',
  noCode: 'This project has no code.',
  toolMissing: 'Missing',
  toolFailed: 'Failed',
  noComputerYet: 'No computer has this project yet.',
  noToolsYet: 'No tools needed yet.',
  accessSsh: (computer: string) => `SSH key on ${computer}.`,
  notSet: 'Not set',
  mergesFollowRules: 'Merges follow the project’s merge rules.',
  noTeamYet: 'No one works on this project yet.',
  devopsFallback: 'The team',
} as const;
```

When B4's `pages/new-project/words.ts` has landed, import the stack and tools words it shares (for example
"Trusted list" and the access sentence) from there instead of copying them.

### 5.10 Phone (p-07)

`useIsMobile()` (below 768 px): the same header (key chip, name, `New card`, and the actions sheet already in
`ProjectHeader`). The tab row scrolls sideways (`Tabs` already has `scroll-fade-x`), and `More` stays visible at the end.
Each tab is a single column: Overview in the order hero → Working now → Needs you → frame → Next up (as p-07).

D1's phone tab bar sits **under** the scrolling area, not over it (`index.css`), so the three new tabs add **no** bottom
padding and do not use `--app-bottom-inset` (they have no fixed element). Only `position: fixed` things use it, as Board's
FAB already does. No horizontal scroll at 390 px (test with the `mobile-board.test.tsx` pattern).

### 5.11 Old way

No route is removed. `/p/KEY/board`, `/backlog`, `/archive`, `/pull-requests(/replay(/:id))`, `/research`,
`/phases/:n`, `/environments` and `/projects/:id/settings` behave as today and are reachable from `More`. Terminal
installer, SSH keys and single-agent hiring are not touched (`Team` → `/agents`). B7's ready-screen frame and Desk tile
are not touched.

## 6. Assumptions about dependencies, checked against `5e932444e`

| # | Assumption | Dependency | Result on the landed code |
| --- | --- | --- | --- |
| 1 | D1 keeps every `/p/:projectKey/*` route; Projects is active on `/p/*`; it renders the phone tab bar with `--app-bottom-inset`; Ada is `/ceo-chat` for an Owner with a live chief of staff | GWP-234 | **Partly revised.** Routes kept (`router.tsx`), Projects active on `/p/*` (`nav-config.ts`, `MobileTabBar.tsx`), Ada as assumed (`AppShell.tsx`: `ceoLive ? '/ceo-chat' : '/org/ceo'`). But the tab bar sits under the scrolling area, so pages need no bottom padding; `--app-bottom-inset` is for fixed elements only. 5.10 no longer asks the new tabs to copy Board's `pb-20 md:pb-0`; 5.7 names D1's exact Ada rule |
| 2 | D1 exposes `buildNav(...).moved` with a `project` group (board, backlog, environments, research) and today's gating | GWP-234 | **Holds.** `MovedEntry.group === 'project'`, gating in `buildMoved`, inputs in `useNav()`. 5.2 now names `useNav().moved` |
| 3 | B7 ships `useCopyAddresses(projectId)` → `CopyAddressDto[]`, 403 for non-owners, and `CopyAddress` with `frame` and `row` variants | GWP-237 | **Revised.** The hook and DTO hold (`useCopyAddresses(projectId, enabled)`; `failure` is `{code, detail}` read through `copyFailureText`; owner check `useIsOwnerCached`). There is no `CopyAddress` component with variants: B7 ships `StarterCopyAddress`, `CopyAddressFrame`, `CopyAddressTile`, `CardCopyTile`, and no row. 5.4 uses `StarterCopyAddress` as it is; 5.6 adds `CopyAddressRow` in B7's file and the `copies.ts` adapter; the models still take plain data |
| 4 | B7 puts the starter frame on the Board page until D6; D6 moves it | GWP-237 | **Holds.** `Board.tsx` renders `StarterCopyAddress` under `ProjectTabs`; no test mounts Board for it. B7 also draws it on the ready screen, which stays |
| 5 | B7's owner-only address belongs to Test copies and the Overview frame; the w-15 Test site is the role-`test` environment | GWP-237 | **Holds.** B7's report and DTO cover only the starter and card test copies |
| 6 | Until B7 merges, rows show no address and the Overview no frame | GWP-237 | **Holds, and B7 has merged**, so the frame and the address rows are wired directly (5.4, 5.6); no empty-state note for B7 is needed in the thread |

Not dependencies, but used if merged: B4 (`builtWith`, 5.8) and B2 (`useTools().waiting` for `Decide`). Without them:
Built with falls back to the detected stacks, and `Decide` links to `/desk`. B1 is merged (GWP-243).

## 7. Files

New:

- `apps/web/src/components/project/ProjectFrame.tsx`, `ProjectHeader.tsx`, `useProjectByKey.ts`, `ProjectMoreMenu.tsx`
- `apps/web/src/pages/project/ProjectOverview.tsx`, `overview-model.ts`
- `apps/web/src/pages/project/ProjectStack.tsx`, `stack-model.ts`
- `apps/web/src/pages/project/ProjectWhereItRuns.tsx`, `where-model.ts`, `copies.ts`, `HostingStep.tsx`
- `apps/web/src/pages/project/words.ts`, `ProjectAlias.tsx`
- tests (section 9)

Changed:

- `apps/web/src/router.tsx` (5.1), `components/ProjectTabs.tsx` (5.2), `pages/Board.tsx` (5.5, including removing
  `StarterCopyAddress`), `components/shell/Breadcrumbs.tsx` (5.1)
- `apps/web/src/components/copy-address/CopyAddress.tsx`: add the `CopyAddressRow` export (5.6); nothing else in it
  changes
- the callers of `ProjectTabs` only if the new type needs it (`Backlog`, `PullRequestsPage`, `PrReplayPage`,
  `PrReplayDetailPage`)
- optional: `packages/shared/src/api/projects.ts`, the project detail read in `apps/server`, a server route test (5.8)

## 8. Risks

- **Board regression.** Moving the header out of Board is the riskiest step. Do it first, run all board-related tests
  (`board-spend`, `mobile-board`, `project-pause`, `repo-less`, `usage-limit-banner`, `archive`, `backlog`,
  `pull-requests*`, `pr-*`) before adding the new tabs, and keep every test id and text.
- **Two tests assert the old tab set** (`backlog.test.tsx`, `pull-requests.test.tsx`). The extra selected tab (5.2) keeps
  them green. A test that counts the tabs on Board would need updating to four.
- **Hosting words leaking in.** `TestCopiesCard`, `PlacesPanel` and `EnvironmentCard` show servers, keys and places. Do
  not render them on Where it runs; use the model and the existing pure helpers only.
- **B7's file.** `CopyAddressRow` goes into `CopyAddress.tsx`; keep `CopyAddressFrame`, `CopyAddressTile` and the
  helpers unchanged so `copy-address.test.tsx` stays green, and add the row's tests there or in a new file.
- **Polling.** `useRuns`, `useEnvStatus`, `useRunningShifts` and `useCopyAddresses` poll. The Overview uses only the
  queries it needs, and Where it runs uses the Environments page's own queries plus B7's hook (one query key per
  project, shared by the frame and the rows), so no new polling pattern is added.
- **E2E.** No existing spec opens `/p/KEY` or uses the new test ids, `/board` is unchanged, and the B7 spec uses the API
  only, so no `e2e-change` is needed. The new E2E (four tabs, never-live wording, Backlog still opens) is the tester's.
  Tester shifts have no Playwright browser (ledger); report it as not run.

## 9. Acceptance criteria → design → tests

| Criterion | Design | Unit tests (vitest, `apps/web/src/test/`) |
| --- | --- | --- |
| Four tabs, order and labels; own URL; reload keeps the tab | 5.1, 5.2 | `project-tabs.test.tsx`: the four labels in order on each of the four routes; `MemoryRouter` at each address opens that tab selected; clicking navigates; aliases `/project/K/env`, `/p/K/setup` redirect; Backlog page shows the four plus a selected `Backlog` |
| Tabs match w-12 to w-15, s4 words | 5.4, 5.6, 5.7, 5.9 | per tab, populated state: section headings in order and the drawn sentences |
| Board: same cards and actions; old board tests pass | 5.5 | `project-board-tab.test.tsx`: `/p/K/board` shows the same card refs as `useBoard` data and the New card, Pause, Archive and Settings actions, and no `copy-address-frame`; all listed existing tests unchanged and green |
| Stack and tools lists stack and tools; no detected stack shows the empty state | 5.7 | `stack-model.test.ts` (sources 1 to 5, tool chips, waiting with and without B2), `project-stack.test.tsx` (populated, checking, failed, unknown, no code, no computer; Ask Ada only for an Owner with a live chief of staff) |
| Where it runs wording; nothing asks for hosting before go-live | 5.6 | `where-model.test.ts`; `project-where.test.tsx`: never-live shows the three drawn sentences and the callout, and no textbox/combobox or hosting text in `main` |
| Hosting step only after go-live | 5.6 | click `go-live` → `where-hosting` appears, `?step=go-live` in the URL, reload keeps it, `Not now` hides it; a non-owner has no `go-live` |
| Test copy or test site state and address; empty, starting, failed | 5.6, 6 | runs fixtures for running/starting/failed, with B7 addresses (`copy-address-row` running with link and Copy, waiting without link, failed with `copyFailureText`) and without (member: no request, no row address); `copies.ts` matching by card ref and starter; test-site role fixtures for healthy and failed |
| Every drawn empty, waiting and failed state reachable in a test | 5.4 to 5.7 | the cases above plus the Overview: no cards, no phase, nobody working, desk failed, project missing, starter frame present for the owner (B7 address mocked) and absent for a member |
| Phone layout follows p-07 | 5.10 | `project-mobile.test.tsx` (the `mobile-board.test.tsx` pattern): single column, order hero → working → needs you → frame → next up, the tab row scrolls, `More` is reachable, `New card` is present |
| Backlog, Pull requests, PR replay, Project settings open as before | 5.2, 5.11 | `More` menu links for each, gated as today (Environments hidden in the Business view and for research projects, Research only with notes); existing page tests unchanged |
| No server model call, no stored sign-in | 5.8 | server route test (only if 5.8 is built): `builtWith` holds only `{starterId}` |

Run `pnpm --filter @aom/web test` and typecheck (and `@aom/shared` and the one server test if 5.8 is built). Do not run
E2E suites.

## 10. Open points for the owner (card thread)

1. DONE WHEN is empty on the card. A non-blocking question proposes: the acceptance criteria above, plus a manual check of
   each tab against w-12 to w-15 and p-07.
2. `Go live` opens today's live-environment flow (3.2 B). The prototype's alternative, where DevOps puts hosting choices
   on the Desk, needs new agent work and is not in this card.
3. Undrawn words (5.9) are working words, pending the owner's confirmation.
4. The Projects list keeps opening the board (2.2 item 4).
5. Test site vs. B7 address (2.2 item 1).
