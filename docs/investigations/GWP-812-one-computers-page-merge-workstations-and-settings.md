# GWP-812: One Computers page (merge /workstations into /settings/computers)

Design for UAT 205 part 3. Also settles backlog 5e4c95b7 (the uninstall text names a page that has no Retire) and
backlog 89834597 (the Windows `wsl --unregister` step on the Computers page).

## Question

There are two pages called Computers:

- `/workstations` (`apps/web/src/pages/Workstations.tsx`) lists **your own** computers with every action: add, pair,
  cloud computers, details, DevOps log, integrations, approvals, shift limits, disk limits, Works for, Retire, Unpair,
  Move all agents, and removed computers that still hold agents.
- `/settings/computers` (`apps/web/src/pages/settings/SettingsComputers.tsx`) lists **every computer of the
  organization** from the health report, with "Checks on this computer", the safety preset, the offline panel and the
  uninstall panel.

The question is how to make one page that has everything from both, says when checks are expected, sends old
addresses to the new page and changes nobody's rights.

## Findings

### Data and rights today (these must not change)

| What | Source | Who sees or may act | Enforced in |
| --- | --- | --- | --- |
| Own computers, full details | `GET /api/workstations` (`useWorkstations`) | only the caller's own active computers | `routes/workstations.ts:53` (`w.user_id = $1`) |
| All computers of the org, with checks | `GET /api/org/health` (`useOrgHealth`) | every member; `canManage` = own computer or Owner/Admin | `queries/org-health.ts:61-62` |
| Retire | `RetireWorkstationDialog` | button only for Owner/Admin (`useCanManageOrg()`), on own computers and in "Removed workstations with agents" | server `requireOrg(..., { min: 'admin' })`, `routes/workstations.ts:126-141` |
| Unpair | `useUnlinkWorkstation` | own computers only | `unlinkWorkstation` (own) |
| Safety sheet | `SafetyChoice` | own computers (`c.mine`); others get the link to that computer's Approvals page | safety routes answer only the owner |
| Uninstall panel | `UninstallPanel` | `c.canManage` | display only |
| Cloud computers | `CloudWorkstations canManage={useCanManageOrg()}` | Owner/Admin manage | server |
| "Check again" (run the checks) | `POST /api/org/health/check` | from the Settings overview only | server |

The merged page keeps every one of these sources and conditions. It adds no button that calls a route the user
could not reach before. In particular the merged page does **not** add Retire to other members' computers, and does
**not** add "Check again" to the Computers page.

### When checks are expected

- The runner sends its first check report **60 s after it connects** (`PREFLIGHT_FIRST_DELAY_MS`), then **every
  6 hours** (`PREFLIGHT_INTERVAL_MS`), and when asked (`apps/runner/src/doctor/reporter.ts:4-6`).
- An asked check times out after `PREFLIGHT_CHECK_TIMEOUT_MS` = 2 min (`apps/server/src/commands/preflight.ts:17`).
- `workstations.connected_at` exists and is set on every connect (`projections/workstations.ts:112`), but the health
  response does not include it. The health response has `connected`, `preflight` (null = no report),
  `preflightSupport` (`yes` / `unsupported` = runner too old / `unknown` = never connected) and
  `check.{state, requestedAt}`.
- Nothing returns an expected time today. The card allows this one back-end addition.

### Links to `/workstations`

The path is in about 60 places in `apps/web/src`, 10 in `apps/server/src`, the installer templates, the desktop app,
the help articles, What's new entries and docs. The main ones, grouped:

- **Navigation:** `nav-config.ts:78,179,185,227` (moved entry `workstations` and the `WORKSTATION_INTEGRATIONS`
  regex), `AppShell.tsx:82,244`, `Breadcrumbs.tsx:97-113`, `MorePagesPanel.tsx` (uses the nav entry).
