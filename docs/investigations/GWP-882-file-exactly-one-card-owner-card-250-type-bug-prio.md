# Settings after a first install: page wider than the screen, misleading and old texts

Design for the bug "Settings after a first install: page wider than the screen, and texts that mislead or use old words" (R1 to R5). Branch: development. The change stays small: layout classes, one new computer state, text changes, and two small server fields.

## Question

1. R1: why does Settings > Organization get wider than the window, and which other settings pages have the same problem?
2. R2: can the web tell "linked, never connected" apart from "connected before, now offline", and does it know when the computer was linked?
3. R3 to R5: where does each text come from, and where is the right place to change it?

## Findings

### R1: page wider than the window

- `SettingsLayout` (`apps/web/src/pages/settings/SettingsLayout.tsx:64`) is a block-level flex row. Its page slot `<div className="min-w-0 flex-1">` is correct.
- `SettingsOrg` (`pages/settings/SettingsSections.tsx`) puts `OrgSettings` inside `Frame`, which is `flex flex-col gap-4`.
- `OrgSettings` renders `<div className="mx-auto flex max-w-4xl flex-col">` (`pages/OrgSettings.tsx:91`). In a flex column, a child with auto side margins does not stretch. It gets its fit-content width, and that width is never smaller than its min-content width. The tab strip (`components/ui/Tabs.tsx`) is a flex row of `shrink-0 whitespace-nowrap` buttons. Its min-content width is the sum of all tabs, about 1,100 to 1,400 px for an Owner. The column therefore grows to the tab strip's width. The strip's `overflow-x-auto` never takes effect, because the strip is never narrower than its content. The extra width overflows the `min-w-0` slot, and the whole document scrolls sideways. This matches the measured 1220 px at 768 and 1420 px at 1024 and 1280.
- Fix: give the column a definite width, `w-full min-w-0`. `max-w-4xl` still caps it and `mx-auto` still centres it. The tab strip then stretches to the column width and scrolls inside itself, as `Tabs` already allows.
- Other settings pages:
  - Inside the Settings section (Overview, Computers, AI accounts, Code hosting, Tools, Phones and watches, Ada, Organization, Your account, More pages), only Organization has a tab strip (grep for `<Tabs` and `role="tablist"`).
  - Outside the section, `/settings/capabilities` (`pages/Capabilities.tsx:45`, `mx-auto flex max-w-5xl flex-col` with `<Tabs>`) has the same column. Its parent is a block (the AppShell content div), so it does not overflow today. The same two classes make it safe there too, so apply them for consistency (the card asks for every settings page with this column and a tab strip).
  - No other `/settings/*` route has a tab strip.

### R2: "Offline" for a computer that never connected

- The health data (`GET /api/org/health`, `apps/server/src/queries/org-health.ts`, schema `HealthComputerSchema` in `packages/shared/src/api/health.ts`) has `connected` and `lastSeenAt`.
- `workstations.last_seen_at` is null from linking (the `WorkstationPaired` projection inserts no value) until the first `hello` (`runner-gateway/handlers.ts:1503`) or socket touch (`gateway.ts:226`).
- So **`!connected && lastSeenAt === null` means "linked, never connected"** with no new state on the server.
- The link time is `workstations.paired_at`. It is in `WorkstationDto.pairedAt`, but not in the health data. It has to be added (one optional field) for the 30-minute rule.
- `isOffline(c, now)` (`components/health/lines.ts`) treats `lastSeenAt === null` as offline. That is why every place shows the Offline panel and line.
- Where the state is shown:
  1. Settings > Computers, own computer: `WorkstationCard.tsx:338`, `offline ? <OfflinePanel> : <HealthRows>`.
  2. Settings > Computers, another member's computer: `ComputerCard` in `SettingsComputers.tsx:195-222`. This covers the badge "Offline", the subtitle "last seen never" and `OfflinePanel`.
  3. Settings overview / health overview ("Is everything working?"): `buildHealthLines` in `components/health/lines.ts`. Line 1 says "No computer connected" (failing, Connect). Line 2 adds a failing "Offline. Nothing waits for it." line with a Fix button per computer. `SettingsOverview.tsx` is the only page that shows these lines. The card's "health overview" and "Settings overview" are this same page.
  4. Home, the Computers tile: `computersTile` (`components/home/format.ts`), fed by `computersBlock` in `apps/server/src/queries/home-summary.ts`. With one linked, never-connected computer it says "0 of 1 online · X is offline".
