# Settings > AI accounts: real per-computer status, and the one place to connect, change and disconnect Claude, ChatGPT, Gemini and model keys

Design for part 2 of the "one place for each setting" work: Settings > AI accounts (`/settings/ai`). Base commit
`995ab27dd`. It follows the pattern of part 1, Settings > Code hosting (GWP-810, design in
`docs/investigations/GWP-810-settings-code-hosting-real-per-computer-status-and.md` on its branch), so the two
pages look and behave the same.

## 1. The question

`SettingsAi` (`apps/web/src/pages/settings/SettingsSections.tsx:48`) is a `Frame` with the drawn title, an "Add an AI
account" button to `/start/ai`, and a `Today` box ("Each computer signs in to its AI on the computer itself." + "Open
Computers" to `/workstations`). It loads no data. The page must:

1. show, for each computer, the state of Claude, ChatGPT (Codex), Gemini and the model keys: connected / not
   connected / needs attention, with the account and the last check;
2. be the place to connect, change and disconnect each of them, reusing the flows that exist (no new back-end flow, no
   change to how the runner stores credentials);
3. never show a key in full;
4. have explicit empty, loading, offline and error states;
5. change nobody's rights. The old entry points (Integrations > AI runtime, Workstations) stay: GWP-813 removes them.

## 2. Findings

### 2.1 The read models that exist

