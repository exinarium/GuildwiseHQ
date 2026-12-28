# Settings > Code hosting: real per-computer status, and the one place to connect, change and disconnect code hosts

Design for the first part of the "one place for each setting" work: Settings > Code hosting (`/settings/code`).

## 1. The question

`SettingsCode` (`apps/web/src/pages/settings/SettingsSections.tsx`) is a frame with one sentence and a button to
`/integrations`. It loads no data, so a connected GitHub is not shown. The page must:

1. show, for each computer, the real state of GitHub, GitLab, Bitbucket, Azure DevOps and SSH (connected / not
   connected / needs attention, the account or identity, when it was last checked);
2. be the place to connect, change and disconnect each of them, reusing the flows that exist today;
3. show the GitHub access card ("Where may the team work?");
4. have explicit empty, loading, offline and error states;
5. change nobody's rights. The old entry points on Integrations and Workstations stay (another card removes them).

## 2. Findings

### 2.1 The status sources that already exist

| Source | Endpoint / hook | Who sees what | Holds |
|---|---|---|---|
| A. Workstation git report | `GET /api/workstations`, `useWorkstations()` (`api/queries/workstations.ts`), field `WorkstationDto.git.connections: GitConnection[]` | the caller's **own** active computers (`w.user_id = $1`) | per provider: `state`, `account`, `host`, `method`, `problem`, `detail`, `checkedAt`, **`access`** (the GitHub access facts the access card needs), **`ssh`** (default method, key mode, public key, last SSH check) |
| B. Integrations read model | `GET /api/integrations/workstations` (`useIntegrationWorkstations`) and `GET /api/workstations/:id/integrations` (`useWorkstationIntegrations(id)`) | the caller's **own** active computers; anyone else gets 404 | per computer: `runner.connected`, version, `integrationsVersion`, policy (`allowWeb`, primary pairing), live sign-in sessions, and `IntegrationStatus[]` for kinds `github`, `gitlab`, `bitbucket-cloud`, `azure-devops`, `ssh` (and others). For runners without the integrations protocol the server derives the same statuses from the git report (`legacyIntegrations`, `apps/server/src/commands/integrations.ts:355`). The summary list also gives `lastSeenAt` |
| C. Organization health | `GET /api/org/health`, `useOrgHealth()` | **every** computer that works for the organization (member and up); `mine`, `canManage`, `ownerName`, `connected`, `lastSeenAt`, and the last preflight records | the record `git-host-sign-in` ("Code hosting sign-in"): one state and one sentence for the whole computer, written by the runner's `gitHostCheck` (`apps/runner/src/doctor/checks/git-host.ts`) |

`useGithubConnection` / `githubConnection` (named as a lead on the card) is **not** a per-computer status: it is the
organization's GitHub token for creating Codespaces (`/cloud-workstations/github/connection`). It must not be used here.

**No server change is needed.** Source B is the per-computer read model for all five services; source A adds the
GitHub access facts and the SSH facts per provider; source C lists the computers of the organization that are not the
caller's own.

### 2.2 The flows that already exist

| Service | Connect | Change | Disconnect | Where it lives today |
|---|---|---|---|---|
| GitHub | device sign-in with GitHub's own tool: `GitHubConnect` (`components/github/GitHubConnect.tsx`, `POST …/integrations/sessions` kind `github` method `device`); or a personal access token: `IntegrationTile` + `ConnectDialog` | `GitHubAccessCard` ("Where may the team work?", `POST /workstations/:id/github-access`); "Replace" on the tile | `GitHubConnect` "Disconnect" / tile "Remove" (`POST …/integrations/remove`) | Workstations > Git hosts (GitHubConnect), Integrations (tile) |
| GitLab | `IntegrationTile` "Connect" → `ConnectDialog` (sealed token) | "Replace", "Test" | "Remove" | Integrations |
| Bitbucket Cloud | same | same | same | Integrations |
| Azure DevOps | same (token, or `az login` device) | same | same | Integrations |
| SSH | `SshPanel` (`components/GitConnections.tsx`): create key / key file / agent, add the public key on the host, check, default method for new clones (`POST /workstations/:id/git/ssh`, actions `prepare` / `save` / `check`) | `SshPanel` | **no remove exists.** The runner's `save` with `defaultMethod: 'https'` (`apps/runner/src/forge/ssh.ts:293`) makes new clones use the token / sign-in again; the key file stays. The SSH tile on Integrations offers no Remove either. | Workstations > Git hosts |