- **Desk and other components:** `WorkstationHoldDeskItem.tsx:61,93`, `desk/DevopsParkedBlock.tsx:34`,
  `desk/PasskeyApprove.tsx:20`, `ceo/DeskCeo.tsx:265`, `pages/Desk.tsx:1981`, `pages/CardDetail.tsx:544`,
  `runs/RunPanel.tsx:288,307`, `health/lines.ts:49,50,147,374`, `home/sections.tsx:169`, `BuildSomething.tsx:62`,
  `agents/MoveAgentDialog.tsx:126`, `agents/MoveAllAgentsDialog.tsx:155`, `crew/AiPlanCard.tsx:32`,
  `crew/CrewHireDialog.tsx:118`, `team/HireSheet.tsx:336`, `team/CapacityPanel.tsx:23`,
  `environments/ChooseComputerDialog.tsx:86`, `environments/EnvironmentDialog.tsx:643`,
  `environments/PlacesPanel.tsx:219`, `integrations/IntegrationTile.tsx:231`, `integrations/WorkstationChooser.tsx:25`,
  `orgsettings/MaintenanceComputers.tsx:42`, `shell/RelayOfflineCallout.tsx:32`, `lib/integrations.ts:19`,
  `lib/tour.ts:384`, `pages/Integrations.tsx:59,142,156`, `pages/WorkstationApprovals.tsx:79`,
  `pages/WorkstationDevopsLog.tsx:14`, `pages/settings/SettingsComputers.tsx:61,74,149`,
  `workstations/UninstallPanel.tsx:64`.
- **Help:** `help/page-help-content.ts:1188,1256,1614` (keys), `help/pageHelp.ts:39` (alias), the articles
  `account-security, agents, cloud-workstations, devops-and-hygiene, getting-started, organizations-and-roles, projects,
  troubleshooting, workstations-and-installer` (`.md`), and 16 What's new entries.
- **Server, e-mails and the setup page:** `cloud/mail.ts:19`, `mail/security-notices.ts:62`,
  `runner-gateway/signed-sweep.ts:244`, `push/notifier.ts:615`, `commands/schedules.ts:232`,
  `queries/setup-checklist.ts:345,374`, `queries/setup-hub.ts:65`, `routes/admin.ts:14` (410 "moved to").
- **Installer and desktop:** `installer/render.ts:205`, `installer/templates/common.sh:489,2064,2085`,
  `installer/templates/macos.sh:134`, `apps/desktop/src/main/index.ts:318`.

API paths (`/api/workstations/...` and the `get('/workstations/...')` client calls) are **not** page links and stay
unchanged.

### Uninstall text and RUNNER.md

- `guildwise-admin.cjs:3109` (`retireLines`) and `:3239` say "retire X on <server> in Guildwise (Computers page)".
  Today Retire is only on `/workstations`, so the text is wrong. The tests that pin it are
  `apps/runner/test/admin-uninstall.test.ts:220,254,255,270,273`.
- `docs/RUNNER.md:50` and `:1286` already call the task **"Guildwise HQ runner"** (GWP-777 fixed line 1286). No other
  task name is left. Line 1294 still says "Retire on the Workstations page". Lines 779, 1017, 1180, 4237 and 5197
  name the old page or paths.
- `UNINSTALL_WORDS.retireAfter` and `onWorkstations` (`uninstall-words.ts:160,172`) say "on the Workstations page"
  and link to `/workstations`.

### Backlog 89834597 (Ada's comment): `wsl --unregister guildwise-runner`

`UninstallPanel.tsx:163-175` shows `wsl --unregister guildwise-runner` on Windows whenever the distribution is not
known to be another one. This includes a named runner (`--instance`) and a runner that works as the person.

The Windows installer has **one** dedicated distribution and **one** task for every runner on the PC
(`installer/templates/windows.ps1:21,25`: `$RunnerTaskName = "$AppName runner"`, `$DedicatedDistro =
'guildwise-runner'`). So for a named runner, removing the distribution or the task also removes or stops every other
runner on that PC.

## Options

### A. Where the merged page lives

1. **Keep `/settings/computers`, move the content of `/workstations` into it** (recommended; the card asks for it).
   The page stays inside `SettingsLayout`, as in design boards s-03 and s-04.
2. Keep `/workstations` and redirect settings to it. This is against the card and the design boards.

