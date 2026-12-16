# 2.0 D1: Navigation and shell (design)

## Question

Replace the web app's navigation shell (`apps/web`) with the 2.0 navigation drawn on boards w-02 (desktop) and p-01 (phone), GW2-01-SPEC 5.11 (H1, H2) and `docs/design/v2/GW2-prototype.html`. Every page that leaves the sidebar has to stay reachable (Settings and/or the command palette). No route, page, API or old URL may be removed. Tour, section videos, Business mode and role gating have to keep working.

Sources read: `docs/design/v2/GW2-01-SPEC.md` (sections 4, 5.11, 8), `GW2-02-SCREENS.md` (w-01, w-02, w-03, s-01, s-02, p-01), `GW2-03-DESIGN-NOTES.md` ("Changes to the shell"), `GW2-04-BUILD-CARDS.md` (D1 to D6, suggested order), `GW2-05-DESIGN-SYSTEM.md`, and the prototype source (`GW2-prototype-source.zip`: `src/core.js` `shell()`/`healthSummary()`, `src/app.css` `.side`, `.ni`, `.health`, `.tabbar`, `.fab`).

## Findings

### What the boards and prototype draw

Desktop sidebar (`shell()` in the prototype, w-01/w-02/w-03/s-01), from top to bottom:

1. Org block: org name, `Owner · N projects`.
2. `Ask Ada or search` button with `Ctrl K`.
3. Lime `New project` button.
4. `Home`, `Desk` (lime count badge), `Projects`, `Team`.
5. Section label `BUSINESS`, then `Journeys` and `Apps & forms`.
6. Spacer, then the **health line**: a dot and one line of text, linking to `/settings`. It has three drawn texts: `Everything is running` (green, pulsing), `1 thing to check` (amber), `Setup not finished` (amber).
7. Separator, `Settings`.
8. User row (avatar, name, role).

Phone (`.tabbar`, p-01): a rounded pill holding five tabs, `Home`, `Projects`, `Ada`, `Desk` (red count badge), `Team`, and a separate 56 px lime round **plus** button to its right (`aria-label="New project"`, goes to `/new`). The phone top bar has a Settings icon on the right. Icons in the prototype: home, kanban (Projects), spark (Ada), desk, users (Team), route (Journeys), apps (Apps & forms), settings, plus.

Words. Spec H1 and the D1 build card say "Apps and forms". Every board and the prototype sidebar say **`Apps & forms`**. The page title on w-21 is "Apps and forms". The Card Brief already chose `Apps & forms` as drawn. Owner words that apply here: **Team** (agents) and **Computers** (workstations). **Ada** is the product word for the chief of staff (spec section 4).

Loading and failed states for the shell are **not drawn** on any board (only the three health texts and the empty-org sidebar on w-01). This design adds two minimal states. See "Words this design adds".

### What is in the code today (base `bac67e06c`)