- `offlineNotice` (`lib/workstations.ts`) already returns null when `lastSeenAt` is null. No change is needed there.

### R3: Code hosting, not signed in

- `GitHubForge.status()` (`apps/runner/src/forge/github.ts:141-146`) returns `detail: "Run \`gh auth login --web\` (or \`<cli> git-connect github\`) on this workstation."`. The sister forges return similar command texts for `not_connected`: `gitlab.ts:84-88`, `bitbucket.ts:58-66` and `azure.ts:169-177`.
- The detail reaches the web through `git.connections` and integration statuses (`apps/web/src/lib/code-hosting.ts`, `fromGit`/`fromStatuses`). `CodeHostRow` (`components/settings/CodeHosting.tsx:298`) prints it under the badge, next to the Connect button.
- The same detail is used in the terminal: the doctor check `apps/runner/src/doctor/checks/git-host.ts` (`sentence()`) and `aom git status`.
- Changing the runner text alone would put "Click Connect" into the terminal, and runners already installed would keep the old text. The web should therefore show its own sentence for a not-connected forge row. The runner keeps the command for the terminal, with "computer" instead of "workstation" (only `github.ts` uses that word).

### R4: Connect Claude Code

- `packages/shared/src/integrations/registry.ts:134-135` is the `warning` of the `setup_token` method of `claude-code`.
- `IntegrationTile` ("How to set it up") and the Connect dialog show it.
- Change it to the owner's words.

### R5

- (a) `apps/runner/src/integrations/jira.ts:46`: `'No Jira credentials are saved on this workstation.'`. The Integrations page shows it as the Jira status detail.
- (b) The placeholder `<runner command>` (`RUNNER_COMMAND_PLACEHOLDER`, `packages/shared/src/security/runner-command.ts:11`) appears on the Integrations page in two places:
  - **"From a terminal"** of every tile (`IntegrationTile.tsx:358-380`, from `integrationCli(kind, instance, ctx.runner)`).
  - `<RunnerCommand>` in `pages/Integrations.tsx:88,167`.

  `ctx.runner` is `WorkstationDto.localAuthority`, built by `localAuthorityDto` (`apps/server/src/queries/misc.ts:734`). That function reads `cli`/`shortCli` **only from the live connection**, so an offline computer always gets the placeholder. During a first install (steps 10 to 17) and after any restart the command is "not known", although the runner reported it before. A never-connected computer has never reported a command at all.
- (c) `packages/shared/src/roles/builtin.ts:613`, purpose of the `devops` role (version 12). The Organization chart (`pages/OrgDesigner.tsx:333`) reads the purpose from the **registered** role version in `role_definitions` (`apps/server/src/catalogue/boot.ts` registers each built-in version once and never updates it). A text change only reaches the page with a **version bump to 13**, as the last DevOps text change did (commit d18c3b1fe: `version`, `packages/shared/test/fixtures/builtin-definitions.snapshot.json`, `packages/shared/test/devops-role-sections.test.ts`).
- (d) `apps/runner/src/setup/setup.ts:293` and `:307`: "…later on the website, in Settings for your CEO." The question lines above it (`involvementQuestionLines`, `setup/trust.ts:132`) say "You can change this at any time in Settings > Ada.", with `withCeoName` putting in the CEO's name.

## Options compared

| Item | Option A | Option B (chosen) |
|---|---|---|
| R1 | Fix `Tabs` (e.g. `max-w-full`, `w-0 min-w-full`) | Fix the page column (`w-full min-w-0`). This is the real cause, touches no component used on 20 pages, and is what the card asks for. |
| R2 state | New server state "never connected" | Derive it on the web from `lastSeenAt === null` and add only `pairedAt` to the health data (one optional field, no migration). |
| R2 Home | Change `AgentHome` (shared DTO used by move targets) | Run one extra small query in `computersBlock`, plus two optional fields on the Home schema. |
| R3 | Change the runner texts to "Click Connect" | The web shows its own sentence for `not_connected` forge rows. Runner texts stay for the terminal (word fix only). This also covers runners already installed. |
| R5b | Show a bare `guildwise-runner` | (1) The server keeps the last reported short command and uses it when the computer is offline. (2) The Integrations page never prints the placeholder: when the command is still unknown, it shows a plain sentence instead. |
| R5c | Change the text only | Change the text **and bump to v13**; without the bump the page never changes. |