### B. The per-computer sub-pages (approvals, DevOps log, integrations)

These are full pages (`WorkstationApprovals` is 398 lines), not parts of the list.

1. **Move them to `/settings/computers/:id/approvals`, `/settings/computers/:id/devops-log` and
   `/settings/computers/:id/integrations`, and redirect the old sub-paths there** (recommended). The selected computer
   is kept, no feature is lost, and the breadcrumbs already read "Settings > Computers > …".
2. Redirect every sub-path to `/settings/computers#computer-<id>`. Approvals and the DevOps log would then be
   unreachable, unless they are folded into the card, which is too large for this card.

GWP-813 (it depends on this card) reworks Integrations. It then has one function (`integrationsLink`) and one route
to repoint.

### C. "When checks are expected"

1. **The server adds `checksExpectedAt` (ISO or null) to `HealthComputer`** (recommended). This uses
   `connected_at`, `preflight_checked_at`, `preflight_requested_at` and the runner's two constants, moved to
   `@aom/shared`. The server clock decides, so there is no clock drift in the browser and no extra field to keep in
   step.
2. Web only: say "about a minute after it connects", with no time. This is vague, and the AC asks for when.

### D. Page structure

1. **Own computers come from `useWorkstations`, with the health data joined by id; other members' computers come
   from the health report** (recommended). Each own card is the old `WorkstationCard` (all its actions and details)
   with the health rows, the checks block and the uninstall panel added. Other computers keep today's
   `ComputerCard`. An own computer that does not work for this organization (so it is not in the health report)
   still shows, as on `/workstations` today.
2. Drive everything from the health report and attach the `WorkstationDto` details. This loses own computers that do
   not work for this organization, and the page breaks when health fails.

## Recommendation and design

### 1. Shared constants and the server (`checksExpectedAt`)

- `packages/shared/src/protocol/runner.ts` (next to `PREFLIGHT_CAPABILITY`, or in `preflight/index.ts`): export
  `PREFLIGHT_FIRST_DELAY_MS = 60_000` and `PREFLIGHT_INTERVAL_MS = 6 * 60 * 60_000`. Then
  `apps/runner/src/doctor/reporter.ts` imports them and re-exports them, so `doctor-reporter.test.ts` stays unchanged.
- `packages/shared/src/api/health.ts`: add
  `checksExpectedAt: IsoTime.nullable()` to `HealthComputerSchema`, with the comment "when the next check report is
  due (null: not connected, or its runner cannot report)".
- `apps/server/src/queries/org-health.ts`: select `w.connected_at`, then add a pure, exported, unit-tested function:

```ts
export function checksExpectedAt(
  w: { connected: boolean; connectedAt: Date | null; checkedAt: Date | null; requestedAt: Date | null },
  support: 'yes' | 'unsupported' | 'unknown',
  state: HealthCheckState,
): string | null {
  if (!w.connected || support !== 'yes') return null;
  if (state === 'checking' && w.requestedAt) return iso(new Date(+w.requestedAt + PREFLIGHT_CHECK_TIMEOUT_MS));
  const first = w.connectedAt ? +w.connectedAt + PREFLIGHT_FIRST_DELAY_MS : null;
  if (!w.checkedAt || (first !== null && +w.checkedAt < first)) return first === null ? null : iso(new Date(first));
  return iso(new Date(+w.checkedAt + PREFLIGHT_INTERVAL_MS));
}
```

The result can be in the past (the report is overdue). The web says so. The server changes nothing else about
checks.

### 2. The merged page: `apps/web/src/pages/settings/SettingsComputers.tsx`

Move the pieces out of `pages/Workstations.tsx` into components, without changing their behaviour:

- `components/workstations/WorkstationCard.tsx`: `WorkstationCard`, `CardlessShifts`, `WorkstationRuns`,
  `UnpairImpact`, `useOpenRows`. The storage key stays `${BRAND.storagePrefix}-workstations-open-<user>`, so rows
  people opened stay open.