- `components/shell/nav-config.ts` `buildNav()` returns `{ sections: [Work, Organization, Knowledge], footer: [Settings, Organization, Help] }`, which is 25 to 30 entries. Gating: `canManage` hides Intake, CEO, Vaults and Costs. `features` hides Interests and Intake. `business` hides Environments and Releases. Project entries (Board, Backlog, Environments, Research) depend on the current project.
- `components/shell/Sidebar.tsx` `SidebarBody` renders the logo, OrgSwitcher, ProjectSwitcher, the `New card` button, the sections, the footer (with the `setupSlot` "Get started" widget), the user menu and Sign out. `Item` renders a link with the `nav-<id>` tour anchor, a tooltip in the collapsed rail, and three count pills: Desk (`desk-badge`), Workstations (`workstations-badge`, the A24 holds count from `desk.counts.workstationHolds`) and Releases (`releases-badge`). The "Workstations box" of the card is the Workstations entry and its holds pill.
- `components/shell/MobileTabBar.tsx` has these tabs: Desk, Chats (chat drawer, `tab-chats-badge` unread), a centre `+` (Intake or New card, or a "Start something" BottomSheet for an Owner with a live CEO: Intake/New card plus "New chat with <CEO>"), Projects, and More (the full-screen drawer with `SidebarBody`). **There is no CEO tab today.** The Owner reaches the CEO chat through `AskCeoButton` (top bar) and the sheet.
- `AppShell.tsx` composes everything: counts, `buildNav`, the drawer, the palette `ctx` (sections and footer), and `TourProvider navIds` (the ids of the rendered nav entries).
- `components/palette/CommandPalette.tsx` "Pages" group = `sections.flatMap(items) + footer` (minus help). The value is `page <label>`, with no keywords.
- `lib/videos.ts` `navIdForPath()` builds the nav with everything on and returns the id of the last matching entry. `videoForPath`/`videoForNav` map that id to a section video (ids used: board, backlog, environments, research, desk, intake, discovery, boardroom, forms, journeys, capabilities, schedules, projects, agents, org-chart, ceo, org, workstations, releases, integrations, metrics, costs, interests, ledger, documents, vaults, settings, organization, help).
- `lib/tour.ts` `SIDEBAR_ORDER` + `NAV_STEPS` → steps with `target: nav-<id>`, `drawer: true`. The steps are filtered by `navIds`. `HELP` targets `nav-help`. `Tour.tsx` skips a step whose target is missing (line ~342), so the tour does not crash when an anchor goes away. It only shows fewer steps.
- Routes (`router.tsx`): there is **no `/home`, `/team`, `/apps`, `/ada` or `/new`**. `/` is a redirect to the last project's board, or `/projects`. Team = `/agents` (and `/hr`). Apps & forms = `/forms`. Ada = `/ceo-chat` (opens the standing CEO chat, Owner only). New project = the form on `/projects?new=1` (Owner/Admin only).
- The Home page (D2), Settings sections and health overview (D4), Team page (D5) and project tabs (D6) are later cards that depend on D1. D1 points at today's pages.
- Health data that exists on the client without a server change: `useSetupChecklist` (+ `checklistVisible`), `useWorkstations` (`connected`, `lastSeenAt`, `status`, `heldCount`; `offlineNotice()` in `pages/Workstations.tsx` with a 5-minute grace), and `desk.counts.workstationHolds`. `['workstations']` is invalidated by socket presence events (`ws/socket.ts:170`).
- Project sub-pages Backlog, Environments and Research are linked **only from the sidebar** today. The Board links Archive and New card.

## Options considered

1. **Sidebar list only, nothing else** (move entries, keep the header as is). This leaves the ProjectSwitcher and `New card` that w-02 does not draw. It is cheap but does not match the board.
2. **Follow w-02 fully and point each entry at today's pages** (recommended). Header: org block, `Ask Ada or search`, `New project`. Main list as drawn. Health line replaces the Workstations entry, its pill and the Get started widget. Moved pages go into a `moved` list in the nav model, which drives a "More pages" panel on Settings and the palette.
3. **Build Settings sections / the health overview page now.** That is D4's scope, and D4 depends on A2 (preflight checks as data). Rejected.

## Recommendation and design

Option 2. One nav model, three consumers (sidebar/rail/drawer, phone tab bar, palette + Settings panel), so active state, gating, video ids and palette search stay in one place.

### 1. Nav model: `components/shell/nav-config.ts`

Extend `NavEntry`:

```ts
export interface NavEntry {
  id: string; label: string; to: string; icon: LucideIcon;
  match?: (pathname: string) => boolean;
  testId?: string;
  managerOnly?: boolean;
  /** Old names the palette also finds it by (for example "Workstations" for Computers). */
  aliases?: string[];
}
/** A page that left the main menu: listed on Settings and in the palette, grouped. */
export interface MovedEntry extends NavEntry {
  group: 'project' | 'work' | 'organization' | 'knowledge' | 'help';
  /** Project-scoped (active state = Projects, not Settings). */
  project?: boolean;
}
export function buildNav(opts): { sections: NavSection[]; footer: NavEntry[]; moved: MovedEntry[] }
```

`sections` (the main list; the second section has the visible label `Business`):

| id (keep) | label | to | icon (lucide) | match | aliases |
| --- | --- | --- | --- | --- | --- |
| `home` (new) | Home | `/` | `House` | `p === '/'` | |
| `desk` | Desk | `/desk` | `Inbox` | default | |
| `projects` | Projects | `/projects` | `FolderKanban` | `/projects*`, `/p/*`, `/cards/*` | Board |
| `agents` | **Team** | `/agents` | `Users` | `/agents`, `/hr` | Agents, HR |
| `journeys` | Journeys | `/journeys` | `Route` | default | |
| `forms` | **Apps & forms** | `/forms` | `LayoutGrid` | `/forms*` | Forms, Apps and forms |