## Design

### R1: layout (apps/web)

- `pages/OrgSettings.tsx:91`: `className="mx-auto flex w-full min-w-0 max-w-4xl flex-col"`.
- `pages/Capabilities.tsx:45`: `className="mx-auto flex w-full min-w-0 max-w-5xl flex-col"` (same column with a tab strip under `/settings`; no visible change today, guards the same trap).
- Nothing else changes: `Tabs` already has `overflow-x-auto`, so it now scrolls inside itself.
- Unit test (jsdom has no layout): in `settings-org-frame.test.tsx`, assert that the column carries `w-full` and `min-w-0`. The browser test is the real check (see Tests).

### R2: "Being set up" (packages/shared, apps/server, apps/web)

**Shared**

- `packages/shared/src/api/health.ts`, `HealthComputerSchema`: add
  ```ts
  /** When the computer was linked (paired); absent from an older server. */
  pairedAt: IsoTime.nullable().optional(),
  ```
- `packages/shared/src/api/home.ts`, `computers`: add
  ```ts
  /** Linked computers that never connected yet (first install still running); not counted as offline. */
  settingUp: z.number().int().nonnegative().default(0),
  settingUpNames: z.array(z.string()).max(3).default([]),
  ```
  `offlineNames` then lists only computers that connected before.

**Server**

- `apps/server/src/queries/org-health.ts`: select `w.paired_at` and return `pairedAt: iso(w.paired_at)`. The `offline`/`waiting` logic stays as it is.
- `apps/server/src/queries/home-summary.ts` `computersBlock`:
  - After `agentHomes`, run one query: `SELECT id FROM workstations WHERE id = ANY($1::uuid[]) AND last_seen_at IS NULL AND NOT connected`. This gives the never-connected set.
  - `offlineNames` = not connected and not in the set.
  - `settingUp` = size of the set; `settingUpNames` = the first 3 names of the set, by name.
  - `online` and `total` stay as they are.

**Web: logic**

In `components/health/lines.ts`, next to `isOffline`:

```ts
/** Linked but never connected yet (a first install between linking and the first start). */
export const isSettingUp = (c: HealthComputer) => !c.connected && c.lastSeenAt === null;
/** After this long without a first connection the setup line asks to run the setup command again. */
export const SETTING_UP_LATE_MS = 30 * 60_000;
export const settingUpLate = (c: HealthComputer, now: number) =>
  !!c.pairedAt && now - Date.parse(c.pairedAt) >= SETTING_UP_LATE_MS;
```

`isOffline` stays **unchanged**: it still returns true for a never-connected computer. AI accounts, Code hosting, the Move button guard in `WorkstationCard.tsx:307` and `SafetyButton` keep their behaviour. The new state is checked **before** the Offline branch only where the card asks for it.

**Web: words**

In `components/health/words.ts` (`HEALTH_WORDS`):

```ts
settingUp: 'Being set up. It appears here as soon as the setup on that computer is finished.',
settingUpLate: 'Still not here after 30 minutes? Run the setup command on that computer again.',
settingUpBadge: 'Being set up',
```

**Web: components**

- `components/health/ComputerHealth.tsx`: add `SettingUpPanel({ c })`.
  - It renders `data-testid={`setting-up-${c.id}`}`, a neutral box (not the danger fill) with `W.settingUp`.
  - When `settingUpLate(c, Date.now())`, a second line `W.settingUpLate` (`data-testid={`setting-up-late-${c.id}`}`).
  - No buttons: no "Try to reconnect" and no "Move its work".
