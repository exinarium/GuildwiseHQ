# GWP-236: 2.0 D4, Settings: is everything working?

Design report. Boards s-01 to s-09 and p-12 (docs/design/v2/GW2-02-SCREENS.md, lines 2274-2785 and 3387-3427),
GW2-01-SPEC sections 3, 4 and 5.11 (H3, H4, H7), GW2-04-BUILD-CARDS D4, and the running reference
docs/design/v2/GW2-prototype.html lines 911-967 (`SNAV`, `sshell`, `health()`, the `/settings` route).

Read against `development` at bac67e06c, the A2 branch `guildwise/gwp-233-2-0-a2-preflight-checks-as-data` (in test)
and the D1 branch `guildwise/gwp-234-2-0-d1-navigation-and-shell` (in review).

## 1. The question

Settings opens on one page, "Is everything working?". It lists what the team depends on for the whole organization,
built from A2's preflight check records. Every line that is not ok has one button that fixes it. An offline computer
says since when, what waits for it, and offers "Try to reconnect" and "Move its work to …". The page sits in the 2.0
shell from D1. The old way must keep working, and no server code may call a model or hold a sign-in.

## 2. Findings

### 2.1 What A2 delivers, and the gap

- `packages/shared/src/preflight/index.ts`: `PreflightCheckSchema` (`id`, `title`, `detail`, `state` ok|running|needs_you|failed|waiting,
  optional `fixId`) and `PreflightReportSchema` (`version: 1`, `checks[]` max 500). It also has the closed lists
  `PREFLIGHT_CHECK_IDS` (34 ids, e.g. `sandbox`, `server-connection`, `docker-daemon`, `free-disk`, `git-host-sign-in`,
  `ai-runtime-sign-in`, `approval-passkey`, `virtualization`) and `PREFLIGHT_FIX_IDS` (13 ids, e.g. `connect-code-hosting`,
  `sign-in-ai`, `create-approval-passkey`, `free-disk-space`, `turn-on-virtualization`). A record id may carry an
  instance: `<check-id>:<instance>`.
- `apps/runner/src/doctor/run.ts`: `evaluateDoctor(probes)` returns `Evaluated[]` (record plus text lines). `renderJson`
  builds the report and runs `redactSecrets` over every `detail`. `apps/runner/src/doctor/probes.ts`:
  `realDoctorProbes({ root, paths, others })` builds the real probes. A check that does not answer in time gives
  `waiting`, never `failed`.
- **Gap:** A2 is runner-only. Its records reach stdout (`doctor --json`) and nothing else. The server never sees them.
  This card has to add the reporting: the card's "apps/runner only if A2 left a gap" applies.

### 2.2 How the runner already reports facts (the pattern to copy)

- Runner→server messages in `packages/shared/src/protocol/runner.ts` (`toolchains.report`, `git.report`,
  `runner.update`, …) are handled in `apps/server/src/runner-gateway/handlers.ts` (`handle()` switch). Each one is
  stored on the `workstations` row as jsonb plus a `*_checked_at`. Example: `apps/server/src/commands/toolchains.ts`
  `applyToolchainsReport`, which safe-parses the report and drops invalid entries.
- Server→runner requests go through `enqueueRunnerCommand(pool, wsId, '<command>', payload)` plus
  `gateway.deliverPending(wsId)`. The command name is in `RunnerCommandNameSchema`. "Check for updates"
  (`apps/server/src/commands/update-check.ts`, capability `update-check:1`, one request a minute, `requestedAt` and
  `timed_out` on the DTO) is the closest model for "Check again".
- `WorkstationDto` (`packages/shared/src/api/workstations.ts`) already has `connected`, `lastSeenAt`, `platform`,
  `runnerVersion`, `runnerUpdate`, `runtimes`, `git.connections`, `toolchains`, `shifts`, `localAuthority`.

### 2.3 Computers of an organization, offline, waiting work, moving

- Workstations belong to users. A workstation works for an organization when `workstation_org_serving.serving` is on
  (`wsServesOrgSql` in `apps/server/src/simulation/fit.ts`) or when it holds the organization's agents
  (`agentHomes` in `apps/server/src/queries/move-targets.ts`).
- Offline: `connected=false`. Since when: `lastSeenAt`. `apps/web/src/lib/workstations.ts` (moved there by D1) has
  `offlineNotice` with the 5-minute threshold `OFFLINE_NOTICE_MS`.