Section labels: `{ label: 'Main', items: [home, desk, projects, agents], hidden heading }` and `{ label: 'Business', items: [journeys, forms] }`. Add `NavSection.showLabel?: boolean`, or render the first section's heading `sr-only`.

`footer`: just `settings` (label Settings, `/settings`, `Settings` icon). Its match is **Settings-or-moved**: `p === '/settings' || p.startsWith('/settings/') || moved.some(m => !m.project && isActive(m, p))`. Build `moved` first, then the settings entry.

Keep the ids `agents` and `forms`, even though the labels change. Section videos (`videos.ts nav:`), tour anchors (`data-tour="nav-agents"`) and test ids then keep working without a rename sweep. Add `testId: 'nav-home'`, `'nav-team'`, `'nav-apps-forms'`, `'nav-settings'` where useful.

`moved` holds every entry that left, **with the same id, label, match and gating as today**, built from the current code paths. The palette then finds them, and `navIdForPath` still maps their videos:

| group | entries (gating unchanged) |
| --- | --- |
| project (`project: true`) | board (Board, current project), backlog, environments (`hasEnvironments && !business`), research (`hasResearch`). Only when `projectKey`, except board, which falls back to `/projects` as today |
| work | intake (`on('integrations') && canManage`), discovery, boardroom, schedules (Automations) |
| organization | **workstations: label `Computers`**, aliases `['Workstations']`, same match (excluding the Integrations sub-page); org-chart; ceo (`canManage`); org (Roles & workflows); releases (`!business`); integrations; metrics; costs (`canManage`); organization (`/settings/org`) |
| knowledge | interests (`on('interests')`), ledger (`terms.ledger`, aliases `['Ledger']` when the business term differs), documents, vaults (`canManage`, `terms.vaultsPage`), capabilities |
| help | help (`/help`) |

Project-scoped moved entries are matched by Projects (they live under `/p/`), not by Settings. Every other moved entry highlights **Settings** (requirement 6).

`isActive` is unchanged. Keep `OWN_ENTRY` and `WORKSTATION_INTEGRATIONS` as they are for the moved entries' matches.

### 2. Sidebar: `components/shell/Sidebar.tsx`

`SidebarBody`, top to bottom (w-02):

1. Header row (logo and collapse button, unchanged).
2. `orgSlot` (OrgSwitcher, unchanged: it is the org block).
3. **`Ask Ada or search` button** (`Search` icon, `Ctrl K` kbd, `data-testid="sidebar-search"`). It calls a new `onSearch` prop, which opens the palette. In the rail it is an icon with tooltip "Ask Ada or search".
4. **Create button.** For Owner/Admin: lime `New project` → `/projects?new=1` (`aria-label="New project"`). For a Member, who cannot create projects: keep today's `New card` link. Prop: `canCreateProject`.
5. **Remove `ProjectSwitcher` from the sidebar.** w-02 does not draw it. The component file stays because pages import `KeyChip`/`projectTypeLabel` from it. The current project still comes from the URL or the last board opened (`Board.tsx` calls `setLastProjectKey`).
6. `<nav aria-label="Main">`: the sections. The first section has no visible heading. The `Business` heading looks as today (uppercase `text-side-label`) and is `sr-only` in the rail.
7. Spacer (`flex-1`), then **`HealthLine`** (new, see 4), then a separator, then footer `Settings`, then UserMenu and Sign out (unchanged).
8. Remove `WorkstationsPill`, `ReleasesPill`, `NavCounts.releases` and `workstationHolds` from `Item`. `DeskPill` stays. Delete the `setupSlot` prop and its `SetupWidget` use: the health line's "Setup not finished" opens the same checklist dialog.

Collapsed rail (768 to 1023 px, or toggled): the same entries as icons, each wrapped in the existing Radix tooltip with its label (already done by `Item`). The health line is a single dot button with a tooltip carrying its text. The search and create buttons are icons with tooltips. The `Business` divider is a `border-t` as today.

### 3. Phone: `MobileTabBar.tsx` and the mobile top bar in `AppShell.tsx`

