# GWP-235 2.0 A3: Setup hub replaces the checklist (design)

Status: design, written before GWP-233 (A2) merged. Base read: `development` at `bac67e06c`.

## 1. Question

How should the setup hub at `/start` be built so that it replaces the "Get started" checklist? It has four required steps (computer, AI, code, first project) and an optional phone-and-watch step. It must:

- be resumable,
- show done lines with real values,
- update live when the runner finishes a step,
- take new organizations there on landing,
- show a "Finish setting up" card on Home until the four steps are done,

all without the server holding any sign-in.

## 2. Findings (current code)

| Area | What exists today |
| --- | --- |
| Query | `apps/server/src/queries/setup-checklist.ts`: `getSetupChecklist` gathers facts and the pure `buildSetupSteps` returns 5 steps (Software view) or 7 (Business view). `summarize` counts the required steps. The route `GET/PUT /api/setup-checklist` (`routes/setup-checklist.ts`) parses with `SetupChecklistSchema`, so any field missing from the schema is **stripped**. |
| Shared type | `packages/shared/src/api/setup.ts`: `SETUP_STEP_IDS` = project, repository, workstation, team, ba, knowledge, rules, connections. There is no AI step. |
| Callers of the endpoint | Only `apps/web/src/api/queries/setup.ts` (used only by `SetupChecklist.tsx`) and the mocks in 5 web tests. Guildwise-Cloud has none. |
| Computer facts | `workstations` (status, connected, name, `runtimes`, `git_connections`). `installer_sessions` + `pairing_codes` (`commands/installer.ts`) already give waiting / running / paired / checking / done / expired and a failed result, plus `doctor:*` lines with a status. |
| AI facts | `workstations.runtimes` (`RuntimeInfoSchema`): `available`, `auth: ok/expired`, `usage`, Claude `accounts[]` with `email` and `plan`. Rule already in `queries/provider-accounts.ts`: the e-mail is shown only to the workstation's owner. |
| Code facts | `workstations.git_connections` (`GitConnectionSchema`): provider, host, state connected/not_connected/unavailable, `account`, `method` (cli/token/ssh), `problem`, `detail`. These are facts only, never a token. `project_repos` covers the old way (SSH keys / tokens before reports existed). |
| Project facts | `projects` (active, `kind <> 'interest'`) and `agents` (active, not DevOps). |
| Phone facts | `push_subscriptions` (per user: `label`) and `ctx.config.push.enabled`. The UI is `components/settings/NotificationSettings.tsx` on `/settings`. |
| Live update | One WebSocket (`apps/web/src/ws/socket.ts`). `ws/invalidate.ts` maps event stream kinds to query keys. `['setup-checklist']` is in **no** case today. `WorkstationRuntimesChanged` is appended when a runner's runtime/auth brief changes (`runner-gateway/handlers.ts` `runtimesReport`). `git.report` (`commands/forges.ts` `applyGitReport`) updates the row but appends **no event**. Installer progress appends no event. The `presence` frame (connect/disconnect) reaches the workstation owner. |
| Landing | `/` is `Home()` in `router.tsx`: a redirect to the last board, else `/projects`. A new organization reaches `/` from three places: `AcceptInvite` (`nav('/')`), the core billing gate (`Layout.tsx` → `/`) and Cloud `VerifyEmail` (→ `/`). **There is no Home page.** The boards put Home at `/home` (w-01). |
| Shell | `RequireAuth` (`components/Layout.tsx`) always renders `AppShell`. `AppShell` wraps everything in `SetupChecklistProvider` and passes `<SetupWidget/>` to `Sidebar`'s `setupSlot` (desktop and drawer). `Help.tsx` uses `SetupHelpCard` and `useSetupChecklistUi`. |
| Old-way screens (link targets today) | Computer: `/workstations?add=1` (installer wizard). AI: `/integrations?focus=claude-code` (AI runtime section of the computer's Integrations page; `IntegrationsIndex` forwards `?focus=`). Code: `/integrations?focus=github`. Project: `/projects?new=1`. Phone: `/settings` (Notifications section). |
| Design | fr-02 and p-13: the to-do hub. fr-19: all done. w-01: the Home card "Finish setting up / N of 4 steps done / Continue" with a 4-segment bar, and the sidebar line "Setup not finished". Prototype `route(/^\/start$/)`: each step is a whole-row button with three looks (done: check icon, done line, chip "Done"; **current** = first not done: number, subtitle, button "Start"; to do: number, subtitle, ETA). The phone row's done line is "Sam’s phone and watch get approvals." **No board draws a waiting or failed hub row.** Those states are drawn only on the step screens (fr-05/fr-09/fr-10/fr-13/fr-16, np-07), which belong to later cards (A4, A5, A8, A9, B5). |

## 3. Options compared

**A. Shape of the response**

1. Replace `steps` with the new model. This breaks the shape; it is allowed only because every caller is replaced, but it churns 5 test mocks and loses the dismissed preference silently.
2. **Add a `hub` object next to the old fields (chosen).** This is backward compatible as the constraint asks. The old `steps/doneCount/complete/dismissed` stay as they are and are marked `@deprecated`, and a later cleanup can drop them. The cost is the 8 old fact queries, which are cheap and run once per refetch.

**B. Who writes the sentences**

1. Server returns finished sentences.
2. **Server returns structured values and a reason code, and the web owns every word (chosen).** The card asks for "values for the done line", and copy stays with the screens. The one exception is the git connection's `detail`, which is already user-facing runner text and passes through as is.

**C. Live update**

1. Polling only.
2. **Event invalidation plus a short poll on `/start` (chosen).** Events already cover pairing, connect, runtime/auth changes, project and agent changes. One new no-projection event covers git sign-in. Installer progress (the waiting state) has no event and is covered by a 5 s poll while a step is waiting.

**D. Where Home's card goes**

1. Make `/` a page. This changes every "Back to the board" link (`/`) for existing organizations.
2. **Add `/home` as on the boards (chosen).** It is a minimal page that D2 later fills in. `/` keeps redirecting to the board, except for new organizations, which go to `/start`.

**E. `/start` layout**

1. Inside `AppShell`.
2. **Bare first-run frame as drawn in fr-02 and p-13 (chosen).** It is logo + "Guildwise", with no sidebar, no tab bar and no tour.

## 4. Design

### 4.1 Shared type: `packages/shared/src/api/setup.ts` (extend)

```ts
export const SETUP_HUB_STEP_IDS = ['computer', 'ai', 'code', 'project', 'devices'] as const;
export const SetupHubStepId = z.enum(SETUP_HUB_STEP_IDS);
export const SetupHubStepStateSchema = z.enum(['todo', 'waiting', 'failed', 'done']);

/** Why a step waits or failed; the web owns the words for each. */
export const SetupHubReasonSchema = z.enum([
  'installer_running',   // computer: an install of this user is under way
  'installer_failed',    // computer: this user's latest install ended in failure, no computer yet
  'signin_expired',      // ai: every login runtime reports auth expired
  'git_refused',         // code: the host refused the sign-in (problem token_refused)
  'git_unreachable',     // code: the host could not be reached
]);

/** Labels only. Strict: an unknown field fails the parse, so nothing secret can ride along. */
export const SetupHubValuesSchema = z.strictObject({
  computerName: z.string().max(200).optional(),
  computerOnline: z.boolean().optional(),
  checksPassed: z.number().int().nonnegative().optional(),
  provider: z.string().max(60).optional(),     // 'Claude' | 'ChatGPT' | 'Gemini' | 'GitHub' | ... (display label)
  account: z.string().max(200).optional(),     // AI e-mail or git account: ONLY when the viewer owns that computer
  repository: z.string().max(400).optional(), // owner/name, never a URL
  projectName: z.string().max(200).optional(),
  projectKey: z.string().max(20).optional(),
  agentsHired: z.number().int().nonnegative().optional(),
  devices: z.array(z.string().max(120)).max(3).optional(),
  detail: z.string().max(400).optional(),       // runner's plain sentence for a git problem (already shown on Integrations)
});

export const SetupHubStepSchema = z.object({
  id: SetupHubStepId,
  optional: z.boolean(),                 // devices; code in the Business view (see 4.2)
  state: SetupHubStepStateSchema,
  reason: SetupHubReasonSchema.nullable(),
  actionable: z.boolean(),               // false: "An Owner or Admin does this step."
  link: z.string().nullable(),           // the screen that completes it (null when not actionable)
  values: SetupHubValuesSchema,
});

export const SetupHubSchema = z.object({
  steps: z.array(SetupHubStepSchema),    // computer, ai, code, project, then devices (left out when push is off)
  doneCount: z.number().int(),           // required steps done (0..4)
  requiredCount: z.number().int(),       // 4 (3 in the Business view)
  allRequiredDone: z.boolean(),
  resumeAt: SetupHubStepId.nullable(),   // first required step not done; else devices if not done; else null
  landOnStart: z.boolean(),              // !allRequiredDone && project step not done
});

// existing schema, extended:
export const SetupChecklistSchema = z.object({
  /** @deprecated the old checklist; kept for compatibility, no client left. */
  steps: ..., doneCount: ..., complete: ..., dismissed: ...,
  /** The setup hub (`/start`). Null for guests. */
  hub: SetupHubSchema.nullable(),
});
```

### 4.2 Server: `apps/server/src/queries/setup-checklist.ts`

- Add `SetupHubFacts` and a pure `buildSetupHub(f: SetupHubFacts, viewer: { userId; manager; business }): SetupHub` next to `buildSetupSteps` (keep that one).
- `getSetupChecklist` gathers the extra facts and returns `{ ...summarize(...), hub }`. When `role === null` it returns `hub: null`.
- Fact queries (one each, cheap):
  1. **Computers serving the org.** Active workstations of active members (reuse `wsServesOrgSql` from `simulation/fit.ts` if it fits; otherwise the same join as today), with id, name, user_id, connected, runtimes, git_connections. Order: the viewer's own first, then connected, then last seen. Limit 20.
  2. **Checks passed** for the chosen computer: the latest finished `installer_sessions` row whose `pairing_codes.workstation_id` is that computer. Count its `doctor:*` steps with status ok. Omit the value when there is no such session (a computer paired with a code or by hand).
  3. **The viewer's latest installer session** (last 6 h, the `PROGRESS_WINDOW_MS`). Its state comes from the same rule as `installerStatus`: extract that `if` chain into an exported pure `installerSessionState(row, now)` in `commands/installer.ts` and use it in both places. Also take the last failed step's detail.
  4. **First active project** (as today) with name and key, plus the count of active non-DevOps agents in the org.
  5. **A repository fallback** for the code step: the first active project repo as `owner/name`, using the existing path helper. Never return the clone URL, which can carry a credential.
  6. **Devices**: up to 3 `push_subscriptions.label` for the viewer, and `ctx.config.push.enabled`.

Step rules (computed in `buildSetupHub`):

| Step | done | waiting | failed | link (actionable) |
| --- | --- | --- | --- | --- |
| computer | any computer serving the org. Values: name, online, checksPassed | no computer and the viewer's session is `running`, `paired` or `checking` → `installer_running` | no computer and the viewer's latest session finished with result failed → `installer_failed`, values.detail = last failed step's detail | `/workstations?add=1` (all roles) |
| ai | a computer reports a runtime that is `available`, or `usage: 'limited'` with auth not expired. Values: provider label (claude-code → Claude, codex → ChatGPT, gemini-cli → Gemini, a key runtime → the key's provider label), computerName, account = main account e-mail **only if the viewer owns that computer** | (none until A8) | a computer exists and every login runtime reports `auth: 'expired'` with none available → `signin_expired` | `/integrations?focus=claude-code` |
| code | any git connection with state `connected` (any provider and method, SSH included), else (old way) a project repository exists. Values: provider, account (owner of that computer only), repository (fallback) | (none until A9) | no connection connected and one has `problem` `token_refused` → `git_refused` or `unreachable` → `git_unreachable`, values.detail = its `detail` | `/integrations?focus=github` |
| project | an active non-interest project. Values: projectName, projectKey, agentsHired | (none until B5) | (none until B5) | `/projects?new=1`; Members: actionable false, link null |
| devices (optional) | the viewer has ≥ 1 push subscription. Values: devices = labels | none | none | `/settings#notifications` (add `id="notifications"` to the Notifications section wrapper) |

- **Business view** (`effectiveViewOf === 'business'`): the code step is `optional: true`. Business organizations may work without a repository (GWP-28), so it must not keep the Home card up forever. `requiredCount` is then 3.
- The devices step is left out when push is disabled on the server, because it cannot be done.
- `resumeAt`, `doneCount`, `allRequiredDone` and `landOnStart` are as in the schema comments. `landOnStart` is per organization, so the same answer goes to every member.

### 4.3 Live update

- **Web `ws/invalidate.ts`**: add `['setup-checklist']` to the `workstation`, `project`, `agent` and `org` cases. **`ws/socket.ts`**: in the `presence` case, also invalidate `['setup-checklist']`.
- **New event** in `packages/shared/src/events/workstation.ts`, modelled on `WorkstationRuntimesChanged` (live refresh only, no projection):

  ```ts
  defineEvent('WorkstationGitConnectionsChanged', z.object({
    workstationId: Id,
    connections: z.array(z.object({ provider: z.string(), host: z.string(), state: z.string(), account: z.string().optional() })),
  })),
  ```

  In `applyGitReport`, read the old `git_connections`, compare a brief (provider, host, state, account), and only when it changed append the event on `streamId.workstation(id)` with `scope: userScope(owner)` and `actor: SYSTEM_ACTOR`, exactly as `runtimesReport` does. That needs the owner user id: pass it from the handler (`conn.userId`). Check any exhaustive event lists the compiler points at (for example the dispatcher list holds `WorkstationRuntimesChanged`; the git event does not need to wake the dispatcher).
- **Web `api/queries/setup.ts`**: `useSetupChecklist(enabled, opts?: { live?: boolean })`. With `live` (the hub page): `refetchOnMount: 'always'` and `refetchInterval: (q) => q.state.data?.hub?.steps.some(s => s.state === 'waiting') ? 5_000 : 20_000`. Otherwise it keeps today's 15 s stale / 60 s values. The push subscribe and unsubscribe mutations invalidate `setupKey` on success. Remove `useSetChecklistDismissed`.
- Members who do not own the computer receive no workstation events (owner scope). They pick up changes from the poll. That is acceptable, because the owner is the one doing the setup.

### 4.4 Web

New files:

- `pages/SetupHub.tsx` (route `/start`):
  - Frame: `components/setup/SetupFrame.tsx`, a top bar with the logo and `BRAND.name`, then a centred column.
  - Heading and lead: fr-02 words, or fr-19 words when `allRequiredDone`.
  - An `<ol>` of `HubStepRow` for the required steps, then the devices row, then **Go to Home** (to `/home`) when all are done.
  - The card "What gets installed, and what stays with you" as a `<dl>` with the three fr-02 rows.
  - On mount: focus the current row's action and `scrollIntoView` it; that is the visible "resume". No client-side state is kept: the server's `resumeAt` decides.
  - Guests (`hub === null`) go to `/`. Loading shows a skeleton. A query error shows `ErrorBox` with retry.
- `components/setup/HubStepRow.tsx`:
  - The whole row is a `Link` to `step.link`. With no link it is a plain row plus the line "An Owner or Admin does this step." (existing words).
  - Looks:
    - done: check icon, `doneLine()`, chip "Done" (success).
    - current (id === resumeAt, state todo): number, subtitle, primary "Start".
    - to do: number, subtitle, ETA, hidden under the phone width (p-13 shows no ETA).
    - waiting: number, waiting line, chip "Waiting" (info), button "Continue".
    - failed: number, failed line, chip "Failed" (danger), button "Fix".
  - The devices row uses the watch icon instead of a number, and its ETA is "1 min".
  - Test hooks: `data-testid="hub-step-<id>"`, `data-state`, `data-current`.
- `components/setup/hubCopy.ts`: the step titles, subtitles and ETAs (prototype `STEPS`: "2 min, plus one restart on Windows", "1 min", "1 min", "3 min"; fr-02 shows "1 min / 1 min / 3 min" and "Start" on the current row). It also holds the pure `doneLine(step)`, `waitingLine(step)` and `failedLine(step)`, which are unit-tested:
  - computer: `"{computerName} is connected and passed {checksPassed} checks."`, or `"{computerName} is connected."` without a count. When offline: `"{computerName} is offline."`
  - ai: `"{provider}, signed in as {account}."`, or `"{provider}, signed in on {computerName}."` when the e-mail is not shown (fr-14 "on Sam’s PC"). "Room for N agents at once" is **left out until A8** provides capacity.
  - code: `"{provider}, {account}."`, `"{provider}, on {computerName}."`, or with only a repository `"{provider}, {repository}."`. "New repositories are created for you." is **left out until A9** (scope).
  - project: `"{projectName} is running. {agentsHired} agents hired."`, or `"{projectName} is running."` when 0. Use "1 agent hired" for one.
  - devices: `"{label} gets approvals."` (prototype wording, one device), or `"{label} and {n} more get approvals."`
  - waiting `installer_running`: `"Setting up {computerName ?? 'this computer'}. This page follows along; you can close it."` (fr-05/fr-09 words).
  - failed `installer_failed`: `"Setup of {computerName} stopped: {detail}"`. failed `signin_expired`: `"{provider}’s sign-in on {computerName} has expired. Sign in again."` Reuse the existing Claude auth notice wording if the builder finds it closer. failed `git_*`: `"{provider}: {detail}"`.
- `components/setup/FinishSetupCard.tsx` (w-01): "Finish setting up" / "{doneCount} of {requiredCount} steps done" / primary **Continue** to `/start`, plus a 4-segment bar (`role="progressbar"`). Renders `null` when `allRequiredDone` or `hub` is null. The optional step never counts.
- `components/setup/SetupNotFinishedLink.tsx`: the sidebar line **"Setup not finished"** (w-01), linking to `/start`, only while `!allRequiredDone`. It goes into `Sidebar`'s existing `setupSlot` (desktop and drawer, collapsed: icon only with aria-label). D1 (GWP-234, same group) folds it into its health line.
- `pages/Home.tsx` (route `/home`, inside the shell): date label, "Good morning / afternoon / evening, {first name}", `FinishSetupCard`. With no project it shows the w-01 empty state: "Your organization is empty, for now" / "Tell Ada what you want to build. She plans it, hires the team and gets a first version running on your computer." / **Start your first project** (to `/projects?new=1` for managers). With projects it shows a plain list of the projects linking to their boards. D2 replaces the body later; keep it small.

Changed files:

- `router.tsx`:
  - Rename the local `Home` to `RootRedirect`. When `hub?.landOnStart` it goes to `<Navigate to="/start" replace/>`; otherwise today's redirect.
  - Add `{ path: '/home', element: <Home/> }` under the shell.
  - Add a second auth branch `{ element: <RequireAuth bare/>, children: [{ path: '/start', element: <SetupHub/> }] }`.
- `components/Layout.tsx`: `RequireAuth({ platform, bare })`. With `bare`, run every check (password, two-factor, platform, gate) and then return `<Outlet/>` (wrapped in `ext.AppProviders` when present) instead of `AppShell`. The socket effect already runs.
- `components/shell/AppShell.tsx`: remove the import, the `SetupChecklistProvider` wrap and both `<SetupWidget/>`. Pass `<SetupNotFinishedLink collapsed={collapsed}/>` and `<SetupNotFinishedLink/>`.
- `pages/Help.tsx`: replace `SetupCard`/`SetupHelpCard`/`useSetupChecklistUi` with `<Panel><FinishSetupCard/></Panel>` (rendered only while not done).
- **Delete** `components/setup/SetupChecklist.tsx` and `src/test/setup-checklist.test.tsx`. Add `setup-hub.test.tsx` and `home-setup-card.test.tsx`.
- Update the mocks in `releases-badge-shell`, `mobile-shell`, `card-back-shell` and `safe-area` tests to the full shape with `hub: null` or a done hub.
- `lib/tour.ts` (lines ~225 and ~274): replace "Get started" wording with the hub ("Setup not finished" in the sidebar takes you back to the setup page).
- `pages/AcceptInvite.tsx`: no change needed. `/` does the landing, which also covers Cloud's VerifyEmail and the billing gate.
- **Dismissed preference**: the web hook goes. The server `PUT /api/setup-checklist`, the `UserSetupChecklistChanged` event, its projection and guard entries **stay**. They are unused but harmless, and events in the store must keep parsing. Say so in the card thread.

### 4.5 Docs

- `apps/web/src/help/articles/getting-started.md`: rewrite the section "The Get started checklist" as "The setup page". Keep the anchor `{#get-started}` because links point at it. Also fix the intro list item 1 and the "Bottom of the sidebar" line.
- Help text files: `help/glossary.ts` (term → "Setup hub" / "Setup page"), `help/page-help-content.ts` (~1580), and the other articles that mention the checklist (planning listed organizations-and-roles, governance, org-chart-and-design, discovery; grep "Get started").
- `docs/USER-GUIDE.md` (~310 "Your checklist" and the sign-up section ~250) and `docs/ARCHITECTURE.md` (~2366, the setup-checklist description: new model, the event, `/start`, `/home`).
- What's new: `apps/web/src/whats-new/entries/2026-12-xx-setup-hub.md`, in the same front matter as the existing entries.
- Do not edit old investigation reports.

### 4.6 Tests

- **Server (pure)**: new `apps/server/test/setup-hub.test.ts` on `buildSetupHub`:
  - Brand-new organization: all to do, resume = computer, landOnStart true.
  - Each required step done in turn: the values and the resume moving on.
  - Waiting computer (`installer_running`) and failed computer.
  - Failed AI (expired) and failed code (refused / unreachable).
  - All four done, with and without devices: allRequiredDone true, landOnStart false, devices never counted.
  - Business view: code optional, 3 required.
  - Member: project not actionable, no link.
  - E-mail and git account only for the owner of the computer.
  - Push disabled: no devices step.
  - **No credential**: `SetupHubValuesSchema` is strict. A test feeds runtimes and git rows that contain `configDir`, `cloneUrl` and token-like strings and asserts that the JSON of the hub contains none of them.
- Keep `setup-steps.test.ts` as is. Extend `setup-checklist.test.ts` (route level) with: `hub` present for a member, `hub: null` for a guest, and the `WorkstationGitConnectionsChanged` event appended only when the brief changed (forges test).
- **Web (vitest)**:
  - The hub renders the 4 + 1 rows from a mock, with the done lines and values, waiting/failed rows, the current row with "Start" and focus, the fr-19 all-done state with Go to Home, and the member's read-only row.
  - `FinishSetupCard` is shown while any required step is open and hidden when all are done, even with devices to do.
  - `RootRedirect` sends a `landOnStart` org to `/start` and leaves a done org on its board.
  - `keysForEvent` includes `setup-checklist` for workstation and project events.

## 5. Acceptance criteria → design

| AC | Where |
| --- | --- |
| New org lands on `/start`; a done org is not redirected | `landOnStart` (4.2) + `RootRedirect` (4.4). Every route into a new organization ends on `/`. |
| Four steps in order + optional, fr-02/p-13 words and layout | `SetupHub`, `HubStepRow`, `hubCopy.ts` (4.4); bare frame (option E) |
| Each step links to its screen | `link` per step (4.2 table), using today's screens; later cards repoint them (section 7) |
| Done line with real values | `values` (4.1) + `doneLine` (4.4); no placeholders, and parts without data are left out |
| Empty / waiting / failed states | Empty = fr-02 (new org). Waiting/failed rows from `state` + `reason` (4.2), reachable with today's data (installer session, expired AI sign-in, git problem) |
| Reload resumes at the first step not done | `resumeAt` computed on the server from real state; the current row is focused and scrolled to |
| Live update without reload, including from the runner | 4.3: events (pairing/connect/runtimes/project/agents + the new git event), presence, a 5 s poll while waiting |
| All four done → fr-19 | `allRequiredDone` → fr-19 heading, lead and Go to Home |
| Home card while required steps are open, never for the optional step | `FinishSetupCard` on `/home` (and Help); counts only required steps |
| Typed in shared, per-step state/link/values, flag, resume, no credential | `SetupHubSchema` with strict values; test in 4.6 |
| Old checklist removed, no leftovers | 4.4 deletions; typecheck + lint |
| Old way still works | Links point at the old screens (installer wizard, Integrations incl. SSH, `/projects?new=1`); hiring is untouched; SSH connections and existing repositories count as code done |
| Help and user guide describe the hub | 4.5 |

## 6. Risks and traps

- **E2E landing changes.** E2E users made with `admin-create` each get a fresh organization with no project, so after sign-in they now land on `/start`, which has no shell, no `navigation "Main"` and no tour. Known affected specs:
  - `e2e/tests/tour.spec.ts`: the first-login tour after a form sign-in, plus `goto('/')` in three places.
  - `e2e/tests/org-members.spec.ts`: the `signIn` helper expects the Main navigation for NEWORG.
  - `e2e/video/getting-started.spec.ts`: uses `setup-widget` / `setup-checklist`.

  These changes are recorded for the tester. Other specs that sign in to a project-less organization and expect the shell will need `goto('/desk')` or an expectation of `/start`. Builders must not edit E2E specs.
- **The schema strips fields.** The route parses with `SetupChecklistSchema`, so `hub` must be in the schema or it silently disappears.
- **Secrets.** Never put `runtimes`, `git_connections`, `configDir`, clone URLs or SSH key facts into the response. Copy only whitelisted labels. The e-mail and git account go to the computer's owner only.
- **Words not drawn.** The waiting and failed hub rows, the offline computer line, and the 0/1 agent variants are not on a board. The design uses the nearest board words (fr-05, fr-14, w-01, prototype) and the existing "An Owner or Admin does this step." Note this in the card thread for the owner's visual check (do not file a backlog item).
- **`/start` and the bare frame.** Anything in the hub that needs a shell context (toasts, tour, palette) will not be there, so keep the hub self-contained. Phone: p-13 has no tab bar; check the safe area (see `safe-area.test.tsx`).
- **"g b" and "Back to the board" go to `/`.** For a no-project organization they now lead to `/start` (there is no board anyway). If the "g b" shortcut routes via `/`, check that `polish.spec` still lands on `/p/POL/board`. That org has a project, so it should be fine.
- **Group with GWP-234 (D1).** Both touch `AppShell` and `Sidebar` `setupSlot`. Build A3's `SetupNotFinishedLink` into the slot; D1 later moves it into the health line. Whichever lands second merges carefully.

## 7. Assumptions about unlanded dependencies (GWP-233, A2)

1. **A2 adds shared `PreflightCheck` / `PreflightReport` types in `packages/shared/src/preflight`, but no server upload and no web consumer.** A3 therefore does not read `doctor --json`. The computer step's "passed N checks" comes from the installer session's `doctor:*` progress lines that the installer posts today. *If wrong* (A2 also uploads a report to the server): take `checksPassed` (and a `failed` reason with the failing check's title) from that report instead. Only the fact query in 4.2 changes.
2. **A2 keeps the text output of `doctor` unchanged**, so the installer's `doctor:*` lines keep their names and statuses. *If wrong*: adjust the ok-count filter in fact 2.
3. **A2's new `git-host-sign-in` and `ai-runtime-sign-in` checks are local to the runner.** The server still learns AI and git state from `runtimes.report` and `git.report`. *If wrong* (they replace these reports): the AI and code rules in 4.2 read the new source, while the shapes in 4.1 stay.

Beyond these three, A3 does not need A2's code. The dependency only orders the work.

## 8. Later cards that repoint links (no work here)

- A4 makes the computer link `/start/computer`.
- A8 makes the AI link `/start/ai` and adds the AI `waiting` state and "Room for N agents".
- A9 makes the code link `/start/github` and adds code `waiting` and "New repositories are created for you."
- B4/B5 make the project link `/new` and add project waiting/failed.
- C4 makes the devices link `/start/devices`.
- D1 folds "Setup not finished" into the health line.
- D2 fills `/home` and decides whether `/` becomes Home.