- `components/workstations/WorkstationCard.tsx:338`: `health && (isSettingUp(health) ? <SettingUpPanel c={health} /> : offline ? <OfflinePanel …/> : <HealthRows …/>)`. `ChecksBlock` already says "They come about a minute after X connects", and `SafetyButton` stays hidden because `offline` is still true.
- `pages/settings/SettingsComputers.tsx` `ComputerCard`:
  - When `isSettingUp(c)`: subtitle `${osOf(c.platform)} · ${W.settingUpBadge.toLowerCase()}` (instead of "last seen never"), `<Badge tone="neutral">{W.settingUpBadge}</Badge>` instead of the danger "Offline", and `<SettingUpPanel>` instead of `OfflinePanel`.
  - The rest is unchanged.
- `buildHealthLines` (Settings overview):
  - **Line 1 (Computer)**: when `online.length === 0` and at least one computer `isSettingUp`, push `{ key: 'computer', title: 'Computer', detail: `${names} ${one ? 'is' : 'are'} being set up`, tone: 'neutral', section: 'computers' }`. Neutral means no fix button; the row opens Computers. This replaces "No computer connected / Connect", which misleads during setup. Use `joinNames` like the online branch does. When nothing is set up, the line stays as today.
  - **Line 2 (offline loop)**: `if (isSettingUp(c))` push `{ key: `setting-up-${c.id}`, title: c.name, detail: HEALTH_WORDS.settingUp, tone: 'neutral', section: 'computers' }` while it is under 30 minutes. After that, push `tone: 'waiting'` with `detail: `${settingUp} ${settingUpLate}`` and `fix: { label: 'Fix', to: computerAnchor(c.id) }`, because a waiting line must have exactly one fix (see the `HealthLine` comment). Then `continue`. Otherwise keep the existing offline line.
- Home `components/home/format.ts` `computersTile`:
  - `offline = c.total - c.online - (c.settingUp ?? 0)`.
  - When `c.total === 1 && c.settingUp === 1`: `{ value: HOME_WORDS.beingSetUp /* 'Being set up' */, sub: c.onlyName ?? '' }`.
  - When `offline === 0 && settingUp > 0`: `sub = settingUp === 1 ? `${settingUpNames[0]} is being set up` : `${settingUp} computers are being set up``.
  - Otherwise as today (offline names now exclude computers being set up).
  - Add the two new words to `components/home/words.ts`.
- Help: `apps/web/src/help/articles/troubleshooting.md`, at the top of "A computer shows "Offline"", add: *A computer you just linked shows **Being set up** until the setup on it has finished and the Guildwise app has connected for the first time; that is not Offline. If it still shows after 30 minutes, run the setup command on that computer again.* Leave `page-help-content.ts` as it is: its "Try to reconnect" text still describes the offline case correctly.

Time: the 30-minute line appears at the next render. The health query is refetched on socket events and on navigation, which is enough. No new timer is needed.

### R3: Code hosting (apps/web, apps/runner)

- `components/settings/code-hosting-words.ts` (`CODE_WORDS`): add `notSignedIn: 'Not signed in. Click Connect to sign in here.'`.
- `CodeHosting.tsx` `CodeHostRow`, line 298: for a forge row (`fact.host !== 'ssh'`) with `fact.state === 'not_connected'`, render `<p className="mt-1 text-xs text-subtle" data-testid={`code-${ctx.workstationId}-${fact.host}-detail`}>{W.notSignedIn}</p>`. For every other case keep today's line (`fact.detail` when not connected or needing attention). The badge stays "Not connected" and the Connect button stays.
- `apps/runner/src/forge/github.ts:145`: `… on this computer.` instead of `… on this workstation.`. The other forge texts have no "workstation". They keep their commands for the terminal (doctor, `aom git status`) and are not changed.

### R4: Claude window (packages/shared)

`registry.ts:134-135`, `warning: 'A Claude subscription is for one person. This computer gets its own sign-in that lasts about a year.'`

### R5