- `components/workstations/PairDialog.tsx`: `PairDialog` and `pairCommand`.
- `components/workstations/StrandedWorkstations.tsx`: `StrandedWorkstations`.
- `offlineNotice` and `OFFLINE_NOTICE_MS` are already in `lib/workstations.ts`. Point
  `test/workstation-offline-notice.test.ts` there.
- Delete `pages/Workstations.tsx` (only one Computers page exists).

The page, from top to bottom:

1. `PageHeader` with the title "Computers" (`W.computersTitle`), the sub-title and two actions: **Pair with a code**
   (secondary) and **Add a computer** (primary, keeps `data-testid="add-workstation-button"`). The add action opens
   `AddWorkstationWizard` in place, and `?add=1` opens it on load (as `/workstations?add=1` did).
2. The simulation callout, `ReinstallRequired`, `CloudWorkstations canManage={useCanManageOrg()}`, and
   `NotServedNotice` (own active computers): all unchanged.
3. **Your computers:** for each `useWorkstations()` row (active), a `WorkstationCard` with the health entry of the
   same id (`health.data?.computers.find(c => c.id === w.id)`) passed in. Inside the card, under the header and above
   the expandable details:
   - When the health entry says offline (`isOffline`), the `OfflinePanel`. Otherwise the summary rows that
     `ComputerCard` shows today (private space, `SafetyRow`, app version, disk).
   - The **Safety settings** button (`SafetyChoice summary={false}`, as today on `/settings/computers` for `c.mine`).
     Remove the duplicate "Safety settings" `Disclosure` (`safety-fold`) from the details, so there is one way in.
   - The `ChecksBlock` (see 3).
   - `UninstallPanel` (when `c.canManage`; always true for your own computers).
   - Keep every header action as it is, with the same conditions: Check for updates, the badges, DevOps log,
     Integrations, Approvals, the held count, the approvals-window link, Move all agents, **Retire**
     (`useCanManageOrg()`), Unpair.
   - Keep the `data-testid`s (`workstation-<name>`, `workstation-toggle`, `workstation-details`,
     `workstation-devops-log`, `workstation-integrations`, `workstation-approvals`, …) and add
     `id="computer-<id>"` on the card root, so `#computer-<id>` anchors and the existing E2E specs keep working.
   - When the computer is offline, the `OfflinePanel` already offers "Move its work", so hide the header's "Move all
     agents from this workstation" button for that card. Keep it when the health entry is missing.
4. **Other computers of the organization:** `health.data.computers.filter(c => !c.mine)`, rendered with today's
   `ComputerCard` (health only), plus the `ChecksBlock`. Its Safety button goes to
   `/settings/computers/<id>/approvals`.
5. `StrandedWorkstations` (Owner/Admin, unchanged).
6. `AddWorkstationWizard` and `PairDialog`.

Empty and error states:

- One empty state when there are no own computers and no other computers. Keep both test ids: an outer
  `data-testid="computers-empty"` around `EmptyState data-testid="workstations-empty"` with
  `add-workstation-empty`.
- A failed health request shows its `ErrorBox` in the "other computers" area only. Your own cards still render
  without health rows.
- A failed `/workstations` request shows its `ErrorBox` at the top.
- Loading: `ListSkeleton` until `useWorkstations` resolves. Health rows show `W.checking` while health loads.

URL parameters, all carried over from `Workstations`:

- `?open=<id>` opens that card and scrolls to `#computer-<id>`.
- `?devopsRequest=<id>` opens the card of the computer that request runs on.
- `?add=1` opens the add wizard.
- The hash effect that scrolls to `#computer-<id>` stays.

`useWorkstations` keeps its 5 s refresh here, so the full cards update as they did on `/workstations`.

### 3. "Checks on this computer" (`ChecksBlock`, in the same file or `components/health/`)

This block is always shown on every card, own or other.

- **Checks present:** the `<details>` list as today. Optionally add one subtle line, "Next checks around {time}",
  from `checksExpectedAt`.
- **No checks (`preflight` null or with no checks):** show a line, `data-testid="checks-none-<id>"`, that starts
  with `W.checksHere` and then gives one reason:

| Case (in this order) | Text (words go in `components/health/words.ts`) |
| --- | --- |
| `preflightSupport === 'unsupported'` | "No checks have arrived: Guildwise on {name} is too old to send them. Update it." |
| not connected, or `preflightSupport === 'unknown'` | "No checks have arrived yet. They come about a minute after {name} connects." |
| `check.state === 'checking'` | "No checks have arrived yet. {name} is running them now; expected by {time}." |
| `check.state === 'timed_out'` | "No checks have arrived yet. {name} did not answer when asked at {requestedAt}." |
| `checksExpectedAt` in the future | "No checks have arrived yet. They are expected at {time}." |
| `checksExpectedAt` in the past or null | "No checks have arrived yet. They were expected at {time}. Check again from the Settings overview." (link to `/settings`) |

- Format times with the existing helper in `lib/time.ts` (`formatDateTime`).
- Do not add a Check again button to this page (who may run checks stays as it is).

### 4. Routes (`apps/web/src/router.tsx`)

- Remove `{ path: '/workstations', element: <Workstations /> }`.
- Add `/settings/computers/:id/devops-log`, `/settings/computers/:id/integrations` and
  `/settings/computers/:id/approvals` with the same elements. Put them **outside** `SettingsLayout`, like
  `/settings/vaults`, so they stay full pages. They keep the param name `id`.
- Redirects, written as one small component in the style of `ToDeliveryReleases` (it keeps the search and the hash):

| Old | New |
| --- | --- |
| `/workstations` | `/settings/computers` + same search and hash; with `?open=<id>`, add the hash `#computer-<id>` |
| `/workstations/:id/devops-log` | `/settings/computers/:id/devops-log` |
| `/workstations/:id/approvals` | `/settings/computers/:id/approvals` |
| `/workstations/:id/integrations` | `/settings/computers/:id/integrations` (keeps `?…`) |
| `/workstations/*` (anything else) | `/settings/computers`; when the first segment is an id: `?open=<id>#computer-<id>` |

- Add the old paths to `NO_PAGE_HELP` (`help/pageHelp.ts`).
- Re-key the page help: `'/workstations'` merges into `'/settings/computers'` (merge the texts: add, pair, retire,
  checks, uninstall). `'/workstations/:id/approvals'` becomes `'/settings/computers/:id/approvals'`, and
  `'/workstations/:id/devops-log'` becomes `'/settings/computers/:id/devops-log'`. The alias
  `'/workstations/:id/integrations': '/integrations'` becomes `'/settings/computers/:id/integrations'`.
- The test that every route has page help must still pass.

### 5. Navigation and every link

- `nav-config.ts`: keep the moved entry `id: 'workstations'` (so the E2E ids `settings-link-workstations` and
  `workstations-badge` stay) with `to: '/settings/computers'` and
  `match: p => (p === '/settings/computers' || p.startsWith('/settings/computers/')) && !WORKSTATION_INTEGRATIONS.test(p)`.
  Change `WORKSTATION_INTEGRATIONS` to `/^\/settings\/computers\/[^/]+\/integrations/`.
- `AppShell.tsx`: line 82, remove it (the `/settings/` rule covers it, and crumbs give the parent). Line 244
  (shortcut): `'/settings/computers'`.
- `Breadcrumbs.tsx`: re-key the three entries to the new paths with `{ label: 'Computers', to: '/settings/computers' }`,
  add one for `devops-log`, and drop `'/workstations'`.
- `lib/integrations.ts`: `integrationsLink()` uses the base `/settings/computers/${id}/integrations`.
  `Integrations.tsx:59` uses `integrationsLink`. The back links in `Integrations.tsx`, `WorkstationApprovals.tsx` and
  `WorkstationDevopsLog.tsx` go to `/settings/computers` with the label "Computers".
- Every other web link in the list above: replace `/workstations` with `/settings/computers`, keeping `?add=1`,
  `?open=<id>` (prefer `/settings/computers?open=<id>#computer-<id>`) and `?devopsRequest=<id>`, and the sub-paths as
  in step 4.