All of these mutations already refresh what they change: the integration request poll invalidates
`['integrations','workstation',id]` when it ends (`useIntegrationRequest`), `useRecheckGit`, `useGitSsh` and
`useSetGitHubAccess` invalidate `['workstations']` a few times over the following seconds.

### 2.3 Rights today

- Server: every integrations route, `/git/ssh`, `/git/recheck` and `/github-access` act on the caller's own computer only.
  `/api/workstations` and `/api/integrations/workstations` list only the caller's own computers.
- An Owner or Admin cannot see or change another member's code-host logins anywhere today. Every member (Owner, Admin,
  Member) sees the "Code hosting sign-in" preflight record of every computer of the organization on Settings > Computers
  ("Checks on this computer") and on the Settings overview.
- Settings > Code hosting is in the Settings navigation for every role (only Ada is hidden from members).

Consequence for "for every computer of the organisation": for the caller's **own** computers the page shows all five
services with their full state and actions. For **other members'** computers it can show only what the caller may
already see: the computer, online/offline, and the "Code hosting sign-in" record, read-only, with "Set up by
<owner>". Showing the five services of someone else's computer would need a new read model that gives Owners and Admins
facts (account names, hosts) they cannot see today. That is a gain of rights, which the owner's point 6 rules out.
This is a deliberate reading of the acceptance criterion; see section 6.

## 3. Options

**Data for the rows**

1. *Integrations read model only (B).* One source, already has online/offline, policy and the old-runner fallback. It
   misses the GitHub access facts and the SSH key facts, so the access card and SSH management cannot be shown.
2. *Git report only (A).* Has access and SSH facts but no runner policy / old-runner information, which
   `IntegrationTile`'s block reasons need, and no per-instance statuses for GitLab hosts and Azure organizations.
3. *B for the page frame and the tiles, A for GitHub access and SSH, C for the other computers; the row state is
   merged from A and B by one pure function.* **Chosen.** Everything comes from data the page may already read; the
   two refresh paths (integration requests refresh B, GitHub sign-in and SSH refresh A) both show up in the row.

**The GitHub flow**

1. *Only the integrations tile.* Loses the drawn sign-in (fr-15 to fr-18) and the access card.
2. *Only `GitHubConnect`.* Loses the token path and other GitHub hosts, which the Integrations card will remove from
   Integrations next; the page would then be the only place and lack them.
3. *`GitHubConnect` as the main body (drawn s-06 content), and the GitHub tiles under "Other ways to connect".*
   **Chosen.**

**Changing the shared GitHub components**

`GitHubConnect.tsx` and `GitHubAccessCard.tsx` are also being changed by a parallel card (ask where the team may work
after every sign-in). This card **reuses them as they are and does not edit them**, so there is no conflict and no
ordering is needed; whatever that card adds to them appears on this page automatically.

## 4. Recommendation and design

### 4.1 Files

| File | Change |
|---|---|
| `apps/web/src/lib/code-hosting.ts` (new) | pure helpers: the service list, the merged row state, the SSH summary (section 4.3). No React. |
| `apps/web/src/components/settings/CodeHosting.tsx` (new) | the page body: lists, computer cards, rows, row bodies (section 4.4). |
| `apps/web/src/components/settings/code-hosting-words.ts` (new, or extend `SECTION_WORDS` in `components/health/words.ts`) | all visible words of the page, in one table, like `HEALTH_WORDS` / `SECTION_WORDS`. |
| `apps/web/src/pages/settings/SettingsSections.tsx` | `SettingsCode` renders `<Frame title={S.codeTitle} sub={S.codeSub}><CodeHosting /></Frame>`; the `Today` box is no longer used by it. |
| `apps/web/src/components/health/words.ts` | remove `codeBody` and `codeConnect` once unused (grep first: only `SettingsSections.tsx` uses them today). |
| `apps/web/src/lib/integrations.ts` | move `instancesOf(kind, statuses)` here from `pages/Integrations.tsx` and export it (no behaviour change). |
| `apps/web/src/components/integrations/ConnectAnother.tsx` (new) | move `ConnectAnother` here from `pages/Integrations.tsx` and export it (no behaviour change). |
| `apps/web/src/pages/Integrations.tsx` | import the two moved helpers instead of defining them. Nothing else. |
| `apps/web/src/test/code-hosting-facts.test.ts` (new) | unit tests of `lib/code-hosting.ts`. |
| `apps/web/src/test/settings-code-hosting.test.tsx` (new) | component tests of the page (section 7). |