- (a) `apps/runner/src/integrations/jira.ts:46`: `detail: 'Jira is not connected on this computer.'`.
- (b) The runner command:
  1. **Server keeps the last short command.**
     - Add a migration `apps/server/migrations/3084_workstation_runner_short_cli.sql`: `ALTER TABLE workstations ADD COLUMN IF NOT EXISTS runner_short_cli text;`. Follow `3083_workstation_runner_install.sql` for the style, and check the latest number on the branch.
     - In the `hello` UPDATE (`runner-gateway/handlers.ts:1503`), also set `runner_short_cli = $13`. The value is `msg.local?.shortCli` when it passes `SHORT_CLI_RE`, else null. Validate on write as well; `runnerCliPrefix` validates again on read.
     - In `localAuthorityDto` (`queries/misc.ts:743-744`), change **only** the short command to: `shortCli: conn ? (conn.local?.shortCli ?? null) : ((w.runner_short_cli as string | null) ?? null)`.
     - Leave `cli` as it is: `UninstallPanel` uses it, and the card says nothing else changes.
     - `runnerCliPrefix` prefers `shortCli`, so every page then shows the computer's real short command while it is offline too.
  2. **The Integrations page never prints the placeholder.**
     - In `IntegrationTile.tsx` "From a terminal": when `cli.startsWith(RUNNER_COMMAND_PLACEHOLDER)`, do not render the `<code>{cli}</code>` box. Render instead `<p data-testid="tile-terminal-unknown">The command shows here as soon as {ctx.workstationName} has connected.</p>`, then the existing `RUNNER_COMMAND_HELP` line.
     - In `pages/Integrations.tsx:88` and `:167`, either replace `<RunnerCommand>` with a small local wrapper that renders the same sentence when `known` is false, or render those lines only when the command is known. The surrounding sentence must still read well.
     - Do not change the shared `RunnerCommand`/`runnerCommandText` (used on about 20 other screens and E2E specs that assert the placeholder: `e2e/tests/runner-command.spec.ts`, `safety-choice.spec.ts`).
- (c) `packages/shared/src/roles/builtin.ts:611-613`:
  - `version: 13`.
  - `purpose: 'Does any task in the real environment of its computer: deploys, files, installs, system updates, services, git sync. One per user per computer.'`.
  - Update `packages/shared/test/fixtures/builtin-definitions.snapshot.json` and `devops-role-sections.test.ts` ("is version 12" becomes 13; keep the v12 retired-sentences test working).
  - The instructions text stays the same.
- (d) `apps/runner/src/setup/setup.ts`:
  - `:293`: `` `Involvement: ${INVOLVEMENT_WORDS.levels[lvl].title} for ${o.orgName}. ${withCeoName('You can change what comes to you later in Settings > Ada.', o.ceoName ?? DEFAULT_CEO_NAME)}` ``.
  - `:307`: `withCeoName('Involvement: not saved here. You can choose it later in Settings > Ada.', o.ceoName ?? DEFAULT_CEO_NAME)`.
  - Apply `withCeoName` only to the fixed sentence, never to the organization's name (same rule as `involvementQuestionLines`).
  - `withCeoName` and `DEFAULT_CEO_NAME` are already imported in that file (line 3, used at :299).

## Risks

- **R1**: `w-full` on a `mx-auto` column changes nothing on a wide screen (`max-w-*` still caps it). Inside Settings it now always fills the slot, up to 896 px, which is the intended look.
- **R2**:
  - A computer whose `last_seen_at` was cleared some other way would show "Being set up". Nothing in the code clears it.
  - Old health responses without `pairedAt`: no late line. This is acceptable, because server and web ship together.
  - Home: `settingUp` defaults to 0, so an older cached response still parses.
- **R3**: a `not_connected` row whose detail carried a special reason loses it on this page. A refused token or an unreachable host maps to `attention` and keeps its detail, so only plain "not signed in" cases change. The terminal still shows the full detail.
- **R5b**:
  - New column and migration (additive, nullable).
  - Offline computers now show their real short command on other pages too, instead of the placeholder. That is the same function ("the command of that computer"), only better informed.
  - If the short link was removed after the last hello, the shown command is stale until the next hello. This is acceptable.
- **R5c**:
  - The version bump registers v13 at server start, as every bump does.
  - An organization that extended the DevOps role sees "written against v12", as after the last bump.
  - Agents keep working; the instructions are identical.
- **Overlap**: GWP-881 touches `apps/runner` (pty, login spawner), not `setup.ts`. No order is needed.

## Acceptance criteria → design → tests