- `SettingsComputers.tsx:61,74` (`/workstations?add=1`) now open the wizard in place.
- The server, e-mails, setup page, installer and desktop: the same replacement. Rename the e-mail button labels:
  "Open Workstations" becomes "Open Computers", and "Open the Workstations page" becomes "Open the Computers page".
  `routes/admin.ts:14` → `'/settings/computers'`.
  Installer lines: "`${origin}/settings/computers` > Add a computer". Already-sent e-mails and old desktop apps still
  work through the redirect.
- Help articles and What's new entries: change the link paths. Where an article tells people where to click,
  "Workstations" or "the Workstations page" becomes "Settings > Computers" / "the Computers page". In
  `workstations-and-installer.md` this includes the "Then retire the computer here" paragraph and line 254 (one
  Safety settings button now). Keep the article slug `workstations-and-installer` (the E2E and links use it).
- Docs (`docs/RUNNER.md` 779, 1017, 1180, 1294, 4237, 5197; `docs/USER-GUIDE.md`; `docs/ARCHITECTURE.md` where it
  names the page route): update the paths and page name. Line 1294 must say "Retire on Settings > Computers".

### 6. Uninstall text (`apps/runner/admin/guildwise-admin.cjs`)

Text only. The behaviour and the platform handling stay as they are.

```js
function computersPage(serverUrl) {
  return `${String(serverUrl).replace(/\/+$/, '')}/settings/computers`;
}
function retireLines(servers) {
  return servers.map(
    (s) => `Guildwise is not told: after this, retire ${s.label} in Guildwise under Settings > Computers (${computersPage(s.serverUrl)}).`,
  );
}
// line ~3239
note(sys, `Still to do: retire ${s.label} in Guildwise under Settings > Computers (${computersPage(s.serverUrl)}).`);
```

Use the same `s.serverUrl` value the lines use today, so the control-character tests (`admin-uninstall.test.ts:579`)
still hold. Update `admin-uninstall.test.ts:220,254,255,270,273` to the new text.

Web words (`uninstall-words.ts`):

- `retireAfter`: "on the Computers page, so its agents and cards move on."
- `onWorkstations`: rename it to `onComputers`, with the text "on the Computers page."
- In `UninstallPanel.retire()`, link to `/settings/computers#computer-${c.id}` (the card on the same page).
- The Unpair dialog's link to `#computer-<id>` is now on the same page. Close the dialog (`setConfirm(false)`) on
  click, so the scroll is visible.

### 7. Backlog 89834597: Windows follow-up steps (`UninstallPanel.tsx`, `uninstall-words.ts`)

Rule: the runner has its own distribution only when `system === 'windows' && mode === 'dedicated' && inst === ''`
and the distribution is `RUNNER_DISTRO` or unknown.

- **That case:** show `wsl --unregister guildwise-runner` and the task step as today. Change `unregisterWarn` to
  "This deletes everything still inside it, also any runner you installed there with a name. It never touches your
  own Linux distributions."
- **A named runner (`inst !== ''`):** leave out the unregister and the task commands. Show one note: "Other runners on
  this PC can share Guildwise's own Linux and its start-up task: they stay. To remove them too, uninstall each runner,
  then use the steps for the runner without a name." (`data-testid="uninstall-shared-<id>"`.)