Not changed: `GitHubConnect.tsx`, `GitHubAccessCard.tsx`, `IntegrationTile.tsx`, `ConnectDialog.tsx`,
`GitConnections.tsx` (only imported: `SshPanel`, `connectionOf`), `router.tsx` (the route `/settings/code` exists),
`packages/shared`, `apps/server`, `apps/runner`.

### 4.2 Which computers, from which data

```ts
const own = useIntegrationWorkstations();          // B: own computers, any organization, with lastSeenAt
const ws = useWorkstations();                      // A: own computers' git reports (polls every 5 s)
const health = useOrgHealth();                     // C: every computer of the organization
```

- **Own computers** = `own.data.workstations` (ordered as the server gives them: last seen first). Use this list, not
  `health.computers.filter(c => c.mine)`: a computer that does not work for the active organization still holds the
  person's GitHub sign-in, and Integrations lists it today; dropping it would lose the only place to manage it once
  Integrations stops offering code hosts.
- **Other computers** = `health.data.computers.filter(c => !c.mine)`, excluding any id already in the own list.
- Each own computer card calls `useWorkstationIntegrations(id)` (B, polls every 15 s) and takes its `WorkstationDto`
  from `ws.data` by id (A; may be absent while loading or for a computer `/api/workstations` does not return).

Page states (the frame title and subtitle always show):

| Condition | Shown |
|---|---|
| `own` and `health` both pending | `ListSkeleton` |
| `own` errored **and** `health` errored | `ErrorBox` with retry (refetch both) — never the empty frame |
| `own` errored, `health` loaded | an `ErrorBox` with retry in place of the own-computers section; the others still show |
| `health` errored, `own` loaded | own computers show; an `ErrorBox` with retry in place of the others section |
| both loaded, no computer at all | empty state "No computer yet" + "Code hosting is set up on a computer. Add one first." + `ButtonLink` to `/workstations?add=1` (the same target Settings > Computers uses today) |

### 4.3 Row state (pure, `lib/code-hosting.ts`)

```ts
export const CODE_HOSTS = ['github', 'gitlab', 'bitbucket-cloud', 'azure-devops', 'ssh'] as const;
export type CodeHost = (typeof CODE_HOSTS)[number];
export type CodeHostState = 'connected' | 'not_connected' | 'attention' | 'unknown';

export interface CodeHostFact {
  host: CodeHost;
  state: CodeHostState;
  account?: string;      // forge: the login; ssh: "Key made by Guildwise" / "Key file …" / "ssh-agent"
  checkedAt?: string;    // ISO
  detail?: string;       // one sentence when not connected / needs attention
  where?: string[];      // non-default hosts / organizations (GitHub Enterprise, self-managed GitLab, Azure orgs)
}

export function codeHostFacts(
  statuses: IntegrationStatus[] | undefined,        // B, page.integrations
  git: GitConnection[] | undefined,                 // A, w.git?.connections
): Record<CodeHost, CodeHostFact>;
```

Forge rows (`github`, `gitlab`, `bitbucket-cloud`, `azure-devops`):

1. From B: the statuses of that kind. Pick the best: a `connected` one if any, else the one with the latest `checkedAt`.
   State: `connected` → connected; `refused`, `expired`, `needs_sign_in`, `unreachable` (the existing
   `needsAttention()` in `lib/integrations.ts`) and `unavailable` → attention; anything else → not_connected.
2. From A: `connectionOf(w, provider)` (`components/GitConnections.tsx`). State: `connected` → connected;
   `unavailable`, `problem: 'token_refused' | 'unreachable'` → attention; else not_connected.
3. Of the two picks, take the one with the later `checkedAt` (both come from the same runner; whichever was refreshed
   last is the current truth — a GitHub sign-out refreshes A first, a tile "Remove" refreshes B first).
4. None from either → `not_connected` when B loaded (the runner reported and the service is absent), `unknown` while
   nothing has been reported.

SSH row (one row for all hosts of the computer):

- From A, every `GitConnection` with `ssh`. A host "uses SSH" when `ssh.defaultMethod === 'ssh'`.
- connected: at least one host uses SSH and its `ssh.check.state === 'ok'`.
- attention: a host uses SSH and its check is absent or not ok (detail = that check's `detail`, or
  `SSH_CHECK_LABELS[state]`).