| Acceptance criterion | Design | Test |
|---|---|---|
| No horizontal page scroll on Settings > Organization at 768/1024/1280; tab strip scrolls inside | R1, `OrgSettings.tsx:91` | New E2E (tester): `/settings/org` as Owner at each width, `document.documentElement.scrollWidth <= innerWidth` and the `tablist` has `scrollWidth > clientWidth` and `overflow-x: auto`. Unit: class check in `settings-org-frame.test.tsx`. |
| Other settings pages with the same column and tab strip | R1, `Capabilities.tsx:45` (the only other one) | Same E2E on `/settings/capabilities` |
| Never-connected computer shows the waiting text, not Offline, on Computers, Home, health/Settings overview | R2 | `settings-health.test.tsx`: own card (`WorkstationCard`) and other member's card (`ComputerCard`) with `lastSeenAt: null, connected: false, pairedAt: now-5min`, which show `setting-up-<id>` and no `offline-<id>`. `lines` test: line 1 neutral "is being set up", line 2 neutral, no fix. `home.test.tsx` / format unit: "Being set up" / "X is being set up". Server test for `org-health` (`pairedAt`) and `home-summary` (`settingUp`, `offlineNames` excludes it). |
| No reconnect button within 30 min; setup-again line after | R2 `SettingUpPanel`, `settingUpLate` | Unit: `pairedAt` now-5min, no "Try to reconnect" and no late line; `pairedAt` now-45min, late line present, still no button; health line tone `waiting` with one Fix. |
| Connected before, now offline keeps Offline text and button | `isOffline` unchanged, branch order | Existing test `settings-health.test.tsx:410-428` stays green; add a case with `lastSeenAt` set to prove the order. |
| Code hosting not-connected text for GitHub, GitLab, Bitbucket and Azure DevOps | R3 web | `settings-code-hosting.test.tsx`: each forge `not_connected` with the old runner detail shows "Not signed in. Click Connect to sign in here." and the text has no backquote, `gh`, `git-connect` or `workstation`. |
| Doctor output uses "computer" | R3 `github.ts:145` | Runner forge/doctor test (e.g. `apps/runner/test` GitHub forge status test or `doctor-states.test.ts`): detail ends "on this computer." |
| Claude window text | R4 | `packages/shared/test/integrations.test.ts` and `settings-ai-accounts.test.tsx`: new text present; no "token mode", "refresh token" or "~/.claude" |
| Jira not connected text | R5a | `apps/runner/test/integrations-terminal.test.ts` (update); web `integrations.test.tsx` shows it |
| No literal `<runner command>` on Integrations; real short command shown | R5b | `integrations.test.tsx:375`: change it to assert that no `<runner command>` is shown and the sentence is shown when unknown, plus a case with `localAuthority.shortCli` that shows `guildwise-runner-uat jira-connect`. Server test: offline workstation with stored `runner_short_cli` returns it in `localAuthority.shortCli`, and `hello` stores it. |
| DevOps role texts use "computer" | R5c, v13 | `devops-role-sections.test.ts`, snapshot fixture, plus an assert on `purpose` |
| Setup line in the "Settings > <CEO>" form | R5d | Runner setup test (search `apps/runner/test` for "Involvement:"): with `ceoName: 'Cora'` the line ends "later in Settings > Cora." |
| No other change; old-text tests updated | scope | Run the full unit suites of apps/web, apps/runner, apps/server and packages/shared |

## E2E notes for the tester

- New spec (tester's normal work): the R1 widths check on `/settings/org` and `/settings/capabilities`.
- Optionally a never-connected case in `e2e/tests/settings-health.spec.ts`: pair, leave `last_seen_at` null, and expect "Being set up" on `/settings` and `/settings/computers`.
- No existing spec asserts a changed text (searched for "stopped answering", "auth login --web", "token mode", "No Jira credentials", "per user per workstation", "Settings for your CEO"). `settings-health.spec.ts:102` sets `last_seen_at` two days back and keeps passing. `runner-command.spec.ts` and `safety-choice.spec.ts` assert the placeholder on other screens, which this design does not touch.

## Out of scope (left as is)

- The Settings overview "Code hosting" line and the Code hosting card of *another member's* computer show the preflight record detail. That detail comes from the doctor sentence, which may contain the `gh` command in backquotes. The card limits R3 to the own-computer row with the Connect button. A follow-up could give those a plain sentence too.
- The `ConnectionDot` "Offline" label on AI accounts and Code hosting for another member's computer.