- **Runs as the person (`mode === 'person'`):** no unregister command (it ran in the person's own distribution).
  Show `ownDistro(distro ?? 'Linux')` and keep the task step: in that mode the task only keeps that distribution
  awake.
- Help article ("Windows: more steps"): add the same named-runner sentence.

### 8. Risks

- **Test churn.** These unit tests render `<Workstations/>` and must render `<SettingsComputers/>` instead (with an
  `/api/org/health` mock, or relying on the page working when health fails): `add-workstation, agent-toolchains,
  cloud-workstations, disk-space, forge-hosts, org-source-folder, retire-workstation-dialog, sandbox, shift-limit,
  sign-in-state, works-for` (`.test.tsx`), and `workstation-offline-notice.test.ts`. `settings-health`,
  `safety-choice` and `computers-uninstall` need the `/api/workstations` mock.
- **Two queries on one page.** Health polls at 10 s or 60 s and workstations at 5 s. This is acceptable; health
  already ran beside `useWorkstations` on this page.
- **Order with GWP-813.** It depends on this card, so this card lands first. Its builder repoints `integrationsLink`
  and the `/settings/computers/:id/integrations` route. GWP-810 and GWP-811 touch `SettingsSections` and Integrations
  tiles, not these files. Expect small merge conflicts in `router.tsx` and `nav-config.ts`.
- **Runner and assistant wording.** "Workstations page" also appears in runner messages (`apps/runner/src`) and in
  Ada's topic notes (`apps/server/src/assistant/pack/topics`). These are not links, so they are out of scope here and
  suggested on the backlog as a follow-up.
- **E2E.** The redirect keeps `page.goto('/workstations…')` working, and the test ids are kept. The URL assertions
  need the tester (recorded with `aom e2e-change`): `navigation-shell`, `maintenance-permission`, `operator-loop`,
  `setup-hub`, `tour`, `mobile` and `settings-health` (`.spec.ts`; `goto('/workstations/<id>/approvals')` still
  works through the redirect).

## Acceptance criteria → design

| AC | Covered by | Test |
| --- | --- | --- |
| One Computers page at /settings/computers with everything, incl. Retire and checks | steps 2 and 4: `pages/Workstations.tsx` is removed; the merged page | `test/computers-page.test.tsx` (new): own card with details, Retire reachable for Owner/Admin, Unpair, Pair, Add wizard on `?add=1`, `?open=<id>` expands, cloud list, stranded list, the checks block on own and other cards; the migrated tests |
| No checks yet says so and when | steps 1 and 3 | server `org-health.test.ts`: `checksExpectedAt` cases (not connected, unsupported, checking, first after connect, next after 6 h); web: each line of the table in step 3 (`checks-none-<id>`) |
| /workstations and sub-paths land on the new page | step 4 | `test/computers-redirects.test.tsx` (new): `/workstations`, `?add=1`, `?open=<id>`, `?devopsRequest=`, the three sub-paths and `/workstations/<id>` |
| No link to /workstations in the app, setup page, Desk, help, e-mails | step 5 | grep test (new, e.g. `apps/web/src/test/no-old-computers-links.test.ts`): reads `apps/web/src/**/*.{ts,tsx,md}` (not `test/`), `apps/server/src/**` (not tests), `apps/desktop/src/**`; fails on `/workstations` not preceded by `api` and not part of an API client call (`get(`/`post(`/`put(`/`del(` with `/workstations/`), allowing the redirect routes in `router.tsx`. Plus server tests for the mail CTAs, setup-hub and setup-checklist links |
| The uninstall text names the Computers page where Retire is | step 6 | `admin-uninstall.test.ts` updated: "Settings > Computers (https://a.example/settings/computers)"; web `computers-uninstall.test.tsx`: the retire link goes to `/settings/computers#computer-<id>` |
| RUNNER.md says "Guildwise HQ runner" everywhere | already true; step 5 keeps it | a doc test (e.g. in `apps/web/src/test/help.test.tsx` or a server docs test): every `TaskName "…"` and every quoted task name in `docs/RUNNER.md` is "Guildwise HQ runner", and "Guildwise runner" never appears as a task name |
| Nobody gains or loses rights | the table in Findings; no new route or button | `computers-page.test.tsx`: a member sees no Retire and no Uninstall panel on another member's card; Owner/Admin sees Retire on own cards and on stranded ones, but not on another member's active card; another member's card has no Safety sheet, only the approvals link; server routes are untouched (no server permission change in the diff) |
| Tests cover 1 to 5 | all of the above | |
| (89834597) wsl --unregister only for the single own-distribution runner | step 7 | `computers-uninstall.test.tsx`: Windows + name typed → no `uninstall-unregister-*`, the shared note is shown; Windows + person → no unregister; Windows default → unregister with the new warning |