Layout as `.tabbar` in the prototype: a rounded pill `<nav aria-label="Primary" data-testid="mobile-tabbar">` with five tabs (`grid-cols-5`), plus a separate 56 px lime round plus button outside the pill on the right. Keep `pb-(--safe-bottom)`, `pl/pr-(--safe-*)`, `md:hidden`, the `useKeyboardOpen` hide, and the `--app-bottom-inset` contract (safe-area test).

| tab | test id | goes to | active when | badge |
| --- | --- | --- | --- | --- |
| Home (`House`) | `tab-home` | `/` | `p === '/'` | |
| Projects (`FolderKanban`) | `tab-projects` | `/projects` | `/projects*`, `/p/*`, `/cards/*` | |
| **Ada** (`Sparkles`) | `tab-ada` | Owner with a live CEO: `/ceo-chat`. Owner without one (not hired, disabled, none): `/org/ceo` | `/ceo-chat*` or `/org/ceo` | unread over the CEO's chats (`chats.filter(c => !c.archived && c.agentId === status.agent.id)`) as `UnreadBadge testId="tab-ada-badge"`, and an in-flight dot `data-testid="tab-ada-working"` (aria-label "Ada is working") while `status.running` is set |
| Desk (`Inbox`) | `tab-desk` | `/desk` | `/desk*` | `tab-desk-badge` (unchanged) |
| Team (`Users`) | `tab-team` | `/agents` | `/agents`, `/hr` | |
| plus (lime, `Plus`) | `tab-new` | opens the **"Start something" BottomSheet** | — | — |

Role gating for Ada (requirement 8): the CEO chat is Owner-only today (`AskCeoButton`, `useCeoStatus(owner)`). For **Admin and Member** the Ada slot shows today's **`Chats`** tab instead (`tab-chats`, opens the chat drawer, `tab-chats-badge` total unread). An Admin or Member never sees an Ada tab that leads to a page they may not use.

Plus button. p-01 draws it as "New project" (prototype `/new`, the 2.0 flow, not built yet). It opens the existing `new-chooser` BottomSheet ("Start something"), extended with these options in order:

1. `New project` (`chooser-new-project`, Owner/Admin) → `/projects?new=1`.
2. Today's option: `Intake` or `New card` (`chooser-intake`, unchanged logic via `intake` prop).
3. `New chat with <CEO name>` (`chooser-ceo-chat`, Owner with a live CEO, unchanged mutation and error text).
4. `Chat with an agent` (`chooser-chat`, opens the chat drawer).

Why a sheet and not a direct link: the old centre button (New card / Intake), the Chats tab (for the Owner, whose Chats slot becomes Ada) and the More drawer all leave the tab bar. One sheet keeps them one tap away, and it is the fallback the card names. **Note this in the card thread.** `aria-label` of the button: "Start something". Lime is allowed here because it is the create action.

Mobile top bar (`AppShell.tsx`, `mobile-topbar`):

- Remove `<AskCeoButton mobile />` (the Ada tab replaces it).
- Add a **Menu** button on the right (`Menu` icon, `aria-label="Menu"`, `data-testid="mobile-menu"`, 44 px). It opens the existing full-screen drawer (`RadixDialog`, `SidebarBody flowing`). With the More tab gone, this is the only way on a phone to reach the org switcher, the health line, Settings, the account menu and Sign out. The tour's `drawer: true` steps keep opening the same drawer through `onDrawer`.
- The prototype draws a Settings icon at that spot. The drawer contains Settings, so the drawn destination is one tap further. Note it in the thread.

### 4. Health line: new `components/shell/HealthLine.tsx` + `components/shell/useShellHealth.ts`

```ts
type ShellHealth =
  | { state: 'loading' } | { state: 'failed' }
  | { state: 'check'; count: number } | { state: 'setup' } | { state: 'ok' };
export function useShellHealth(holds: number | undefined): ShellHealth
```

Inputs, all existing endpoints, no server change:

- `useSetupChecklist(!!orgId)`: the same query key as `SetupChecklistProvider`, so no extra request.
- `useWorkstations({ enabled: !!orgId, refetchInterval: false })`. Add an optional `refetchInterval` to the hook (default stays 5000). The shell must not add a 5 s poll on every page: socket presence events already invalidate `['workstations']`.
- `holds` = `desk.data?.counts.workstationHolds` (the old Workstations pill).

Rules, in this order:

1. Any input pending with no data → `loading`.
2. Any input errored with no data → `failed`.
3. `count = workstations.filter(w => w.status === 'active' && offlineNotice(w) !== null).length + (holds ?? 0)`. If `count > 0` → `check`. Move `offlineNotice`/`OFFLINE_NOTICE_MS` from `pages/Workstations.tsx` to `lib/workstations.ts` (re-export from the page so its tests keep importing it).
4. `checklistVisible(setup)` → `setup`.
5. Otherwise → `ok`.

Render: one row, `data-testid="health-line"` and `data-state=<state>`, with a dot (success with `animate-pulse-soft` for ok; warning for check and setup; neutral for loading; danger outline for failed) and the text. In the rail, the dot only, with a tooltip.

| state | text | action |
| --- | --- | --- |
| ok | `Everything is running` | link `/settings` (as drawn) |
| check | `1 thing to check` / `N things to check` | link `/workstations` (Computers: the offline computers and the holds are shown there) |
| setup | `Setup not finished` | button: `useSetupChecklistUi().setOpen(true)` (the existing Get started dialog; A3 replaces it with `/start`) |
| loading | `Checking…` | link `/settings` |
| failed | `Could not check` | link `/settings` (navigation keeps working: nothing else depends on it) |

Give each state a `title`, for example "Computers: 1 offline, 2 waiting for your approval". The holds count keeps an accessible name, replacing the old `aria-label "Workstations, N waiting for approval"`. D4 will later point every state at the Settings overview.

### 5. Settings: the moved pages

New component `components/settings/MorePagesPanel.tsx`, rendered on `pages/Settings.tsx` directly under the `PageHeader`. Change the header `sub` to "Your picture, notifications, time zone and security, and every page that is not in the main menu."

- Heading `More pages`, sub "Pages that are not in the main menu. Search finds them too (Ctrl K)."
- Data: `buildNav(...).moved`, with the same inputs as the shell. Extract a small `useNav()` hook from `AppShell` (project, canManage, features, business, terms) so Settings, the shell and the palette build the identical list.
- Groups with visible headings: `Current project: <name>` (project group, only when there is a project), `Work`, `Organization`, `Knowledge`, `Help`. **Computers is first in Organization**, so the Workstations page "opens from Settings".
- Each row: `<Link data-testid="settings-link-<id>">`, icon and label. Badges move here: Computers shows `workstations-badge` (holds), and Releases shows `releases-badge` (`useReleaseBadgeCounts(!business)`, the same logic and member rules as today). The shell then no longer calls `useReleaseBadgeCounts`, so the Business view still makes no release-queue request.

### 6. Palette: `CommandPalette.tsx`

- `PaletteContext` gets `moved: MovedEntry[]` and `ada?: { to: string }` (set by the shell for an Owner with a live CEO).
- "Pages" group = main entries + footer + moved (still minus `help`, which is an action) + `Ada` when present (`Sparkles`, keywords `['CEO', 'chief of staff', 'chat']`).
- Each `Item` gets `keywords={[...(e.aliases ?? []), groupLabel]}`. The existing `filter` already searches `value + keywords`, so "Workstations" finds Computers, "Agents" finds Team and "Forms" finds Apps & forms. Moved entries show `hint="Settings"` (or the project key for project-scoped entries). Keep `value` unique: `page <id> <label>`.
- `New card` stays in Actions. Add the action `New project` (`/projects?new=1`, Owner/Admin).

### 7. Shell composition: `AppShell.tsx`

- Use `useNav()` for `{ sections, footer, moved }`. Pass `moved` to the palette. `navIds` for the tour = **rendered** entries only (sections + footer), plus `'health'`.
- `counts` = `{ open, blocking }` (desk) for the sidebar. Pass `workstationHolds` to `HealthLine` through `SidebarBody` (prop `holds`).
- Drawer and sidebar: pass `onSearch={() => setPalette(true)}` and `canCreateProject`. Remove `setupSlot`.
- `useGlobalShortcuts` `go` stays (`g w` → `/workstations` etc.). In `lib/shortcuts.ts` rename the labels `Agents` → `Team` and `Workstations` → `Computers`.
- `Breadcrumbs.tsx` `crumbsFor`: `/agents` and `/hr` → `[{label:'Team'}]`; the `Workstations` crumbs → `Computers` (first crumb `Settings`, linking to `/settings`). The phone title then says Computers. Update `breadcrumbs.test.ts`.
- `components/Layout.tsx` and `components/nav.ts`: no change needed (`INTERESTS_NAV` keeps its test id).