The card names `getProjectClaudeAccounts` and `getProjectProviderAccounts` as sources. Both are **project** read
models: they take a `projectId`, call `loadVisibleProject`, and answer "how does *this project's chosen account* stand
on each computer that serves it". Settings is not inside a project, and a computer with no agent for a visible project
does not appear in them. They are the right source for the project settings panels (`ClaudeAccountPanel.tsx`,
`ProviderAccountPanel.tsx`, which pick a project's account) and stay there. The per-computer sources that fit this page
already exist:

| Source | Endpoint / hook | Who | Holds |
|---|---|---|---|
| B. Integrations read model | `GET /api/integrations/workstations` (`useIntegrationWorkstations`) and `GET /api/workstations/:id/integrations` (`useWorkstationIntegrations(id)`, polls 15 s, rate limit 60/min) | caller's **own** computers; anyone else gets 404 | `runner.connected`, version, `integrationsVersion`, policy, live sessions, and `IntegrationStatus[]` for kinds `claude-code`, `codex`, `gemini` (main instance `''` and named accounts): `state`, `account` (e-mail), `method`, `checkedAt`, `detail`, `keyEnding` (last 4 of an API key, computed on the runner), `installable`, `found`. List gives `lastSeenAt`. |
| D. AI runtime tiles | `GET /api/workstations/:id/ai-runtimes` (`useAiRuntimes(id)`, polls 15 s), built by `buildAiRuntimeTiles` (`packages/shared/src/accounts/provider-accounts.ts:317`) | caller's **own** computers (`user_id=$2`, `commands/provider-keys.ts:400`) | `online`; one tile per login scope (`claude-code`, `codex`, `gemini`) with main + named accounts (`state`, `usage`, `limitedUntil`, `email`, `canPromote`), `installed`, `installHint`, `runnerTooOld`; one tile per key scope (`anthropic`, `openai`, `google`, `openai-compatible`, `bedrock`, `vertex`, `gateway`) with main + named key accounts (`state ok/none`, `source workstation/org`, `orgKey`) and `keyInEffect`; `shareAccounts`, `pinnedProjects`, `lastPromote`. **No key characters at all.** |
| C. Organization health | `GET /api/org/health` (`useOrgHealth`) | **every** computer of the organization, any member | `mine`, `canManage`, `ownerName`, `connected`, `lastSeenAt`, preflight records, including `ai-runtime-sign-in` ("AI account", `apps/runner/src/doctor/checks/ai-sign-in.ts`): one state and one sentence for the whole computer ("Claude signed in as x; Codex is not signed in.") |

**No server change is needed.** B and D are exactly what Integrations > AI runtime reads today for one computer
(`pages/Integrations.tsx:244`, `components/integrations/AiRuntimeSection.tsx`); C lists the other members' computers.

`ClaudeAccountsTable.tsx` (named as a reuse candidate) reads `WorkstationDto.runtimes` from `GET /api/workstations`
and shows the same Claude accounts as D's `claude-code` tile plus their config folders. D already covers it, so this
page does not use it (one fewer 5 s poll). It stays on Workstations; GWP-812 decides its fate there.
`apps/server/src/commands/claude-accounts.ts` is the project-account provisioning (`ensureTargets`,
`queueAccountEnsure`, notices), not a connect flow; not used.

### 2.2 The flows that exist (what Integrations > AI runtime does today)

| Service | Connect | Change | Disconnect |
|---|---|---|---|
| Claude (`claude-code`) | `IntegrationTile` "Connect" → `ConnectDialog` (subscription sign-in, 1-year token, Anthropic API key, token made elsewhere, machine login); install via `POST …/integrations/install` (`useInstallRuntime`) when `installable` | "Replace", "Test", "Connect another account" (`ConnectAnother`, named account) | "Remove" (`POST …/integrations/remove`); main: the runner deletes its stored credential (`apps/runner/src/integrations/claude-code.ts:459`); named: unregistered |
| ChatGPT (`codex`) | `AiTile` (in `AiRuntimeSection.tsx`) main row "Sign in" → `ConnectDialog` kind `codex`; install via `useInstallRuntime` | "Sign in again", "Add a named account", "Make main" (`usePromoteAccount`) | named: "Remove" (`useRemoveIntegration`). **Main: the runner refuses** ("The main Codex login belongs to the machine: sign out in a terminal on the workstation", `apps/runner/src/integrations/login-runtimes.ts:366`). `AiTile` therefore offers no Remove on the main login. |
| Gemini (`gemini`) | as Codex (not installable from the app: `INSTALLABLE_RUNTIMES` is Claude Code and Codex; the tile shows `installHint`) | as Codex | as Codex |
| Model keys (7 key scopes) | `AiTile` "Set key" → `ProviderKeyDialog` (sealed in the browser for the runner, `useSetProviderKey`, step-up) | "Replace key", "Add a named account", "Make main" | "Remove" (`useRemoveProviderKey`, step-up). Organization keys and caps: Settings, Model providers (`/settings/providers`), unchanged |

Refresh after an action: integration requests invalidate `['integrations','workstation',id]` when they end
(`useIntegrationRequest`); key mutations invalidate `['ai-runtimes',id]` at 0.8/2/5 s (`refreshSoon`); promote
invalidates `['ai-runtimes',id]` at 0.8/2.5/6 s; both reads also poll every 15 s.

### 2.3 Rights today

- Every route above acts on the caller's own computer only; B and D 404 for anyone else's.
- An Owner or Admin cannot see or change another member's AI sign-ins anywhere today. Every member sees the "AI account"
  preflight record of every computer of the organization (Settings > Computers "Checks on this computer", Settings
  overview).
- Settings > AI accounts is in the Settings navigation for every role.

So, as in GWP-810: full state and actions for the caller's **own** computers; for **other members'** computers only
the "AI account" record they already see, read-only, "set up by <owner>". Showing four services of someone else's
computer would need a new read model, a gain of rights that owner point 6 rules out (section 6).

## 3. Options

**Data source**

1. *Project read models (`claude-accounts`, `provider-accounts`).* Need a project; miss computers without a project
   agent; show the project's choice, not the computer's accounts. Rejected.
2. *A new server read model "AI accounts per computer of the org".* New endpoint and new rights surface; the card says
   reuse first. Rejected.
3. *B + D for own computers (exactly what Integrations > AI runtime reads), C for others, row state merged by one pure
   function.* **Chosen.** No server change, no rights change.

**Bodies (the actions)**

1. *One `AiRuntimeSection` per computer.* Shows everything at once (run-out card, four plan blocks, sharing, all
   tiles); not a per-service row; renders opencode too. Rejected as the page body, but its pieces are reused.
2. *New bodies.* Duplicates flows. Rejected.
3. *A summary row per service; its body is the component Integrations uses today for that service:* Claude →
   `IntegrationTile` per instance + `ConnectAnother`; ChatGPT / Gemini → `AiTile`; model keys → one `AiTile` per key
   scope. **Chosen.** Same flows, same block reasons, same dialogs.

## 4. Recommendation and design

### 4.0 Order with GWP-810

GWP-810 (in build) moves `instancesOf` into `lib/integrations.ts` and `ConnectAnother` into
`components/integrations/ConnectAnother.tsx`, adds the Code hosting words file, and edits `SettingsSections.tsx`. This
card needs the first two and edits the same files. It is recorded as a dependency: build after GWP-810 has merged, and
import those helpers from where GWP-810 put them (if GWP-810 placed them differently, follow it; do not move them
twice).

### 4.1 Files

| File | Change |
|---|---|
| `apps/web/src/lib/ai-accounts.ts` (new) | pure helpers: the service list, the merged row facts (4.3). No React. |
| `apps/web/src/components/settings/AiAccounts.tsx` (new) | the page body: own and other computer cards, rows, row bodies (4.4). |
| `apps/web/src/components/settings/ai-accounts-words.ts` (new; next to GWP-810's words file, same style) | every new visible string. |
| `apps/web/src/pages/settings/SettingsSections.tsx` | `SettingsAi` renders `<Frame title={S.aiTitle} sub={S.aiSub} action={{ label: S.aiAdd, to: '/start/ai' }}><AiAccounts /></Frame>`. No `Today`. Delete `Today` if GWP-810 left it unused. |
| `apps/web/src/components/health/words.ts` | remove `aiBody` and `openComputers` (grep: only `SettingsSections.tsx` uses them; `ChooseComputerDialog.tsx` has its own literal). Keep `aiTitle`, `aiSub`, `aiAdd` (GWP-764 wording). |
| `apps/web/src/components/integrations/AiRuntimeSection.tsx` | `export` `AiTile` (today file-local). Move the "Allow projects to use my accounts" checkbox into an exported `AccountSharing({ workstationId, shareAccounts })` in the same file and use it in `AiRuntimeSection` (same markup, same test id `ai-share-accounts`). Move the `lastPromote` callout into an exported `PromoteError({ lastPromote })`. No behaviour change. |
| `apps/web/src/api/queries/integrations.ts` | in `useIntegrationRequest`, when a request ends `done`/`connected`, also invalidate `['ai-runtimes', workstationId]` (one line), so a sign-in shows in D at once, not 15 s later. Harmless for other callers. |
| `apps/web/src/test/ai-accounts-facts.test.ts` (new) | unit tests of `lib/ai-accounts.ts`. |
| `apps/web/src/test/settings-ai-accounts.test.tsx` (new) | component and action tests (section 7). |
| `apps/web/src/test/settings-org-frame.test.tsx` | the `SettingsAi` case (lines 84-90): keep the "Add an AI account" → `/start/ai` assertion; drop the "Open Computers" one (the box is gone); stub the page's requests. |

Not changed: `packages/shared`, `apps/server`, `apps/runner`, `router.tsx` (route exists), `IntegrationTile.tsx`,
`ConnectDialog.tsx`, `ProviderKeyDialog` (inside `AiRuntimeSection.tsx`, used through `AiTile`), `AiSignIn.tsx`,
`ClaudeAccountPanel.tsx`, `ProviderAccountPanel.tsx`, `ClaudeAccountsTable.tsx`, `pages/Integrations.tsx` (except what
GWP-810 already changed), all E2E specs.

### 4.2 Which computers, from which data

```ts
const own = useIntegrationWorkstations();   // B list: own computers, any organization, connected + lastSeenAt
const health = useOrgHealth();              // C: every computer of the active organization
```

- **Own computers** = `own.data.workstations` (as GWP-810: a computer that does not work for the active organization
  still holds the person's sign-ins and must stay manageable once Integrations stops offering them).
- **Other computers** = `health.data.computers.filter(c => !c.mine)`, minus any id in the own list.
- Each own computer card calls `useWorkstationIntegrations(id)` (B) and `useAiRuntimes(id)` (D).
- Once on the page: `<RunOutCard />` (drawn s-05 "When the plan runs out") above the computers, only when there is at
  least one own computer.

Page states (title, subtitle and "Add an AI account" always show):

| Condition | Shown |
|---|---|
| `own` and `health` pending | `ListSkeleton` |
| both errored | `ErrorBox` with retry (refetch both), never the old frame |
| `own` errored, `health` loaded | `ErrorBox` with retry in place of the own section; others still show |
| `health` errored, `own` loaded | own computers show; `ErrorBox` with retry in place of the others section |
| both loaded, no computer | empty state: "No computer yet" / "AI accounts are signed in on a computer. Add one first." + `ButtonLink` to `/workstations?add=1` (same target as Settings > Computers) |

### 4.3 Row facts (pure, `lib/ai-accounts.ts`)

```ts
export const AI_SERVICES = ['claude', 'chatgpt', 'gemini', 'keys'] as const;
export type AiService = (typeof AI_SERVICES)[number];
export const LOGIN_KIND = { claude: 'claude-code', chatgpt: 'codex', gemini: 'gemini' } as const; // = PROVIDER_KIND
export type AiServiceState = 'connected' | 'not_connected' | 'attention' | 'unknown';

export interface AiServiceFact {
  service: AiService;
  state: AiServiceState;
  account?: string;     // login: e-mail of the main account; keys: summary ("Anthropic API, OpenAI")
  keyEnding?: string;   // Claude signed in with an API key: last 4, as the runner reported (never more)
  checkedAt?: string;   // ISO; login: the main status' checkedAt
  detail?: string;      // one sentence when not connected / needs attention / usage-limited
  named: Array<{ key: string; ok: boolean }>;  // named accounts (login) or named key accounts
  keys?: Array<{ scope: string; label: string; source: 'workstation' | 'org' }>; // keys row: the providers with a key in effect
}

export function aiServiceFacts(
  statuses: IntegrationStatus[] | undefined,   // B page.integrations
  tiles: AiRuntimeTile[] | undefined,          // D tiles
): Record<AiService, AiServiceFact>;
```

Login rows (`claude`, `chatgpt`, `gemini`; kind = `LOGIN_KIND[service]`):

1. Main status from B: `statuses.find(s => s.kind === kind && s.instance === '')`. State: `connected` → connected;
   `expired`, `needs_sign_in`, `refused`, `unreachable` (the existing `needsAttention()` set in `lib/integrations.ts`)
   → attention; `unavailable` → not_connected with detail "Claude Code is not installed on this computer." (runtime
   name from `RUNTIME_NAMES`); `not_connected`, `not_needed` → not_connected. `account` = `status.account`,
   `checkedAt` = `status.checkedAt`, `keyEnding` = `status.keyEnding`, `detail` = `status.detail` when not connected.
2. No B status: fall back to D's tile for the scope, main account: `ok` → connected (account = `email`), `expired` →
   attention, `none` → not_connected; tile `installed === false` → not_connected with the install detail; tile
   `runnerTooOld` → attention with the tile's existing sentence. No D either → `unknown` ("Not reported yet").
3. Named accounts: from D's tile (`accounts.filter(a => !a.main)`), `ok` = `state === 'ok'`. A named account that is
   `expired` or `none` while the main is connected makes the row `attention` with detail "The account <key> is not
   signed in."
4. Usage: D's main account `usage === 'limited'` keeps the state (still connected) and sets detail "Usage limit until
   <formatUntil(limitedUntil)>" (the wording of `accountStatus()` in `AiRuntimeSection.tsx`).

Keys row (`keys`), from D's tiles with `kind === 'key'`:

- `keys` = tiles whose main account `state === 'ok'` (label, `source`), plus named key accounts in `named`.
- connected: at least one key in effect; `account` = the labels joined ("Anthropic API, OpenAI").
- not_connected: none; detail "No model key on this computer."
- attention: every key tile `runnerTooOld` → detail "Update the runner on this computer to keep model keys here."
  (the existing tile wording, in computer words).
- no D → `unknown`.
- `checkedAt`: there is no per-key report time. The row shows the computer's report instead: "Live" when online,
  "Last known <formatDateTime(lastSeenAt)>" when offline (from B's list).

Never put a key, token or path into a fact. The only key characters that exist anywhere in the data are B's
`keyEnding` (at most 4, schema `max(4)`, computed on the runner).

### 4.4 Components (`components/settings/AiAccounts.tsx`)

```
<AiAccounts>
  <RunOutCard/>                                   (when own computers exist)
  <section data-testid="ai-own">     one <OwnComputerAi> per own computer
  <section data-testid="ai-others">  one <OtherComputerAi> per other computer (only when there are any)
```

**`OwnComputerAi({ summary })`** — `summary` from B's list.

- `<section id="ai-computer-<id>" data-testid="ai-computer-<id>" data-mine="true">`.
- Header: name; badge Online/Offline from `page.runner.connected` (fallback `summary.connected`); offline: "Last seen
  <formatDateTime(summary.lastSeenAt)>".
- `useWorkstationIntegrations(id)` and `useAiRuntimes(id)`: pending → small skeleton in the card; B error →
  `ErrorBox` with retry in the card (other cards stay usable); D error → rows still render from B, and the ChatGPT,
  Gemini and keys bodies show an `ErrorBox` with retry instead of the tile.
- Callouts with the existing words of `pages/Integrations.tsx`: offline → "<name> is offline. This is the last known
  state; changes wait until it is back." (same sentence GWP-810 uses); old runner (`page.legacy ||
  integrationsVersion === null`) → the read-only note; `policy.allowWeb === false` → the existing sentence.
- `<PromoteError lastPromote={d.lastPromote} />` (moved, 4.1).
- Four `<AiServiceRow>` in `AI_SERVICES` order, facts from `aiServiceFacts(page.integrations, d?.tiles)`.
- Footer: `<AccountSharing workstationId={id} shareAccounts={d.shareAccounts} />` (moved, 4.1), when D loaded.
- `ctx: PageCtx = { workstationId: id, workstationName: name, page }`.

**`AiServiceRow`** — `<li data-testid="ai-<computerId>-<service>" data-state={fact.state}>`:

- Name: `PROVIDER_NAMES` (Claude, ChatGPT, Gemini) or "Model keys"; small runtime name under it (Claude Code, Codex,
  Gemini CLI; `RUNTIME_NAMES` in `pages/ai-signin/words.ts`).
- Badge: Connected (green) / Not connected (neutral) / Needs attention (amber) / Not reported yet (neutral).
- Account: login rows the e-mail; when `keyEnding`: "Key ending <keyEnding>" (`DRAWN.keyEnding`, the drawn fr-14 words);
  keys row: the provider labels, each with "(organization key)" when `source === 'org'`, never any key text.
- "Checked <relative> ago" with `title={formatDateTime(checkedAt)}` (login rows); keys row "Live" / "Last known …".
- Named accounts: "+ work, home" (keys only, no e-mails of named accounts in the summary line).
- `detail` under the line when not connected / attention / limited.
- One toggle button: "Connect" when not_connected / unknown, "Manage" otherwise, "Hide" when open. Opening with
  "Connect" passes `openConnect` to the body so its dialog opens at once (as `?connect=1` does on Integrations).
  The Claude row opens by default when connected (the drawn s-05 shows the Claude account without a click).

Row bodies (all existing components, used as they are):

| Row | Body |
|---|---|
| Claude | `<ComputerPlans workstationId scope="claude-code" />` (drawn "USED TODAY" / agents at once), then `instancesOf(claudeKind, page.integrations)` → one `IntegrationTile` each (main first: Connect / Replace / Test / Remove; named: same), then `<ConnectAnother ctx kind={claudeKind} />` when `runnerCanWeb(page, claudeKind)`. When the main status is `installable` and not connected: an "Install Claude Code" button (4.5) before the tiles. `openConnect` goes to the main tile. |
| ChatGPT | `ComputerPlans` scope `codex`; "Install Codex" (4.5) when B's main `codex` status is `installable`; `<AiTile tile={codexTile} ctx online={d.online} pinned={d.pinnedProjects} focus={openConnect ? { kind: 'codex', instance: '' } : null} openConnect={openConnect} />` (main "Sign in" / "Sign in again", "Add a named account", "Make main", named "Remove"). Under it, when the main login is connected, the line: "To sign the main ChatGPT account out, sign out of Codex in a terminal on <name>." (section 6). |
| Gemini | as ChatGPT with scope `gemini`; no install button (the tile shows its `installHint`); line "…sign out of the Gemini CLI in a terminal on <name>." |
| Model keys | `ComputerPlans` scope `direct`; one `AiTile` per key tile in D's order ("Set key" / "Replace key", "Add a named account", "Make main", "Remove"); then the existing link "Organization keys and monthly caps: Settings, Model providers" to `/settings/providers`. `openConnect` from "Connect" opens the first key tile's "Set key" (`focus = { kind: 'anthropic', instance: '' }`). |

opencode (D's `kind: 'runtime'` tile) is not an AI account; it is not shown here (it stays on Integrations until
GWP-813 decides).

**`OtherComputerAi({ c: HealthComputer })`** — read-only, same shape as GWP-810's `OtherComputerCodeHosts`:

- `<section data-testid="ai-computer-<id>" data-mine="false">`: name, "<ownerName>'s computer", Online/Offline badge
  (`isOffline(c, Date.now())`), last seen when offline.
- The `ai-runtime-sign-in` record (`c.preflight?.checks.find(r => checkIdOf(r.id) === 'ai-runtime-sign-in')`): badge
  by state (ok → Connected, needs_you / failed → Needs attention, waiting → Checking), its `detail`, "Checked …" from
  `c.preflight.checkedAt`. No record → "Not reported yet."
- "AI accounts on this computer are set up by <ownerName> on their own Settings > AI accounts." No buttons, no links
  into their computer, no request to `/api/workstations/<their id>/…`.

### 4.5 Install button (existing flow)

`InstallRuntime({ workstationId, kind: 'claude-code' | 'codex', label })` in `AiAccounts.tsx`: `useInstallRuntime`
(`POST …/integrations/install`, existing) with `requestId: newId()`, then `useIntegrationRequest(workstationId,
requestId)` (existing, polls each second, invalidates B when done). While running: "Installing <runtime> on
<computer>…" (`UNDRAWN.installing`); failed: `UNDRAWN.installFailed` + the request's error. Disabled with the reason
when offline. Same calls as `AiSignIn`'s install step; nothing new on the server or runner.

### 4.6 Words

All new strings in `ai-accounts-words.ts`. Keep the drawn title, subtitle and "Add an AI account" (GWP-764, button to
`/start/ai`). Use "computer", not "workstation", in new text. Reuse existing words where they exist: `PROVIDER_NAMES`,
`RUNTIME_NAMES`, `DRAWN.keyEnding`, `UNDRAWN.installing` / `installFailed` (pages/ai-signin/words.ts),
`INTEGRATION_STATE_LABELS` only inside the reused tiles. Existing components keep their own words.

### 4.7 Security and rights

- No new endpoint, field or query parameter. Server checks stay authoritative (B and D 404 for a computer that is not
  the caller's).
- Actions render only on own computers (B's list is own-only by construction). Other computers show only the record
  every member already sees on Settings > Computers.
- Secrets: provider keys are sealed in the browser (`ProviderKeyDialog` → `useSetProviderKey`), login tokens through
  `ConnectDialog`'s sealed envelope; the inputs are `type="password"` (`CredentialFields.tsx:165,215`). The only key
  characters the page can show are B's `keyEnding` (max 4). Step-up stays enforced by the server on key set/remove.
- E-mails: B and D give the e-mail only for the caller's own computers; the other-computer card shows the record's
  sentence, which the caller already sees today.

### 4.8 Risks

- **Rate limit.** B is limited to 60/min per client; 4/min per own computer from this page. Same note as GWP-810.
- **Two sources for one row.** Login rows read B first and D second; `useIntegrationRequest` will also invalidate D
  (4.1) so they converge within a second after an action; both poll every 15 s.
- **Main ChatGPT / Gemini sign-out** is not possible from the web by design of the runner (section 6).
- **Shared files with GWP-810** (`SettingsSections.tsx`, `words.ts`, `lib/integrations.ts`) — handled by the
  dependency (4.0).
- **GWP-813** will remove the AI part of Integrations. Moving `AccountSharing` and `PromoteError` out now means that
  card only deletes, and every per-computer AI setting already has a home here.

## 5. Acceptance criteria → design

| # | Criterion | Design |
|---|---|---|
| 1 | Claude connected on a computer → shown connected for that computer, with the account, on this page | own computer card, Claude row from B's main `claude-code` status (state, account, checked), body open by default (4.3, 4.4) |
| 2 | Every computer lists Claude, ChatGPT, Gemini, model keys with real state; not set up → "Not connected" + Connect | four `AI_SERVICES` rows per own computer; not_connected → badge "Not connected" + "Connect". Other members' computers: the read-only "AI account" record (section 6) |
| 3 | Connect, change, disconnect from this page; state updates after | Claude: `IntegrationTile` Connect / Replace / Remove + `ConnectAnother` + install; ChatGPT / Gemini: `AiTile` Sign in / Sign in again / Add named / Make main / Remove named + install (Codex); keys: `AiTile` Set / Replace / Add named / Make main / Remove. Refresh via the existing invalidations + 4.1. Main ChatGPT / Gemini sign-out: terminal line (section 6) |
| 4 | Model keys masked; no secret in full | the data has no key text; keys row shows provider names and "organization key"; Claude API key shows only "Key ending xxxx" (max 4); dialogs use password inputs (4.7) |
| 5 | Offline computer shows last known state marked offline; load failure shows an error | Offline badge, "Last seen", callout; rows keep B/D's last data; actions disabled by the tiles' existing block reasons; page-level and per-card `ErrorBox` (4.2, 4.4) |
| 6 | The empty frame with a lone button is gone | `SettingsAi` renders `AiAccounts`; `Today` and its words removed |
| 7 | Nobody gains or loses rights | 4.7, section 6 |
| 8 | Tests cover states and actions | section 7 |

## 6. Decisions taken in this design (for the owner to see at the gate)

1. **Other members' computers** are listed read-only with the one "AI account" line every member already sees on
   Settings > Computers, and "set up by <owner>". Showing four services of someone else's computer would give Owners and
   Admins facts (sign-in e-mails, which keys exist) they cannot see today; point 6 forbids that. Same reading as
   GWP-810.
2. **Main ChatGPT and Gemini sign-out.** The runner deliberately refuses to remove the main Codex / Gemini login ("it
   belongs to the machine", `login-runtimes.ts:366`), and this card may not change the runner or add a flow. The page
   therefore offers, for these two, change (sign in again, another account, make main) and disconnect of named
   accounts, and for the main login a plain line saying to sign out in a terminal on that computer. Claude (main and
   named) and every model key can be disconnected from the page. A runner-side "sign the main login out" is a separate
   follow-up (suggested on the backlog).

## 7. Tests (vitest + testing-library; fetch stubbed per path as in `ai-runtimes.test.tsx` and `settings-org-frame.test.tsx`)

`apps/web/src/test/ai-accounts-facts.test.ts` (pure):

- Claude main B `connected` with `account: 'me@x.test'` → connected, account, checkedAt; `expired` / `needs_sign_in`
  / `unreachable` → attention; `unavailable` → not_connected with the install detail; no B but D main `ok` → connected
  from D; neither → unknown.
- `keyEnding: 'wxyz'` passes through; nothing else of a key exists in the fact (assert the fact JSON has no other
  key-like field).
- Named account `none` while main connected → attention with "The account work is not signed in."
- D main `usage: 'limited'` → still connected, detail "Usage limit until …".
- Keys: `anthropic` source org + `openai` own → connected, labels, `source`; no key → not_connected; all
  `runnerTooOld` → attention.

`apps/web/src/test/settings-ai-accounts.test.tsx` (render `SettingsAi` inside `QueryClientProvider`, `MemoryRouter`,
`ToastProvider`; stub `/api/auth/me`, `/api/integrations/workstations`, `/api/workstations/:id/integrations`,
`/api/workstations/:id/ai-runtimes`, `/api/org/health`, `/api/ai-capacity`; build D with `buildAiRuntimeTiles` as
`ai-runtimes.test.tsx` does):

1. Claude connected as `me@x.test` → row `ai-<id>-claude` `data-state="connected"`, "Connected", `me@x.test`, a
   "Checked" time; no navigation needed (AC1).
2. Every own computer (two in the fixture) has the four rows in order (AC2).
3. Nothing set up → each row "Not connected" with a "Connect" button (AC2).
4. Masking: Claude with `method: 'api_key'`, `keyEnding: 'wxyz'` → "Key ending wxyz"; keys row shows "Anthropic API
   (organization key)"; `document.body.textContent` contains no fixture secret string; the key dialog's input is
   `type="password"` (AC4).
5. Offline (`runner.connected: false`, `online: false`, `lastSeenAt`) → "Offline", "Last seen", the last Claude state
   still shown, Connect / Sign in / Set key disabled with "<name> is offline." (AC5).
6. `/api/workstations/:id/integrations` 500 → error with "Try again" inside that card; both list endpoints 500 → page
   error; the old "Each computer signs in…" text and "Open Computers" link are absent (AC5, AC6).
7. No computers → "No computer yet" with the add-a-computer link.
8. Actions (AC3), each asserting the request and that the row's `data-state` changes after the stubbed request ends
   and the next fetch returns the new status:
   - Claude "Connect" → the Connect dialog of the main `claude-code` tile opens; Claude "Remove" → confirm → posts
     `…/integrations/remove` `{kind:'claude-code', instance:''}`.
   - Claude "Install Claude Code" (status `unavailable`, `installable: true`) → posts `…/integrations/install`
     `{kind:'claude-code'}`.
   - ChatGPT "Connect" → main "Sign in" opens `ConnectDialog` kind `codex`; named `work` "Remove" → posts
     `…/integrations/remove` `{kind:'codex', instance:'work'}`; "Make main" → posts `…/accounts/promote`
     `{scope:'codex', key:'work'}`; main connected → the terminal sign-out line is shown and there is no main Remove.
   - Model keys "Connect" → "Set the Anthropic API key" dialog; Save → `PUT …/providers/anthropic` with a
     `ciphertext` and no plain key in the body (use the RSA key pair helper from `ai-runtimes.test.tsx`); "Remove" →
     `DELETE …/providers/openai`; after the refetch the keys row changes state.
9. Rights (AC7): `me` is a member; `/api/org/health` returns another member's computer (`mine: false`) with an
   `ai-runtime-sign-in` record → that card shows the record and "set up by <owner>", has no buttons, and no request to
   `/api/workstations/<their id>/integrations` or `/ai-runtimes` is made. Same with `canManage: true` (Owner): still
   read-only.
10. Existing tests that must stay green: `ai-runtimes.test.tsx` (moved `AccountSharing` / `PromoteError`, exported
    `AiTile`), `integrations.test.tsx`, `ai-signin.test.tsx`, `settings-org-frame.test.tsx` (adjusted),
    `settings-health.test.tsx`, `claude-account-panel.test.tsx`, `provider-account-panel.test.tsx`.

Run: `pnpm --filter ./apps/web exec vitest run src/test/settings-ai-accounts.test.tsx src/test/ai-accounts-facts.test.ts src/test/ai-runtimes.test.tsx src/test/integrations.test.tsx src/test/ai-signin.test.tsx src/test/settings-org-frame.test.tsx src/test/settings-health.test.tsx`,
then the web typecheck and lint.

Manual / E2E (tester): connect a Claude account on a test computer and confirm it appears on Settings > AI accounts.
No existing E2E spec asserts the old `SettingsAi` body (checked: `settings-health.spec.ts` only checks the nav label),
so no spec change is recorded.