- not_connected: no host uses SSH (a key that exists but is not the default shows detail "A key is ready but new
  clones use the token or sign-in.").
- account: the key mode in words (`generated` → "Key made by Guildwise", `path` → "Key file <keyPath>", `agent` →
  "ssh-agent"); `checkedAt` = the latest `ssh.check.checkedAt`; `where` = the hosts that use SSH.
- No A data (computer not in `/api/workstations`) → fall back to B's `ssh` statuses (connected if any connected), else
  `unknown`.

Never put a token, key content or key path of someone else in a fact; only what A and B already carry (public key and
the owner's own key path are already shown by `SshPanel` today on the owner's own computer).

### 4.4 Components (`components/settings/CodeHosting.tsx`)

```
<CodeHosting>
  <section data-testid="code-own">          one <OwnComputerCodeHosts> per own computer
  <section data-testid="code-others">       one <OtherComputerCodeHosts> per other computer (only when there are any)
```

**`OwnComputerCodeHosts({ summary, w })`** — `summary` from B's list, `w` the `WorkstationDto | undefined` from A.

- `<section id="code-computer-<id>" data-testid="code-computer-<id>">`.
- Header: computer name; badge Online/Offline from `page.runner.connected` (fallback `summary.connected` while the
  page loads); when offline: "Last seen <formatDateTime(summary.lastSeenAt)>"; runner version.
- `useWorkstationIntegrations(summary.id)`: pending → a small skeleton inside the card; error → `ErrorBox` with retry
  inside the card (the other cards stay usable).
- Callouts, same rules and words as `pages/Integrations.tsx`: offline → "<name> is offline. This is the last known
  state; changes wait until it is back."; old runner (`page.legacy || integrationsVersion === null`) → the read-only
  note with the terminal hint; web connect switched off (`policy.allowWeb === false`) → the existing words.
- `ctx: PageCtx = { workstationId, workstationName, page }` for the tiles.
- Five `<CodeHostRow>` in `CODE_HOSTS` order, facts from `codeHostFacts(page.integrations, w?.git?.connections)`.

**`CodeHostRow`** — `<li data-testid="code-<computerId>-<host>" data-state={fact.state}>`:

- Label (`FORGE_LABELS[host]`, "SSH" for ssh), a badge: Connected (green) / Not connected (neutral) /
  Needs attention (amber) / Not reported yet (neutral), the account, "Checked <ageLabel> ago" with
  `title={formatDateTime(checkedAt)}`, `where` hosts in mono, and `detail` under the line when not connected.
- One toggle button: "Connect" when not connected / unknown, "Manage" otherwise, "Hide" when open. Disabled only by
  nothing: the body itself shows the disabled actions and their reason (offline, old runner, policy), as today.
- GitHub opens by default when it is connected (the drawn s-06 shows the account, the access card and Disconnect
  without a click). Other rows start closed.

Row bodies (all existing components, used as they are):

| Row | Body |
|---|---|
| GitHub | `<GitHubConnect w={{ id, name, connected: page.runner.connected }} c={connectionOf(w, 'github')} />` (connect with a code, the access card, Disconnect, the failed states). Below it a `<details>` "Other ways to connect (token, another GitHub host)" with `instancesOf(githubKind, page.integrations)` → one `IntegrationTile` each, plus `ConnectAnother`. |
| GitLab, Bitbucket Cloud, Azure DevOps | `instancesOf(kind, page.integrations)` → one `IntegrationTile` each (Connect / Replace / Test / Remove, block reasons, last checked, "How to set it up", "From a terminal"), plus `ConnectAnother` when `kind.instances` is an object and `runnerCanWeb(page, kind)` (same condition as Integrations). When the row was opened by "Connect" pass `openConnect` to the first tile so the Connect dialog opens at once. |
| SSH | a provider choice (`CONNECTABLE_FORGES`, default: the first host that uses SSH, else `github`), then `<SshPanel w={w} provider={p} c={connectionOf(w, p)} />` (create key, add it on the host, check, default for new clones). For every host that uses SSH, a "Stop using SSH" button (secondary) → `useGitSsh().mutate({ workstationId, provider, host, action: 'save', defaultMethod: 'https' })`, confirmed with `ConfirmDialog`: "New clones on <name> use the <host> token or sign-in again. The key stays on <name>; remove it on <host> to revoke it." Disabled when `!page.runner.connected`. When `w` is absent: the terminal hint `guildwise-runner git-connect <provider> --ssh` only. |

`IntegrationTile` for `ssh` is not used on this page (its body links to the Workstations page and has no actions).

**`OtherComputerCodeHosts({ c: HealthComputer })`** — read-only:

- `<section data-testid="code-computer-<id>" data-mine="false">`: name, "<ownerName>'s computer", Online/Offline badge
  (`isOffline(c, Date.now())` from `components/health/lines.ts`), last seen when offline.
- The `git-host-sign-in` record (`c.preflight?.checks.find(r => checkIdOf(r.id) === 'git-host-sign-in')`): badge by
  its state (ok → Connected, needs_you / failed → Needs attention, waiting → Checking), its `detail`, "Checked …" from
  `c.preflight.checkedAt`. No record → "Not reported yet."
- "Code hosting on this computer is set up by <ownerName> on their own Settings > Code hosting." No buttons, no links to
  their computer's integrations.

### 4.5 Words

Put every new string in the words table. Keep the drawn title and subtitle ("Code hosting", "Where your repositories
live and how your team reaches them."). Plain words, no "workstation" in new text (the page says "computer", as
Settings does). Existing components keep their own words.

### 4.6 Security and rights

- No new endpoint, no new query parameter, no new field: rights cannot widen. Server checks stay authoritative (404 for
  a computer that is not the caller's).
- Actions are rendered only on the caller's own computers (`useIntegrationWorkstations` is own-only by construction).
  Other computers show only the health record every member already sees on Settings > Computers.
- Secrets: the page renders only facts the components already show today (accounts, scopes, public keys, last four
  characters, the owner's own key path). Connect dialogs keep sealing secrets in the browser (`ConnectDialog`).
- Step-up ("Confirm it's you") is enforced by the server on connect and sign-in sessions; the existing components
  already handle that error.

### 4.7 Risks

- **Rate limit.** `GET /api/workstations/:id/integrations` is limited to 60 a minute per client. One poll every 15 s
  per own computer is 4 a minute each, so about 12 own computers before the page alone reaches the limit together with
  other tabs. Acceptable (people have one to three); note it in a comment. Do not lower the interval.
- **Two sources disagree for a moment** after an action (A refreshes in 1.5–8 s, B every 15 s or at the end of a
  request). The later-`checkedAt` rule (4.3, step 3) keeps the badge on the newest fact; `GitHubConnect` itself reads A.
- **Parallel GitHub card.** It changes `GitHubConnect` / `GitHubAccessCard`; this card must not edit them. If the
  other card lands first and changes their props, adapt the call here only.
- **SSH "disconnect" is a switch-back, not a key removal** (no back-end flow removes the key; the card says not to
  invent one). The confirm text says so plainly.
- **E2E spec.** `e2e/tests/settings-health.spec.ts` (test "GitHub signed out on the computer…", lines 306–313) expects
  the old sentence "Sign in once. No keys to make." and a "Connect GitHub" link to `/integrations`. It will fail; the
  change is recorded for the tester (section 8). `github-signin.spec.ts` is not affected (it drives the Workstations
  page, which this card does not change).

## 5. Acceptance criteria → design

| # | Criterion | Design |
|---|---|---|
| 1 | GitHub connected on a computer → Code hosting shows Connected for that computer, with the account, on this page | own computer card, GitHub row from `codeHostFacts` (A/B), account in the row; GitHub body open by default with `GitHubConnect`'s connected state (4.3, 4.4) |
| 2 | Every computer lists the five services with their real state; not set up → "Not connected" + Connect | `CODE_HOSTS` rows on every own computer; not_connected → badge "Not connected", button "Connect". Other members' computers: read-only health record (section 6) |
| 3 | Connect, change, disconnect from this page for each of the five; state updates after | GitHub: `GitHubConnect` (connect, Disconnect) + access card (change) + token tiles; GitLab/Bitbucket/Azure: `IntegrationTile` Connect/Replace/Remove; SSH: `SshPanel` (connect/change) + "Stop using SSH". Refresh through the existing invalidations (2.2) and the merge rule |
| 4 | GitHub access card on this page with the same data | `GitHubConnect` renders `GitHubAccessCard` with `c.access` from the same `WorkstationDto` as on Workstations — same component, same data |
| 5 | Offline computer shows last known state marked offline; load failure shows an error | offline badge + last seen + callout, rows still show B's last statuses, actions disabled by the existing block reasons; page-level and per-card `ErrorBox` (4.2, 4.4) |
| 6 | The empty frame with a lone button is gone | `SettingsCode` renders `CodeHosting`; `Today` not used by it |
| 7 | No change of rights | 4.6 |
| 8 | Tests | section 7 |

## 6. Decision taken in this design (for the owner to see at the gate)

"For every computer of the organisation" is met in full for the person's own computers. Other members' computers are
listed read-only with the one "Code hosting sign-in" line they already see on Settings > Computers, and "set up by
<owner>". Showing the five services of someone else's computer would give Owners and Admins facts they cannot see
today, which point 6 (nobody gains or loses rights) forbids. If the owner wants Owners/Admins to see other members'
per-service state, that is a new rights decision and its own card.

## 7. Tests (vitest + testing-library; fetch stubbed per path as in `settings-org-frame.test.tsx` and `github-connect.test.tsx`)

`apps/web/src/test/code-hosting-facts.test.ts` (pure):

- GitHub connected in B only / A only / both → connected with the account; A newer and not connected → not_connected
  (disconnect seen first in A); B `refused` / `expired` / `unreachable` / `unavailable` → attention.
- No status for a forge with B loaded → not_connected; nothing reported → unknown.
- SSH: default ssh + check ok → connected; default ssh + check `not_authorized` → attention with detail; key ready but
  default https → not_connected with the "key is ready" detail; no A → falls back to B.

`apps/web/src/test/settings-code-hosting.test.tsx` (render `SettingsCode` inside `QueryClientProvider`,
`MemoryRouter`, `ToastProvider`; stub `/api/auth/me`, `/api/integrations/workstations`, `/api/workstations`,
`/api/workstations/:id/integrations`, `/api/org/health`):

1. One own computer, GitHub connected as `octo` → row `code-<id>-github` has `data-state="connected"`, text
   "Connected" and `octo`; the access card (`data-testid="github-access"`) is present (AC1, AC4).
2. The five rows exist for every own computer, in order (AC2).
3. Nothing connected → each forge row says "Not connected" and has a "Connect" button (AC2).
4. Offline computer (`runner.connected: false`, `lastSeenAt` set) → "Offline", last seen, the last known GitHub state
   still shown, Connect / Disconnect disabled (AC5).
5. `/api/workstations/:id/integrations` returns 500 → an error with "Try again" inside that computer's card; both list
   endpoints 500 → page error, and the old "Sign in once" box is absent (AC5, AC6).
6. No computers at all → the "No computer yet" empty state with the add-a-computer link.
7. Actions (AC3): GitHub "Connect" → "Connect GitHub" posts `…/integrations/sessions` `{kind:'github', method:'device'}`;
   GitHub "Disconnect" posts `…/integrations/remove` `{kind:'github', instance:'github.com'}`; access card "Finish" posts
   `/github-access`; GitLab "Connect" opens the Connect dialog of the gitlab tile; GitLab "Remove" → confirm → posts
   `…/integrations/remove` `{kind:'gitlab'}`; SSH "Stop using SSH" → confirm → posts `/git/ssh`
   `{action:'save', defaultMethod:'https'}`. After the stubbed request ends (`state: 'done'`) and the next fetch returns
   the new status, the row's `data-state` changes.
8. Rights (AC7): `me` is a member; `/api/org/health` returns another member's computer (`mine: false`,
   `canManage: false`) with a `git-host-sign-in` record → that card shows the record and "set up by <owner>" and has no
   buttons; no request to `/api/workstations/<their id>/integrations` is made. Same as Owner (`canManage: true`):
   still read-only (rights unchanged — Owners cannot change another member's logins today).
9. Existing tests that must stay green: `integrations.test.tsx` (the moved `instancesOf` / `ConnectAnother`),
   `github-connect.test.tsx`, `settings-org-frame.test.tsx`, `settings-health.test.tsx`.

Run: `pnpm --filter ./apps/web exec vitest run src/test/settings-code-hosting.test.tsx src/test/code-hosting-facts.test.ts src/test/integrations.test.tsx src/test/github-connect.test.tsx src/test/settings-org-frame.test.tsx src/test/settings-health.test.tsx`, then the web typecheck and lint.

Manual / E2E (tester): connect GitHub on a test computer and confirm it appears on Settings > Code hosting.

## 8. E2E change recorded for the tester

`e2e/tests/settings-health.spec.ts`, test "GitHub signed out on the computer: the line says why, its one Connect opens
Code hosting and leads on to Integrations": after landing on `/settings/code`, instead of "Sign in once. No keys to
make." and the "Connect GitHub" link to `/integrations`, expect the computer "Hlt Up" card on the page with its GitHub
row (`code-<id>-github`) and a "Connect" action; the test name's "leads on to Integrations" part goes.