- Waiting work:
  - agents: `agents.workstation_id`, status not retired;
  - cards: `cards.claim_workstation_id` with a `claim_id` (the query `unlinkWorkstationIn` uses);
  - places (deploy targets) and their environments: `placesOfComputer` (`apps/server/src/delivery/environments.ts:211`,
    the data behind the Unpair dialog's "unlink impact").
- The move behaviour already exists: `POST /api/workstations/:id/move-agents`, its preview
  `GET …/move-agents/preview` and `GET …/move-targets` in `apps/server/src/routes/sharing.ts` (GWP-75), with the web
  dialog `components/agents/MoveAllAgentsDialog.tsx` used by Workstations, Agents and OrgChart. The `move-agents-off`
  action in `apps/server/src/ceo/actions7.ts` is Ada's wrapper around the same `moveAllAgents`. A move releases the
  card claims so the cards restart on the new computer. **Places are not moved by it.** Today a place is moved per
  environment with `components/environments/ChooseComputerDialog.tsx`.
- Reconnect: the server cannot reach a computer that is offline. The only power action today is `wake` for a Codespaces
  cloud computer (`apps/server/src/cloud/service.ts:483`). For a VPS it is refused with `manual_power`. For everything
  else, "reconnect" means restarting Guildwise on that machine (old way: systemd `aom-runner`, launchd
  `com.guildwisehq.runner`, the Windows scheduled task; docs/RUNNER.md) and watching for it to come back.

### 2.4 D1, the shell this page sits in

- D1 keeps `/settings` → `pages/Settings.tsx` (the personal settings) and adds `MorePagesPanel` at the top of it:
  every page that left the sidebar, grouped, with badges.
- D1's `HealthLine` (sidebar) shows loading / "Could not check" / "N things to check" / "Setup not finished" /
  "Everything is running". In the `check` state it links to `/workstations`, otherwise to `/settings`.
  `useShellHealth` counts offline computers and holds from data the shell already loads; it adds no polling.
- `UserMenu` "Your settings" links to `/settings`. `AppShell` marks `/settings/org` and `/settings/vaults` as Settings
  for the active state. `Breadcrumbs` knows `/settings` and `/settings/org`.

### 2.5 The existing Settings routes and tests

- Routes: `/settings` (personal), `/settings/org` (OrgSettings with `?tab=` members, invitations, guests, plan, storage,
  links…), `/settings/providers`, `/settings/vaults`, `/settings/capabilities`, `/workstations` (+ `/:id/integrations`,
  `/:id/approvals`, `/:id/devops-log`), `/integrations`.
- Unit tests `apps/web/src/test/expert-mode.test.tsx` and `reporter.test.tsx` render `<Settings />` from
  `pages/Settings.tsx` directly. They do not go through the route.
- E2E that open `/settings` and expect the personal items: `e2e/tests/polish.spec.ts` (lines 143, 163, 186,
  `change-picture`, `user-photo`) and `e2e/tests/guide-screenshots.spec.ts` (line 2536, snapshot then the 2FA "Set up"
  button). `e2e/tests/mobile.spec.ts` lists `/settings` in its 390 px smoke list (still valid).

### 2.6 What the boards draw (and do not)

- s-01 (all ok) and s-02 (one problem) show the overview lines **Computer, AI account, Code hosting, Tools, Phone and watch,
  Approval passkey**. In s-02 there is also one line per offline computer (title = its name, "Offline for 2 days. 1 project
  release waits for it.", button **Fix**). Passing lines have no button, only an "Open <line>" chevron. There is a footnote
  "This page replaces the Workstations box in the sidebar and the doctor command." The **six sections**
  (Overview + Computers, AI accounts, Code hosting, Tools, Phones and watches, Organization) are the Settings sub-navigation:
  a left column on a computer, pills on a phone (p-12).
- s-03/s-04 (`/settings/computers`): one card per computer, the offline callout and its two buttons.
  s-05…s-09: the section pages.
- Drawn states: ok (s-01), problem (s-02), offline (s-04). **Not drawn:** no computers, checks running, a check that
  could not run. The prototype `health()` (lines 918-928) has the words for "not set up yet" on every line, and
  the Computers empty card (line 941: "No computer yet", "Agents need one to work on.", "Connect this computer").
- The prototype's "Check again" toast is "Checked 7 things just now".
- Board numbers that do not exist in the product today: "8% of today used" (A8b, GWP-263, does not build a daily share
  either), "Balanced · 12 settings" (A6), "Pause all work here" (no owner pause exists; `ShiftLimitSetting` min is 1).

### 2.7 Section boards owned by other cards

GW2-04 gives s-05 to A8 (GWP-262/263), s-06 to A9, s-07 to B2 (GWP-242) and s-08 to C4. A8b's report says "s-05's shell
is D4, not built" and mounts its components in Integrations > AI runtime. So D4 builds the frame, the overview and
Computers; the other section bodies are those cards' work.

## 3. Options

### 3.1 How check results reach the server

| Option | For | Against |
| --- | --- | --- |
| A. **New `preflight.report` message (runner→server) + `preflight.check` command (server→runner), stored on the workstation row** | Same pattern as toolchains/update-check; the runner runs A2's one evaluation; offline computers keep their last report; "Check again" maps to a command | Needs runner, protocol, migration and handler |
| B. Server derives the lines from facts it already has (runtimes, git, toolchains, connected) | No runner change | Breaks requirement 1 ("reads the A2 check results; does not invent a second set of checks"); misses passkey, disk, sandbox, virtualization |
| C. Browser asks the runner's local approvals page | No server storage | Only works on the computer itself; not organization-wide |

**Chosen: A.** B is a second set of checks, which the card forbids, and C cannot cover the whole organization.

### 3.2 What "six sections" means on screen

| Option | For | Against |
| --- | --- | --- |
| A. **Sections = the Settings sub-navigation (as drawn). The overview shows the drawn lines; each line belongs to one section and opens it** | Matches s-01/s-02/p-12 word for word and layout | Organization has no overview line (none is drawn) |
| B. Overview with six headed groups | Literal reading of the AC | Not drawn; adds headings the boards do not have; conflicts with AC 1 "matches board s-01 in words and layout" |

**Chosen: A.** The AC's "six sections … each filled from the A2 results" is met this way: each check maps to a section
(table 4.2). Its line shows on the overview, and its full record shows on the section page under "Checks on this
computer". The Organization section maps no A2 check today (they are all per computer), which is noted for the owner.

### 3.3 Section pages owned by other cards

| Option | For | Against |
| --- | --- | --- |
| A. **D4 builds the frame, Overview, Computers (s-03/s-04) and the s-09 header over today's OrgSettings; AI accounts, Code hosting, Tools and Phones and watches get the drawn title, subtitle and primary button, then today's screens below, until A8/A9/B2/C4 replace the bodies** | Medium-sized; no duplicate work; every route of the boards exists and works; nothing old is removed | The four section bodies do not look like the boards yet |
| B. D4 builds all bodies as drawn | Pixel match now | Builds A8, A9, B2 and C4 features (plan share, repo scope, tool policy, wrist policy) twice; far beyond "medium" |

**Chosen: A.** A non-blocking question confirms it with the owner (section 9).

### 3.4 Where the personal settings go

`/settings` becomes the overview (s-01 route). The personal items (picture, two-factor, expert mode, briefing,
notifications, blog digest, time zone) move unchanged to **`/settings/account`**. D1's "More pages" moves to
**`/settings/more`**. Both are reached from the Settings sub-navigation below a divider (not drawn: see 6.3) and from the
account menu ("Your settings" → `/settings/account`). `pages/Settings.tsx` keeps its export name `Settings`, so the
unit tests that render it are unchanged.

## 4. Design

### 4.1 Runner (`apps/runner`): report the A2 records

- `apps/runner/src/doctor/run.ts`: split `renderJson` into `buildReport(evals): PreflightReport` (parse + redaction, as
  now) and `renderJson = JSON.stringify(buildReport(…))`. The text and JSON output stay byte-for-byte the same. A2's
  golden test guards that.
- New `apps/runner/src/doctor/reporter.ts`: `PreflightReporter`:
  - `runOnce(reason)`: one evaluation at a time (a second call joins the running one), using `realDoctorProbes`
    (root, paths and the other pairings the daemon already has). It sends `{ type: 'preflight.report', version, checks,
    checkedAt }` on the connection of **every pairing** (each server gets the same facts).
  - Schedule: 60 s after `welcome` (not during startup), then every **6 hours**, and on the `preflight.check` command.
    Named constants. Do not run on every heartbeat: some probes are heavy (the PDF renderer starts Chromium, the SSH check
    opens a connection).
  - The `preflight.check` command answers `command.result { ok: true }` at once and sends the report when done.
- Announce the capability `preflight:1` in `hello.capabilities`.
- Nothing new leaves the computer except the redacted records, which A2 already guarantees are free of tokens, keys and
  credential contents (G2).

### 4.2 Shared (`packages/shared`)

- `protocol/runner.ts`: `PreflightReportMsgSchema = msg('preflight.report', { ...PreflightReportSchema.shape,
  checkedAt: z.iso.datetime() })`. Add it to the runner→server union. Add `'preflight.check'` to the command names with
  payload `z.object({}).strict()`. Add `PREFLIGHT_CAPABILITY = 'preflight:1'`.
- New `preflight/sections.ts`:

```ts
export const HEALTH_SECTIONS = ['computers', 'ai', 'code', 'tools', 'devices', 'org'] as const;
export type HealthSection = (typeof HEALTH_SECTIONS)[number];
/** Record<…> forces a decision for every new A2 id at compile time. Unknown ids from a newer runner: 'computers'. */
export const PREFLIGHT_SECTION: Record<PreflightCheckId, Exclude<HealthSection, 'org'>> = {
  node: 'computers', config: 'computers', sandbox: 'computers', 'sandbox-windows-steps': 'computers',
  'server-connection': 'computers', 'server-ca': 'computers', 'server-health': 'computers',
  'pairing-config': 'computers', 'pairing-server': 'computers', 'sealing-key': 'computers',
  'free-disk': 'computers', virtualization: 'computers', 'handoff-check': 'computers', 'handoff-check-socat': 'computers',
  'claude-cli': 'ai', 'ai-runtime-sign-in': 'ai',
  git: 'code', repos: 'code', 'repo-broken': 'code', 'git-host-sign-in': 'code',
  'upload-scanner': 'tools', 'pdf-renderer': 'tools', 'pdf-renderer-old-folder': 'tools', 'test-service': 'tools',
  'test-services': 'tools', 'test-service-shm': 'tools', 'docker-cli': 'tools', 'docker-daemon': 'tools',
  'devops-box': 'tools', 'docker-server-stack': 'tools', 'pinned-fetch': 'tools', 'yt-dlp': 'tools', 'yt-dlp-unused': 'tools',
  'approval-passkey': 'devices',
};
export const checkIdOf = (recordId: string) => recordId.split(':')[0];
/** failed > needs_you > waiting|running > ok */
export function worstState(states: PreflightState[]): PreflightState { … }
```

  (The builder checks the final id list against A2 as merged; see section 8.)
- New `api/health.ts`: the DTO of the organization read:

```ts
export const HealthComputerSchema = z.object({
  id: z.uuid(), name: z.string(), platform: z.string().nullable(), mine: z.boolean(), ownerName: z.string(),
  connected: z.boolean(), lastSeenAt: IsoTime.nullable(),
  /** null: no report yet. `unsupported`: the runner predates preflight:1. */
  preflight: z.object({ checkedAt: IsoTime, checks: z.array(PreflightCheckSchema) }).nullable(),
  preflightSupport: z.enum(['yes', 'unsupported', 'unknown']),
  check: z.object({ state: z.enum(['idle', 'checking', 'timed_out']), requestedAt: IsoTime.nullable() }),
  agentsWorking: z.number().int(), agentCount: z.number().int(),
  /** Only for computers offline longer than OFFLINE_NOTICE_MS. */
  waiting: z.object({
    agents: z.array(z.object({ id: z.uuid(), name: z.string() })),
    cards: z.array(z.object({ ref: z.string(), title: z.string(), projectName: z.string() })),
    places: z.array(z.object({ placeId: z.uuid(), placeName: z.string(), projectId: z.uuid(), projectName: z.string(),
      production: z.boolean(), environments: z.array(z.object({ env: z.string(), label: z.string() })) })),
  }).nullable(),
  /** The move target is not in this DTO: the web asks the existing GET /api/workstations/:id/move-targets. */
});
export const OrgHealthResponseSchema = z.object({
  computers: z.array(HealthComputerSchema),
  /** Phones: server-side facts (push devices of the caller), not an A2 check. */
  devices: z.object({ phones: z.number().int(), watches: z.number().int() }),
});
```

  Each computer carries raw records, so the web composes lines. That keeps the words in one place (web) and lets
  A3/A4 reuse the same read.

### 4.3 Server (`apps/server`)

- Migration `apps/server/migrations/30xx_workstation_preflight.sql` (next free number when building):
  `ALTER TABLE workstations ADD COLUMN preflight jsonb, ADD COLUMN preflight_checked_at timestamptz,
  ADD COLUMN preflight_requested_at timestamptz;`
- `commands/preflight.ts`:
  - `applyPreflightReport(ctx, wsId, msg)`: `PreflightReportSchema.safeParse` per record (drop invalid ones; bound to
    500), and store `preflight`, `preflight_checked_at = msg.checkedAt` (clamped to now). Wired in `handlers.ts` as
    `case 'preflight.report'`. No ack is needed: a lost report is replaced by the next one.
  - `requestPreflightCheck(ctx, who, orgId)`: for every **connected** computer of the organization that announced
    `preflight:1` and the caller may manage (their own computers; an Owner or Admin: all of the organization's),
    enqueue `preflight.check` unless one was requested in the last 60 s. Set `preflight_requested_at`. Return
    `{ requested: n, skipped: n }`. The model is `update-check.ts`.
- `queries/org-health.ts` `orgHealth(ctx, orgId, viewer)`:
  - computers = active workstations with `wsServesOrgSql(w, $org)` **union** those holding the organization's
    non-retired agents (any status `active`), never another organization's (test). Simulation workstations follow
    `wsServesOrgSql`.
  - `check.state`: `checking` when `preflight_requested_at > coalesce(preflight_checked_at, '-infinity')` and less than
    2 minutes old, `timed_out` when older, else `idle`.
  - `waiting` for offline computers: agents of **this organization** on it (built-ins excluded, as `agentHomes` does);
    cards with `claim_workstation_id = w.id AND claim_id IS NOT NULL AND org_id = $org`; `placesOfComputer(w.id)` filtered
    to this organization's projects.
  - A member who is not Owner or Admin sees every computer's name, state and lines (needed for "is everything working"),
    but `waiting.cards`/`places` only for projects they can see (reuse the project visibility rule of the board query).
- Routes `routes/health.ts` (registered in `app.ts` like the others):
  - `GET /api/org/health` → `OrgHealthResponseSchema` (`requireOrg`).
  - `POST /api/org/health/check` → `{ requested, skipped }` (`requireOrg`).
  - **No new move or reconnect route.** The web calls the existing `/api/workstations/:id/move-agents` (+ preview and
    move-targets) and, for a Codespaces computer, the existing cloud `wake` route.
- No route here calls a model or a provider, or stores a credential. The only data stored is the redacted check records
  (AC 7). A server test asserts that a report whose detail contains a token-looking string is stored redacted. The runner
  redacts it already; the server keeps it as sent, so the test proves the runner path. On the server side, assert that
  `orgHealth` never selects a column holding a secret.

### 4.4 Web (`apps/web`)

**Routes** (`router.tsx`): a layout route `/settings` → `pages/settings/SettingsLayout.tsx` with children:

| Path | Element | Board |
| --- | --- | --- |
| index | `SettingsOverview` | s-01, s-02, p-12 |
| `computers` | `SettingsComputers` | s-03, s-04 |
| `ai` | `SettingsAi` (frame + today's AI runtime screen) | s-05 |
| `code` | `SettingsCode` (frame + today's git section) | s-06 |
| `tools` | `SettingsTools` (frame + today's toolchains) | s-07 |
| `devices` | `SettingsDevices` (frame + `NotificationSettings` devices part) | s-08 |
| `org` | `OrgSettings` inside the frame, with the s-09 title/subtitle | s-09 |
| `account` | `Settings` (today's personal page, unchanged, without `MorePagesPanel`) | (not drawn) |
| `more` | `MorePagesPanel` (from D1) | (not drawn) |

`/settings/vaults`, `/settings/capabilities` and `/settings/providers` stay where they are, outside the frame. No route
is removed.

**SettingsLayout**: the `SNAV` of the prototype. On a computer, a 220 px left card with icon + label: Overview (home),
Computers (laptop), AI accounts (spark), Code hosting (github), Tools (wrench), Phones and watches (watch),
Organization (building). Below a divider come "Your account" and "More pages". On a phone, a pill row. `NavLink` gives
the active state and `aria-current`. The page header (title, subtitle, primary button) belongs to each child.

**SettingsOverview** (`pages/settings/SettingsOverview.tsx`, plus `components/health/`):
- Header: "Is everything working?" / "One list of what your team depends on. Each line that is not green has a
  button that fixes it." / button "Check again" (icon refresh). Footnote: "This page replaces the Workstations box in
  the sidebar and the doctor command."
- `useOrgHealth()` (`api/queries/health.ts`, key `['org-health']`). It refetches every 10 s while any computer is
  `checking`, else every 60 s. Invalidate it on presence events, where `['workstations']` is invalidated.
- `buildHealthLines(data, now)` (pure, `components/health/lines.ts`, unit-tested) returns lines
  `{ key, title, detail, tone: 'ok'|'waiting'|'failing'|'neutral', section, fix?: { label, to | action } }`, in the drawn
  order:
  1. **Computer**: ok → online computers: one → "<name> online, private space ready" (needs `sandbox` ok); two →
     "<A> and <B> online"; three or more → "<A>, <B> and <C> online". None at all → "No computer connected", failing,
     fix "Connect" → `/start/computer` when A3 exists, else the existing add-computer wizard (`/workstations?add=1`).
  2. **One line per offline computer** (offline ≥ `OFFLINE_NOTICE_MS`): title = name, detail "Offline for {span}. {what
     waits}." where span uses the `offlineNotice` buckets ("2 days", "3 hours", "12 minutes"). "What waits": the first
     that applies of "{n} project release(s) wait(s) for it." (places with environments), "{n} card(s) wait(s) for it.",
     "{n} agent(s) wait(s) for it.", else "Nothing waits for it." Failing; fix "Fix" →
     `/settings/computers#computer-<id>`.
  3. **One line per online computer with a computers-section check not ok**: title = name, detail = the worst
     record's `detail`, fix by `fixId` (table below), else "Fix" → `/settings/computers#computer-<id>`.
  4. **AI account**: records `ai-runtime-sign-in`/`claude-cli` across connected computers. All ok → "<Runtime> signed
     in" from the record title/runtime. Add ", {n}% of today used" **only** when a daily share is available (not today,
     see 6.2). A runtime in usage limit (existing `runtimes[].usage === 'limited'`): "<Runtime> reached its limit until
     {time}", waiting. needs_you → "Not signed in", fix "Sign in".
  5. **Code hosting**: `git-host-sign-in` ok → "GitHub connected, checked {relative checkedAt}" (provider name from
     the record or `git.connections`). SSH-only ok → "Connected with an SSH key, checked …". needs_you → "Not
     connected", fix "Connect". Code kept local (A10, when present) → "Code kept on this computer. GitHub not connected.",
     waiting, fix "Connect".
  6. **Tools**: all tools-section records ok → "All tools your projects need are installed". No project yet →
     "Installed when a project needs them", neutral, no button. A record not ok → its detail, fix by `fixId` or "Fix" →
     `/settings/tools`.
  7. **Phone and watch** (server facts, not A2): phone + watch → "Phone and watch get approvals". Phone only → "Phone
     connected, no watch", ok, with the chevron. None → "No phone yet. Decisions wait until you are at a computer.",
     waiting, fix "Add" → `/settings/devices`.
  8. **Approval passkey**: `approval-passkey` ok → "Created on <computer name>". needs_you → its detail, fix "Fix" →
     the fixId target. No computer → "Created when you connect a computer", neutral.
- A line in **waiting** state while its computer is `checking` reads "Checking…", tone waiting, and has no button
  while the check runs (it is not a problem yet). When `timed_out`, the line goes back to the last record and adds
  "{name} did not answer. Check again." with fix "Check again".
- Passing and neutral lines show the chevron icon button with `aria-label="Open <title>"` → the line's section (the
  drawn "Open Computer", "Open AI account", …). It is navigation, not a fix. Failing and waiting lines show exactly one
  button (`fix`) and no chevron (AC 3).
- `fixId` → action (`components/health/fixes.ts`, one table, exhaustive `Record<PreflightFixId, …>`):

| fixId | Label | Goes to |
| --- | --- | --- |
| `connect-code-hosting`, `add-ssh-key` | Connect | `/settings/code` (→ A9's `/start/github` once it exists) |
| `sign-in-ai`, `install-ai-runtime` | Sign in | `/settings/ai` (→ A8's `/start/ai` once it exists) |
| `create-approval-passkey`, `trust-approval-passkey` | Fix | `/workstations/:id/approvals` (today's approvals page) |
| `free-disk-space`, `install-wsl2`, `upgrade-to-wsl2`, `turn-on-virtualization`, `turn-on-windows-feature`, `install-pdf-renderer`, `install-yt-dlp` | Fix | `/settings/computers#computer-<id>`: that card shows the record detail and the old-way step ("On <computer>, run `guildwise-runner doctor`"), and the desktop app (A4) replaces it |

- "Check again": `POST /api/org/health/check`. While pending, the button is busy. Then a toast: "Checked {n} things
  just now", where n is the number of lines. If the request was skipped because of the one-a-minute limit, show the same
  toast and the current lines. If no computer is connected: "No computer is online to check."

**States of the overview** (AC 5):

| State | Shows |
| --- | --- |
| Loading | `PageSkeleton label="Checking…"` inside the frame |
| Failed (request failed) | `ErrorBox` + "Could not check" + "Check again" (same words as D1's health line) |
| Empty (no computers) | The lines with their "not set up" words above (prototype `health()`): "No computer connected" (Connect), "Not signed in" (Sign in), "Not connected" (Connect), "Installed when a project needs them", "No phone yet. Decisions wait until you are at a computer." (Add), "Created when you connect a computer" |
| Waiting (checks running / no report yet) | Line detail "Checking…", tone waiting, no button |
| A check could not run | Runner without `preflight:1`: computer line "{name} cannot report its checks yet. Update Guildwise on it." fix "Update" → `/settings/computers#computer-<id>` (today's Check for updates). A record `failed` whose detail says it could not run is shown as is |
| Problem (s-02) | Failing lines with their one button |
| All ok (s-01) | All green, chevrons only |

**SettingsComputers** (`pages/settings/SettingsComputers.tsx`, `components/health/ComputerCard.tsx`,
`OfflinePanel.tsx`):
- Header: "Computers" / "Where your agents work. Each one has a private space the agents cannot leave." / button "Add
  a computer" (→ `/start/computer` or today's add-computer wizard).
- Empty: card "No computer yet" / "Agents need one to work on." / "Connect this computer".
- One card per computer (`id="computer-<id>"`, scrolled to by hash): name; "{OS} · {n} agents working" (OS from
  `platform`: Windows, macOS, Linux; "idle" when 0, as the prototype does); chip Online/Offline. On an online card, the
  rows (check icon + label + value) as drawn:
  - "Agents' private space" → Healthy / the `sandbox` record detail;
  - "Careful by default" → "Balanced" / "Strict" from the reported trust profile **when the server has it**, else the
    row is omitted (A6 owns it, 6.2);
  - "Guildwise app" → "{runnerVersion}, updates itself" / "{runnerVersion}, update waiting" from `runnerUpdate`;
  - "Disk used by projects and tools" → the `free-disk` record detail.
  - Below the rows: "Checks on this computer", a collapsed list of every record (title, state, detail). This is the
    doctor list for the old way, and it carries the AC's "every check per section".
  - Buttons: "Safety settings" → `/workstations/:id/approvals`; "Remove" → the existing `RetireWorkstationDialog`.
    "Pause all work here" is **not built** (no owner pause exists; 6.2).
- **OfflinePanel** (s-04), on an offline card:
  - "Linux · last seen {relative lastSeenAt}" and the Offline chip;
  - callout: "The {computer kind} stopped answering on {weekday or date of lastSeenAt}." The kind is "server" for Linux
    without a display / cloud computer, else "computer". Builder's call on the rule; keep it simple: cloud or VPS →
    "server", else "computer".
  - second line: "Most often it was restarted and Guildwise did not start again." then the waiting work, as drawn:
    "{Project}’s release to the {environment label} waits for it." per place; then "{n} cards wait for it: {refs}." and
    "{agents} work here." when present;
  - **Try to reconnect** (primary): a Codespaces cloud computer calls the existing `wake`. Every other computer opens a
    small sheet with the old-way step for its OS (Linux: `systemctl --user restart aom-runner`; macOS:
    `launchctl kickstart -k gui/$(id -u)/com.guildwisehq.runner`; Windows: "Sign in to the PC; Guildwise starts with
    it"; check against docs/RUNNER.md), and the page watches `connected` for 2 minutes: "Waiting for {name}…" →
    on success the card turns Online with a toast "{name} is back"; on timeout: "{name} did not answer. Move its work
    or try again later."
  - **Move its work to {target}**: target = the first online computer of the caller from
    `GET /api/workstations/:id/move-targets`. With more than one target, the button reads "Move its work…" and the
    existing dialog lets the user choose. With none, the button is hidden and the line says "Connect another computer to
    move its work." It opens the existing **`MoveAllAgentsDialog`** with the source and the preselected target (add an
    optional `initialTargetId` prop, nothing else). After success, invalidate `['org-health']`, `['workstations']` and
    `['agents']`. The card updates: no agents, no cards. Places still bound to the computer stay listed, each with
    "Choose another computer" → the project's environments page, where `ChooseComputerDialog` moves it. That is the
    existing per-place flow, not a second move flow.

**Section frames** (`SettingsAi`, `SettingsCode`, `SettingsTools`, `SettingsDevices`): each has the drawn title,
subtitle and primary button, then today's screen for the caller's own computer (first online, with a
`WorkstationChooser` when there are several):
- AI accounts: "AI accounts" / "The plans your agents think with. Sign-ins stay on your computers." / "Add an AI
  account". Body: `AiRuntimeSection` (with A8b's components once merged). Empty: "Not signed in" + "Sign in to your AI".
- Code hosting: "Code hosting" / "Where your repositories live and how your team reaches them." Body: today's git
  integration section. Empty: "Not connected" / "Sign in once. No keys to make." / "Connect GitHub".
- Tools: "Tools" / "What is installed for your agents, and who may install more. You do not install anything yourself."
  Body: today's toolchain list (`AgentToolchains`). Empty: "Nothing yet. Tools are installed when a project needs them,
  inside the agents’ private space."
- Phones and watches: "Phones and watches" / "Where decisions reach you, and what each device may decide." / "Add a
  device" → the existing push sign-up. Body: the devices part of `NotificationSettings`.
- Organization: "Organization" / "Name, people and what leaves your computer." above today's `OrgSettings` tabs (the
  `?tab=` deep links keep working).

**Shell edits** (in D1's files):
- `HealthLine`: link `check` → `/settings` (was `/workstations`). The count stays D1's (offline computers + holds); no
  new query in the shell.
- `UserMenu` "Your settings" → `/settings/account`.
- `AppShell` active-state rule: every `/settings/*` → Settings (keep `/settings/vaults`).
- `Breadcrumbs`: Settings › Computers / AI accounts / Code hosting / Tools / Phones and watches / Organization / Your
  account / More pages.
- `CommandPalette`: entries for the six sections and "Your account". The old name "Workstations" stays an alias of
  `/workstations`.
- `pages/Settings.tsx`: remove `<MorePagesPanel />` (it moves to `/settings/more`). The header becomes "Your account" /
  "Your picture, notifications, time zone and security." Everything else is unchanged.
- Help: `apps/web/src/help/articles/getting-started.md` (D1 edited it). One sentence: Settings opens on "Is everything
  working?". Docs needed: no, so nothing more.

## 5. Acceptance criteria → design

| AC | Where |
| --- | --- |
| Overview matches s-01, reachable from the D1 shell | `SettingsOverview` at `/settings`; Settings entry and health line of D1 lead there; layout per 4.4 |
| Six sections in order, filled from A2 | `SettingsLayout` nav order; `PREFLIGHT_SECTION` maps every A2 id; overview lines + "Checks on this computer"; org-wide via `GET /api/org/health` |
| One fix per failing/waiting line, none on passing | `buildHealthLines` + `fixes.ts`; unit test asserts button counts |
| Offline computer: since when, waiting work, Reconnect + Move; line updates | `OfflinePanel`, `waiting` in the DTO, existing `move-agents` + `MoveAllAgentsDialog`, cloud `wake`; invalidation |
| Empty, waiting, failed states | State table in 4.4; words from boards/prototype |
| Words | Drawn words as constants in `components/health/words.ts` with the board name; undrawn words marked (6.3) |
| No model call, no sign-in stored | Only redacted records stored; no provider call in `health.ts`/`preflight.ts`; server test |
| Old way works | Personal settings at `/settings/account` unchanged; `/workstations`, installer, SSH keys, hire one agent untouched; `doctor` text unchanged (A2 golden test) |

## 6. Risks and deviations

### 6.1 Risks

- **Probe cost.** A full doctor run every 6 hours is acceptable. Running it on every connect would be too much while
  restarts loop: hence the 60 s delay and the join of concurrent runs. The one-a-minute limit holds "Check again" back.
- **Multi-pairing runners** send the same report to each server. That is fine, because records hold no
  organization data.
- **Older runners** never send a report. They show "cannot report its checks yet. Update Guildwise on it."
  (`preflightSupport: 'unsupported'`), never a false green.
- **Visibility.** Members see other people's computer names and states. Today `/api/agents/workstations` shows
  computer names to Owners/Admins only. If the owner wants members to see only their own computers, the query filter
  is one line. Default here: everyone in the organization sees names and states, and only Owners/Admins and the
  computer's owner get the action buttons.
- **D1 not merged.** The shell edits are small and named. If D1 changes `HealthLine`/`UserMenu`, adjust them.

### 6.2 Not built here (drawn, but owned elsewhere or no backing feature)

- "8% of today used" / "62% of today used": no daily share exists. The line shows "<Runtime> signed in" until A8
  delivers a share.
- "Balanced · 12 settings": the row is shown only when the trust profile is on the server (A6).
- "Pause all work here": no owner pause exists. Building one is a new dispatcher rule, outside this card.
- Section bodies s-05 to s-08 as drawn: A8/A9/B2/C4.
- The Organization section has no overview line: none is drawn and no A2 check is organization-wide.

These go in the card thread, not the backlog (card rule).

### 6.3 Words not drawn (marked as pending owner confirmation in `words.ts`)

"Your account", "More pages" (D1's), "Checking…", "Could not check" (D1's), "{name} cannot report its checks yet. Update
Guildwise on it.", "{name} did not answer. Check again.", "Waiting for {name}…", "{name} is back", "No computer is online
to check.", "Connect another computer to move its work.", "Choose another computer", the Try to reconnect sheet text,
and the "{n} cards wait for it" / "{agents} work here" lines.

## 7. Tests

- Runner: `test/doctor-reporter.test.ts`: one run at a time (join), the schedule (fake timers: 60 s, then 6 h),
  the `preflight.check` command sends a report, the message parses with `PreflightReportMsgSchema`, and a detail with a
  token is redacted. A2's golden test still passes (text and JSON unchanged).
- Shared: `PREFLIGHT_SECTION` covers every id (type) and `worstState` order.
- Server: `test/org-health.test.ts`: computers of the organization only (serving or holding its agents; another
  organization's computer is absent); report stored and invalid records dropped; `check.state` transitions; offline
  `waiting` (agents, cards, places of this organization only); `POST …/check` enqueues `preflight.check` only for
  connected `preflight:1` computers the caller may manage, one a minute; no model or provider service is called
  (stub `ctx.services` and assert untouched).
- Web (vitest + testing library), `test/settings-health.test.tsx`: six nav entries in order; lines from mocked results in
  the drawn order; failing line has exactly one button and a passing line none (chevron only); empty, loading,
  failed, checking and unsupported states with their words; offline panel shows since-when, the waiting work and both
  buttons; Move opens `MoveAllAgentsDialog` with the target preselected and the line updates after the mutation (MSW).
  `buildHealthLines` gets pure unit tests. Existing `expert-mode`, `reporter`, `help`, `releases`, `automations`,
  `nav-shell` and `palette` tests pass (update `nav-shell`/`palette` for the new links).
- E2E (tester): the specs in the card's test plan. Changes to existing specs are recorded for the tester:
  `polish.spec.ts` and `guide-screenshots.spec.ts` open `/settings/account` instead of `/settings` for the personal
  items.

## 8. Assumptions about unlanded dependencies

1. **A2 (GWP-233)** merges with `PreflightCheckSchema`/`PreflightReportSchema`, `PREFLIGHT_CHECK_IDS`, `PREFLIGHT_FIX_IDS`
   in `packages/shared/src/preflight` and `evaluateDoctor`/`realDoctorProbes`/`renderJson` in `apps/runner/src/doctor`,
   as on its branch today. If ids or fix ids change, `PREFLIGHT_SECTION` and `fixes.ts` fail to compile and are updated.
   If the module paths change, only imports change.
2. **A2 does not report to the server.** If A2 (or A3/A4) adds a report message first, D4 uses that one and drops 4.1
   and the protocol part of 4.2.
3. **D1 (GWP-234)** merges with `/settings` still the personal page plus `MorePagesPanel`, `HealthLine` linking `check`
   to `/workstations`, `UserMenu` "Your settings" → `/settings`, and `lib/workstations.ts` `offlineNotice`. If D1 already
   made `/settings` a layout, D4 fills it instead of adding one.
4. Not landed and not required: A3 `/start/*`, A6 trust profile on the server, A8 `/start/ai` and plan share, A9
   `/start/github`, C4. D4 links to today's screens and switches a link when those routes exist.

## 9. Open question for the owner (asked non-blocking)

Scope of the section pages: D4 builds the Settings frame, the overview, Computers (s-03/s-04) and the Organization
header. AI accounts, Code hosting, Tools and Phones and watches get their drawn title, subtitle and button over today's
screens until A8, A9, B2 and C4 deliver the drawn bodies. "Pause all work here" and the "% of today used" figure wait
for features that do not exist yet. Recommended. The alternative is building all drawn bodies in D4 (large, and it
duplicates those cards).

## 10. Size

Runner (reporter, small), shared (protocol, sections, DTO), server (migration, handler, query, two routes), web
(layout, overview, computers + offline panel, four frames, routing and shell edits, tests): well over 200 changed lines
across four packages. Recorded as large.