### 8. Tour, section videos, help

- `lib/tour.ts`: `SIDEBAR_ORDER = ['home','desk','projects','agents','journeys','forms','health','settings']`. Add `NAV_STEPS.home` (lands on the current project's board until Home is built), `NAV_STEPS.health` (target `health`, drawer: true: "One line that says whether everything works: computers, setup, approvals waiting…"), and rewrite `projects`, `agents` (title Team), `forms` (Apps & forms) and `settings` ("your account, and every page that is not in the main menu: Computers, Releases, Ledger…"). Remove the steps of moved entries from the order. Their `NAV_STEPS` text can go, or stay unused. Re-anchor `HELP` from `nav-help` to `nav-settings` ("Help is under Settings and in search"). Re-anchor the `setup-checklist` step, if any, to `health`. The step navIds filter and the missing-target skip in `Tour.tsx` mean no crash in any case.
- `lib/videos.ts` `navIdForPath`: iterate `[...sections items, ...footer, ...moved]` (moved last, so the most specific id wins: `/workstations` → `workstations`, `/p/X/backlog` → `backlog`, `/settings/vaults` → `vaults`). `/` → `home` (no video, so `undefined`, which is fine). Video ids stay unchanged because entry ids are kept. `SectionVideo`, `TourVideo`, `GettingStartedVideo` and `pages/Help.tsx` need no change beyond what their tests show.
- `help/articles/getting-started.md`: rewrite **The sidebar** (keep the `{#the-sidebar}` anchor). Describe: Home, Desk, Projects, Team; Business: Journeys, Apps & forms; the health line and its states; Settings, which lists every other page (Computers, Releases, Ledger, …) under More pages; the phone tab bar (Home, Projects, Ada for the Owner or Chats, Desk, Team, plus) and the Menu button. Update **Command palette** ({#command-palette}): it finds every page by its new and old name (Workstations → Computers, Agents → Team, Forms → Apps & forms). Also fix the "Get started checklist" section's mention of the sidebar button (it now opens from the health line). Do not edit other articles (Docs needed: no).

### 9. Old URLs, old way

No route is touched in `router.tsx`. `/workstations*`, `/hr`, `/org/workflows/*`, `/settings/vaults`, `/settings/capabilities`, `/releases`, `/deploys`, `/schedules` and `/admin` keep resolving as today, with no new redirects and so no loop risk. Terminal installer and SSH-key setup live on the Workstations (Computers) page, reachable from Settings → More pages, the palette, `g w` and the `check` health line. Hiring one agent stays on `/agents` (Team, in the main menu).

## Words this design adds (not on a board)

- `Checking…` and `Could not check` (health line loading and failed). Not drawn.
- `More pages`, its sub-line, and the group headings on Settings. Settings sections are D4's.
- `Menu` (phone top bar), `Start something` (sheet title, existing), `Chat with an agent` (existing palette action).

Post these in the card thread as the builder's working words, so the owner can change them later without a design round.

## Risks

- **Test churn is large.** About 21 unit test files reference the shell (automations, boardroom, budgets, business-mode, business-terms-walk, card-back-shell, ceo-misc, chat-unread, convert, discovery, help, mobile-shell, palette, releases-badge-shell, safe-area, section-videos, setup-checklist, tour, video-screens, video-step-report, workstation-hold-desk), plus breadcrumbs. Most failures are lookups like `nav-releases`, `nav-workstations`, `tab-more`, `tab-intake` or `setup-widget` in the sidebar. Move those assertions to the Settings panel (`settings-link-*`), the palette or the health line. Do not weaken them.
- **E2E specs** in `e2e/tests` and `e2e/video` click sidebar links (`nav-*`, `tab-more`, role names such as "Workstations" and "Agents"). The builder may not edit them. They are recorded for the tester (`aom e2e-change`). The video recordings (`e2e/video/*`) will need to navigate through Settings → More pages or a direct `page.goto`.
- **Home has no page yet.** `/` still redirects to the last board, so clicking Home lands on the board with Projects highlighted, until D2. Home is active at `/` itself (testable). Note it in the thread.
- **No CEO tab existed.** The Ada tab is new. Its badge counts only the CEO's chats. For a non-Owner the slot stays Chats (role gating). Note it in the thread.
- **Polling.** Do not let the shell poll `/workstations` every 5 s (see 4).
- **Parallel cards.** D2, D4 and D5 depend on D1. GWP-241, 245, 247, 244, 249 and 259 touch Team and Settings pages, but not `nav-config`, `Sidebar` or `MobileTabBar`. `pages/Settings.tsx` gets only one new panel line, so merge conflicts should be trivial.

## Acceptance criteria → design

| Criterion | Where |
| --- | --- |
| Desktop sidebar: exactly Home, Desk, Projects, Team, Business (Journeys, Apps & forms), health link, Settings, in order and wording | §1 table, §2 items 6 and 7 |
| Collapsed rail: same entries as icons with label tooltips | §2 "Collapsed rail" |
| No Workstations box at any width; Computers opens from Settings and palette | §2 item 8, §5 (Computers first), §6 (alias Workstations) |
| Phone: Home, Projects, Ada, Desk, Team, plus; Ada opens the CEO chat with unread/in-flight badge | §3 table |
| Every old sidebar page opens from Settings or palette; old URLs resolve | §1 `moved`, §5, §6, §9 |
| Palette finds new destinations and moved pages by old and new name | §6 (keywords = aliases + group) |
| Active state per top-level entry; project pages → Projects; moved pages → Settings | §1 match column and Settings match |
| Empty, loading and failed shell states; failed fetch does not break nav | §4 states; badges render nothing while loading or failed (`DeskPill` count 0, `UnreadBadge` 0); no-projects user: Projects/Home still work, `/` → `/projects`, sidebar shows `New project` for managers |
| Role-hidden entries stay hidden | §1 `moved` gating unchanged, §3 Ada vs Chats, §2 create button |
| Tour, section videos, Business mode run without errors | §8; Business mode: `business` still drops Environments and Releases from `moved`, and Settings makes no release request |
| Old way reachable (installer, SSH keys, hire one agent) | §9 |
| Shell unit tests updated and passing; typecheck | Risks: test list; test plan below |

## Test plan for the builder (vitest, `apps/web`)

- `nav-config` (new `nav-config.test.ts` or in `business-mode.test.tsx`): ids and labels of `sections` in order (`home, desk, projects, agents, journeys, forms`) with labels `Home, Desk, Projects, Team, Journeys, Apps & forms`; footer `[settings]`; `moved` contents per role. For Member versus Owner, assert that the set of hidden ids (intake, ceo, vaults, costs) matches the old `buildNav` gating. Business drops environments and releases.
- Active state table: `/`→home, `/desk`→desk, `/projects`, `/p/K/board`, `/p/K/backlog`, `/cards/K-1`→projects, `/agents` and `/hr`→agents, `/journeys/x`→journeys, `/forms/x`→forms, `/settings`, `/settings/org`, `/workstations`, `/workstations/x/integrations`, `/metrics`, `/help`→settings.
- Sidebar: the expanded state has exact labels and no `nav-workstations`. The collapsed state has a tooltip per entry. The health line states, driven by MSW handlers: loading, failed (setup or workstations 500), check (one offline computer, or holds = 2), setup, ok. Navigation links are still present when the health fetch fails.
- MobileTabBar: order `tab-home, tab-projects, tab-ada, tab-desk, tab-team, tab-new` for an Owner with a CEO. Ada links to `/ceo-chat` with `tab-ada-badge` and `tab-ada-working`. A Member sees `tab-chats` in that slot. The plus opens `new-chooser` with `chooser-new-project` for managers only.
- Palette: "Workstations" and "Computers" both list Computers. "Agents"/"Team", "Forms"/"Apps & forms" and every moved label are found. Ada appears only for an Owner with a CEO.
- Settings: `MorePagesPanel` lists the moved pages per role. Badges `workstations-badge` and `releases-badge` appear there, with the existing member and business rules from `releases-badge-shell`.
- `navIdForPath`/`videoForPath`: unchanged results for every former sidebar path (section-videos, video-screens).
- Tour: the steps for an Owner follow the new order. No step targets a missing nav id (tour.test).
- Run `pnpm --filter @aom/web test` and `pnpm --filter @aom/web typecheck` (or the repo's equivalents). Do not run the E2E suites.
