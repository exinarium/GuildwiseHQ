# Integrations keeps only what belongs there; old setup places show a status with a link; old addresses and links lead to Code hosting / AI accounts

Design for part 4 of the "one place for each setting" work (UAT card 205). First written at base `995ab27dd`. **Revised
at `8f8864be0`** (branch `development`), after part 1 (Settings > Code hosting, GWP-810), part 2 (Settings > AI accounts,
GWP-811) and part 3 (one Computers page, GWP-812) landed. Section 0 lists what the landed code changed. Section 11 adds
the two pieces of scope that were added to the card after the first design.

## 0. Review against the landed code (revision of 2026-12-28)

| # | Assumption | Verdict | What landed |
|---|---|---|---|
| 1 | `lib/code-hosting.ts` exports `codeHostFacts(statuses, git)` (`connected/not_connected/attention/unknown`); `CodeHosting.tsx` has `code-computer-<id>` and rows `code-<id>-<host>` with a toggle | **holds** | `codeHostFacts(statuses, git): Record<CodeHost, CodeHostFact>` (`code-hosting.ts:151`), `CODE_HOSTS` exported; section `id`/testid `code-computer-<id>` (`CodeHosting.tsx:257`), row `code-<id>-<host>` and `…-toggle` (`:207,228`). The row's open state is a local `useState` in `CodeHostRow` (GitHub opens itself when connected) |
| 2 | `instancesOf` in `lib/integrations.ts`, `ConnectAnother` in `components/integrations/ConnectAnother.tsx` | **holds** | `integrations.ts:131`, `ConnectAnother.tsx:8` |
| 3 | `lib/ai-accounts.ts` exports `aiServiceFacts(statuses, tiles)` with rows `claude/chatgpt/gemini/keys`; `AiAccounts.tsx` has `ai-computer-<id>` and rows `ai-<id>-<service>`; `AiTile`, `AccountSharing`, `PromoteError` exported; no opencode / `NoClaudeSetup` there | **holds** | `ai-accounts.ts:124`; `AiAccounts.tsx:336` and `:255`; exports at `AiRuntimeSection.tsx:338,469,479`. Neither opencode nor `NoClaudeSetup` is on the page, so they are added once (section 3) |
| 4 | "Add an AI account" on Settings > AI accounts still opens `/start/ai` | **holds** | `SettingsSections.tsx:41` `action={{ … to: '/start/ai' }}`; route `router.tsx:225` |
| 5 | The merged Computers page still renders `GitConnectionsPanel`, `ModelProviders` (`canEdit`), `WorkstationSignIns`, `JiraStatusLine` and the per-computer Integrations link | **revised** | All still rendered, but in `components/workstations/WorkstationCard.tsx` (not `pages/Workstations.tsx`): `WorkstationSignIns` `:331`, `ModelProviders w canEdit={!admin}` `:361`, `GitConnectionsPanel` `:410` **and again in the business-mode fold "Software connections and DevOps" `:416`**, `JiraStatusLine` `:411`, Integrations link `:245`. **The Integrations page moved:** `integrationsLink` now builds `/settings/computers/<id>/integrations`, the route is `/settings/computers/:id/integrations` (`router.tsx:222`), and `/workstations/*` is a redirect (`ToComputers` → `computersRedirect`, `lib/computers.ts`) that keeps query and hash. Changes: sections 2.2, 3, 4.2, 4.4, 4.6, 7, 8 |
| 6 | GWP-812 repoints `/workstations` links and the general Workstations-page help sentences | **revised** | Links are repointed, but the code-host sentences about the Workstations page are still there: `workstations-and-installer.md:3` (summary), `:63` ("its git hosts"), `:151` ("Open the workstation card on the **Workstations** page: **Git hosts**…"), `:182` ("Below the git hosts…"), `:209` ("sent to its Git hosts"); `troubleshooting.md:113,117`; `page-help-content.ts` `/settings/computers` item "Git hosts" (`:1214`); the Integrations page header's back link label "Workstations" (`Integrations.tsx:102,116`). This card repoints all of them (section 4.7) |

Line numbers elsewhere in this report are those of `8f8864be0`.

## 1. The question

Once Code hosting and AI accounts are complete, every other place that still sets up GitHub, GitLab, Bitbucket, Azure
DevOps, SSH, Claude, ChatGPT, Gemini or model keys must stop doing so:

1. Integrations keeps only issue trackers, MCP servers and services with no other home.
2. Every place that used to offer that setup shows a short status (connected / not connected / needs attention) and a
   link to Settings > Code hosting or Settings > AI accounts.
3. Old addresses for that setup redirect to the new place.
4. Links from the setup page, the Desk, help articles and e-mails point to the new place.
5. No service can be set up in two places. Nobody gains or loses rights.

Added scope (section 11): Integrations gets a "Delivery" group (WhatsApp, Google Sheets), and `/settings/code?github=<id>`
focuses that computer's GitHub again; the unused `GitHubAccessSummary` goes away.

## 2. Findings

### 2.1 What Integrations shows today

`pages/Integrations.tsx` (`/settings/computers/:id/integrations`, and `/integrations` which picks a computer) renders the
four groups of `GROUPS` (`lib/integrations.ts:41`):

| Group | Content | After this card |
|---|---|---|
| `ai` "AI runtime" | `claude-code` tiles + `ConnectAnother`, then `AiRuntimeSection` (run-out card, plan blocks, "Allow projects to use my accounts", Codex, Gemini, opencode and the seven key tiles) | **removed** → status-with-link block |
| `git` "Git hosts" | tiles for github, gitlab, bitbucket-cloud, azure-devops, ssh + `ConnectAnother` | **removed** → status-with-link block |
| `tracker` "Trackers" | jira | kept, unchanged |
| `mcp` "MCP servers" | `McpSignInList` | kept, unchanged |
| — | — | **new** `delivery` "Delivery": whatsapp, google-sheets (section 11.1) |

Also on the page: the encryption-key line (`KeyLine`), the old-runner banner, the web-off banner and the offline line.
They stay (Jira, MCP, WhatsApp and Sheets secrets are still sealed here).

### 2.2 Every other place that offers code-host or AI-account setup today

| Place | What it offers | Source |
|---|---|---|
| Settings > Computers, computer card | `GitConnectionsPanel`: GitHub sign-in (`GitHubConnect` + access card), SSH (`SshPanel`), "Open Integrations" link | `components/GitConnections.tsx:331`; rendered at `WorkstationCard.tsx:410` and, in business mode, inside the "Software connections and DevOps" fold at `:416` |
| same | `ModelProviders`: the four direct-API key rows (`ProviderRow`), "Claude Code on another backend" (`BackendsSection`: Bedrock, Vertex AI, gateway keys) and `NoClaudeSetup` (gateway / local model key plus the switch, shown when no Claude account works) | `components/workstations/ModelProviders.tsx`, `:144` `NoClaudeSetup`; rendered at `WorkstationCard.tsx:361` |
| same | `WorkstationSignIns`: "Claude login expired … Sign in from the web" link to Integrations | `components/WorkstationSignIns.tsx:30`; rendered at `WorkstationCard.tsx:331` |
| same | "Integrations" button per computer | `WorkstationCard.tsx:245` (stays: trackers, MCP, delivery) |
| `/start/ai` "Sign in to your AI" | a guided sign-in. Settings > AI accounts' own "Add an AI account" button opens it | `pages/ai-signin/AiSignIn.tsx` |
| Project settings | `ClaudeAccountPanel` / `ProviderAccountPanel` pick a project's account; their "sign in" links go to Integrations | `:241` / `:213` |

Read-only views with no setup are not touched. Examples: `ClaudeAccountsTable` and the runtime badges on the computer
card, and the `ModelProviders` rows when `canEdit` is false.

`AddCloudWorkstation` "Connect GitHub" is the organization's GitHub token for creating Codespaces. It is not a
per-computer code host. It stays.

Settings > Model providers (`/settings/providers`) holds the **organization's** keys and monthly caps (Owner/Admin).
That is a different setting from a computer's own keys, so it stays. GWP-811 already links to it from the Model keys row.

### 2.3 Links that lead to the old setup places

Web (all go through `integrationsLink()` or a literal):

| File:line | Target today | New target |
|---|---|---|
| `pages/Desk.tsx:1112` `SignInFromWeb` | Integrations `focus=claude-code[:acct]` / `<scope>[:acct]` / `mcp[:server]` | AI kinds → `/settings/ai?…`; MCP unchanged |
| `components/GitConnections.tsx:111` `ConnectHelper` (used by `AddRepoForm`, `RepoProviderControl`) | Integrations `focus=<forge>[:host]&connect=1` | `/settings/code?…` |
| `components/GitConnections.tsx:339` | Integrations `focus=github` | goes away with `GitConnectionsPanel` |
| `components/LocalCodeStatus.tsx:62` | Integrations `focus=github&connect=1` | `/settings/code?…` |
| `pages/Projects.tsx:551` | Integrations `focus=github&connect=1` | `/settings/code?…` |
| `components/ClaudeAccountPanel.tsx:241`, `ProviderAccountPanel.tsx:213` | Integrations `focus=<kind>:<acct>&connect=1` | `/settings/ai?…` |
| `components/WorkstationSignIns.tsx:30` | Integrations `focus=claude-code&connect=1` | `/settings/ai?…` |
| `components/ai-capacity/AccountCapacity.tsx:237` `ChoosePlanLink` | `/integrations` | `/settings/ai` |
| `pages/ai-signin/AiSignIn.tsx:59, 453, 516` | `/settings/computers/:id/integrations`, `/integrations` | `/settings/ai?computer=…` |
| `components/integrations/AiRuntimeSection.tsx:557` | `/start/ai?workstation=` | goes away with `AiRuntimeSection` |
| `components/McpServersPanel.tsx:107`, `JiraStatusLine.tsx:17`, `WorkstationSignIns.tsx:42` | Integrations (MCP, Jira) | unchanged (through `serviceLink`) |
| `components/schedules/OutputSection.tsx:63` | `/integrations` (WhatsApp / Sheets) | the chosen computer's Delivery tile (section 11.1) |

Server:

| File:line | Today | New |
|---|---|---|
| `queries/setup-hub.ts:68-69` `HUB_LINKS` (the setup page's "AI" and "Code" steps) | `/integrations?focus=claude-code`, `/integrations?focus=github` | `/settings/ai`, `/settings/code` |
| `commands/provider-account-notices.ts:110` (Desk notices, also mailed) | "Integrations page of <computer>, AI runtime" | "Settings, AI accounts, <computer>" |
| `commands/claude-account-notices.ts:138` | "open the Integrations page of <computer> (link claude-code:<acct>)…" | "open Settings, AI accounts, <computer>, Claude…" |
| `governance/offboarding.ts:400` (organization key copy on an unlinked computer) | "enter the new key on the Integrations page" | "enter the new key under Settings, Model providers" (where organization keys live) |
| `commands/schedules.ts:640` | WhatsApp / Google Sheets on Integrations | unchanged (now true: section 11.1) |

E-mails: `apps/server/src/mail` has no link to Integrations or to a code-host / AI setup. Desk e-mails link to the Desk
item (`/desk/<id>`), whose "Sign in from the web" link this card repoints, and they carry the notice texts above.

Runner texts that end up in the Desk, in shift failures and on the Computers page:

| File:line | Text today |
|---|---|
| `adapters/codex.ts:1674, 2037` | "…sign it in from Integrations" |
| `adapters/login-accounts.ts:204`, `adapters/claude-accounts.ts:326` | "Not signed in. Sign in from the Integrations page, or run: …" |
| `adapters/claude-code.ts:1642` | "…add it under Integrations, AI runtime" |
| `adapters/claude-account-provision.ts:383` | "Sign in from the browser (Integrations, Claude Code, account <key>)…" |
| `forge/tokens.ts:93` | "Connect GitLab, Bitbucket or Azure DevOps again (Integrations page or …)" |

`outbound-delivery/whatsapp.ts`, `google-sheets.ts` and `external/jira-store.ts` stay on Integrations. Code comments
that mention "the Integrations page" (`integrations/index.ts`, `claude-store.ts`, …) are not user text; leave them.

Help and tour: `help/articles/integrations.md` (summary and line 12), `ai-runtimes.md` (lines 8, 22, 27, 49),
`workstations-and-installer.md` (3, 63, 145-151, 182, 209), `troubleshooting.md:113,117`, `devops-and-hygiene.md` (the
"saved under Connect on the Workstation…" sentence, if still present), `help/page-help-content.ts` (`/settings/computers`
item "Git hosts" `:1214`, `/integrations` `:1320`), `help/pageHelp.ts:43` (`/start/ai` → `/integrations`),
`lib/tour.ts:150` and `lib/videos.ts` (the "Integrations" body). The assistant pack (`apps/server/src/assistant/pack/**`)
is **generated** from the help articles (a test fails when it is stale): regenerate it with
`pnpm --filter @aom/server assistant:pack`, do not edit it by hand. What's-new history entries stay as they are.

### 2.4 What the new pages accept today

`CodeHosting.tsx` gives each own computer a section `id="code-computer-<id>"`, five rows `code-<id>-<host>`, and a
toggle per row; `AiAccounts.tsx` the same with `ai-computer-<id>` and `ai-<id>-<service>`. Neither reads a URL
parameter, and `githubAccessLink()` (`/settings/code?github=<id>`, used by `IntegrationTile.tsx:56` and
`RepoSetupStatus.tsx:36`) lands on the page without focusing anything. Both pages need a small deep-link reader. This card
adds it (4.5, 11.2).

### 2.5 Rights

- `/api/workstations/:id/integrations`, `/ai-runtimes` and every setup route act on the caller's own computer only.
  Integrations lists only own computers. Settings > Code hosting and AI accounts show other members' computers
  read-only.
- This card adds no endpoint, field or query to the server. The status blocks use only data the same component already
  reads for the same person. Redirects only change the address inside pages the person may already open. The Delivery
  group uses the existing integrations API and the same Connect dialog as Jira. So nobody gains or loses rights.

## 3. Options

**Where the redirect lives**

1. *Router-level `Navigate` entries.* React Router cannot match on the query (`?focus=`) or the hash, and
   `/settings/computers/:id/integrations` must stay for Jira, MCP and Delivery. Rejected.
2. *Server-side 301s.* The web app is a SPA and these addresses are client routes. Rejected.
3. *A pure function `legacySetupTarget(workstationId, search, hash)` called in `IntegrationsIndex` and `Integrations`,
   which returns `<Navigate replace>` when the address meant a code host or an AI account.* One place, tested as a pure
   function and through the router. **Chosen.** An old `/workstations/<id>/integrations?focus=github` address takes two
   `replace` hops (GWP-812's `ToComputers`, which keeps query and hash, then this one); both replace, so Back is clean.

**How the links are built**

1. *Fix every caller by hand to a literal `/settings/…`.* Easy to miss one. Rejected.
2. *One builder `serviceLink(workstationId, focus, opts)` that knows each kind's home. `integrationsLink` becomes
   module-private.* The compiler then stops any new direct Integrations link, and a guard test covers literals. **Chosen.**

**The status-with-link block**

1. *Each place writes its own sentence.* Rejected.
2. *One component `SetupLivesIn({ home, workstationId, workstationName, facts })` with the state computed by one pure
   `summarizeSetup(facts)`.* The facts come from `codeHostFacts` / `aiServiceFacts`, so words and states match the
   destination page. **Chosen.**

**opencode** (a runtime tile with no account; its note says it "uses the provider keys below")

Show its existing `AiTile` (`kind: 'runtime'`, no actions) at the end of the **Model keys** row body (`KeysBody`) on
Settings > AI accounts. **Chosen.** (Keeping it on Integrations would keep an `ai-runtimes` read there; dropping it loses
the install hint.)

**`NoClaudeSetup`** (sets a gateway / local-model key and turns the computer switch on in one step)

Move it unchanged to Settings > AI accounts: on an own computer, at the top of the Model keys row body, fed by that
computer's `WorkstationDto` from `useWorkstations()` (`OwnComputerAi` gets `w` the same way `CodeHosting` already does
at `:390`). It keeps its own condition (`supportsBackends(w.runtimes)` and no working Claude account). **Chosen.** On the
Computers card the same condition shows the AI status block with a link.

## 4. Recommendation and design

### 4.1 Files

| File | Change |
|---|---|
| `apps/web/src/lib/service-home.ts` (new) | pure: `CODE_HOME_KINDS`, `AI_HOME_KINDS`, `homeOfKind()`, `settingsLink()`, `serviceLink()`, `legacySetupTarget()`, `settingsTarget()`, `summarizeSetup()` (4.2) |
| `apps/web/src/lib/integrations.ts` | `integrationsLink` loses `export` (used only by `serviceLink`, which lives in `service-home.ts`; either move `integrationsLink` into `service-home.ts` as a private function or export it under a name that is only imported there; the guard test enforces it); `GROUPS` = `tracker`, `mcp`, `delivery` (11.1); `githubAccessLink` unchanged |
| `apps/web/src/components/settings/SetupLivesIn.tsx` (new) | the status-with-link block (4.3) |
| `apps/web/src/components/settings/setup-lives-in-words.ts` (new; style of `code-hosting-words.ts`) | its words |
| `apps/web/src/pages/Integrations.tsx` | redirect (4.4); drop the AI and git groups, `AiRuntimeSection`, the `claude-code` / forge tiles; add the two `SetupLivesIn` blocks at the top; back link label "Computers"; chooser and empty-state texts (4.4) |
| `apps/web/src/components/integrations/AiRuntimeSection.tsx` | delete the `AiRuntimeSection` function. Keep `AiTile`, `AccountSharing`, `PromoteError`, `ProviderKeyDialog`, `accountStatus` (AI accounts uses them) |
| `apps/web/src/components/settings/CodeHosting.tsx` | deep-link reader (4.5, 11.2) |
| `apps/web/src/components/settings/AiAccounts.tsx` | deep-link reader (4.5); opencode tile and `NoClaudeSetup` in `KeysBody` (section 3) |
| `apps/web/src/components/GitConnections.tsx` | `ConnectHelper` link via `serviceLink`; delete `GitConnectionsPanel` (keep `SshPanel`, `connectionOf`, `ConnectionBadge`, `ConnectHelper`, `addKeyPage` and anything else still imported) |
| `apps/web/src/components/workstations/WorkstationCard.tsx` | `GitConnectionsPanel` at `:410` and in the business fold at `:416` → `SetupLivesIn home="code"` (the fold keeps `DevOpsPanel`; rename its summary to "Code hosting and DevOps" only if the words file allows, otherwise leave it) (4.6) |
| `apps/web/src/components/workstations/ModelProviders.tsx` | when `canEdit`: the `ProviderRow` list, `BackendsSection` and `NoClaudeSetup` → `SetupLivesIn home="ai"`; keep `PrivateEndpoints`, `LocalEndpoints`, `WorkstationModelSwitch` and the `canEdit=false` view (4.6) |
| `apps/web/src/components/WorkstationSignIns.tsx` | Claude link via `serviceLink` (MCP link unchanged) |
| `apps/web/src/pages/Desk.tsx` | `SignInFromWeb` uses `serviceLink`; fix the comment at 1085-1088 |
| `apps/web/src/components/LocalCodeStatus.tsx`, `pages/Projects.tsx`, `ClaudeAccountPanel.tsx`, `ProviderAccountPanel.tsx`, `McpServersPanel.tsx`, `JiraStatusLine.tsx` | `integrationsLink` → `serviceLink` (same arguments) |
| `apps/web/src/components/ai-capacity/AccountCapacity.tsx:237` | `ChoosePlanLink` → `/settings/ai` |
| `apps/web/src/pages/ai-signin/AiSignIn.tsx` | 59: `navigate(wsId ? settingsLink('ai', { computer: wsId }) : '/')`; 453: `settingsLink('ai', { computer: workstationId, service: 'keys' })`; 516: `settingsLink('ai', { computer: workstationId })` |
| `apps/web/src/pages/new-project/BringIn.tsx` (+ `bring-in-words.ts`) | failed view, `no_access` and `outside_limit`: a `ButtonLink` "Open Settings, Code hosting" → `settingsLink('code', { computer: i.workstationId })` next to Back / Try again |
| `apps/web/src/components/schedules/OutputSection.tsx` | link to the chosen computer's Delivery tile (11.1) |
| `apps/web/src/components/github/GitHubAccessSummary.tsx` | **deleted** (unused, 11.2) |
| `apps/web/src/components/github/GitHubConnect.tsx` | optional `focusAccess?: boolean` prop: scroll `github-access-<id>` into view once (11.2) |
| `apps/web/src/help/**`, `lib/tour.ts`, `lib/videos.ts` | words (4.7) |
| `apps/server/src/queries/setup-hub.ts:68-69` | `HUB_LINKS.ai = '/settings/ai'`, `HUB_LINKS.code = '/settings/code'` |
| `apps/server/src/commands/provider-account-notices.ts`, `claude-account-notices.ts`, `governance/offboarding.ts` | texts (2.3) |
| `apps/runner/src/adapters/*.ts`, `forge/tokens.ts` | texts (2.3): "Settings, AI accounts" / "Settings, Code hosting" in place of "Integrations" |
| `apps/server/src/assistant/pack/**` | regenerated, not hand-edited |
| `apps/web/src/whats-new/entries/<date>-code-hosting-and-ai-accounts.md` (new, recommended) | "Code hosting and AI accounts now live in Settings; Integrations keeps trackers, MCP servers and delivery", format of `2026-10-14-integrations-page.md` |

Not changed: `router.tsx` (no new route), `lib/computers.ts`, `nav-config.ts` (the Integrations entry stays),
`Breadcrumbs.tsx`, `apps/server/src/routes/**`, `packages/shared`, every API.

### 4.2 `lib/service-home.ts` (pure)

```ts
export type SetupHome = 'code' | 'ai';

/** Integration kinds whose one home is Settings > Code hosting. */
export const CODE_HOME_KINDS = ['github', 'gitlab', 'bitbucket-cloud', 'azure-devops', 'ssh'] as const; // = CODE_HOSTS
/** Kinds and key scopes whose one home is Settings > AI accounts (login runtimes, key scopes, opencode). */
export const AI_HOME_KINDS = ['claude-code', 'codex', 'gemini', 'anthropic', 'openai', 'google',
  'openai-compatible', 'bedrock', 'vertex', 'gateway', 'direct', 'opencode'] as const;

export function homeOfKind(kind: string): SetupHome | null;

/** `/settings/code` or `/settings/ai`, with `computer`, `service` (a focus value `<kind>[:<instance>]` or a row id), `connect=1`. */
export function settingsLink(home: SetupHome, o?: { computer?: string | null; service?: string; connect?: boolean }): string;

/** The one link builder for any service of a computer: code hosts and AI accounts go to Settings, the rest to Integrations. */
export function serviceLink(workstationId: string | null | undefined, focus?: string, opts?: { connect?: boolean }): string;
//   home = focus ? homeOfKind(parseFocus(focus).kind) : null
//   home ? settingsLink(home, { computer: workstationId, service: focus, connect: opts?.connect })
//        : integrationsLink(workstationId, focus, opts)   // /settings/computers/<id>/integrations?… or /integrations?…

/** Where an old Integrations address for a code host or AI account goes now, or null (it stays on Integrations). */
export function legacySetupTarget(workstationId: string | null, search: URLSearchParams, hash: string): string | null;
//   focus kind with a home                               -> settingsLink(home, { computer, service: focus, connect: connect=1 })
//   no focus, hash '#group-git' / '#h-git'               -> settingsLink('code', { computer })
//   no focus, hash '#group-ai' / '#h-ai' / '#h-ai-keys'  -> settingsLink('ai', { computer })
//   anything else (jira, mcp, whatsapp, google-sheets, no focus) -> null

/** What a Settings page should open, from its query: { computer, service, connect }. Accepts `github=<id>` (11.2). */
export function settingsTarget(search: URLSearchParams): { computer: string | null; service: string | null; connect: boolean };
//   github=<id> (and no computer)  -> { computer: id, service: 'github', connect: false, access: true }

export type SetupState = 'connected' | 'not_connected' | 'attention' | 'unknown';
/** One line for a block: attention wins, then connected, then not connected; all unknown -> unknown. */
export function summarizeSetup(facts: Array<{ label: string; state: SetupState }>):
  { state: SetupState; names: string[] };   // names = the labels in that state, in input order
```

`serviceLink` takes the same arguments as `integrationsLink`, so every call site is a rename. `settingsTarget` returns an
`access: boolean` field as well (true only for `github=`).

### 4.3 `SetupLivesIn` (the status-with-link block)

```tsx
<SetupLivesIn home="code" | "ai" workstationId={id} workstationName={name}
              facts={Array<{ label: string; state: SetupState }> | undefined} />
```

- `<div data-testid="setup-lives-in-<home>" data-state={summary.state}>`, a quiet bordered box (`Callout tone="info"`).
- Title: "Code hosting" / "AI accounts".
- One line by state (words file):
  - attention: "Needs attention: GitLab." (amber badge "Needs attention")
  - connected: "Connected: GitHub, SSH." (green badge "Connected")
  - not_connected: "Not connected." (neutral badge "Not connected")
  - unknown or `facts` undefined (loading or not reported): "Not reported yet."
- Second line: "Set up, changed and disconnected in Settings, Code hosting." (or "AI accounts").
- `ButtonLink` (secondary, small) "Open Code hosting" / "Open AI accounts" → `settingsLink(home, { computer: workstationId })`,
  `data-testid="setup-lives-in-<home>-link"`.
- No buttons that change anything. No secrets: labels only.

Facts per place (no new request where the place already has the data):

| Place | Code facts | AI facts |
|---|---|---|
| Integrations (`page`) | `codeHostFacts(page.integrations, undefined)` → `{label: CODE_WORDS.hostLabel[host], state}` | `aiServiceFacts(page.integrations, useAiRuntimes(id).data?.tiles)` (the page already polled `ai-runtimes` through `AiRuntimeSection`) |
| Computers card, own computer (`w`) | `codeHostFacts(undefined, w.git?.connections)` | `aiServiceFacts(undefined, useAiRuntimes(w.id).data?.tiles)`. Only where the old setup rendered (`!admin` / `canEdit`), so only own computers |

Labels: use the destination page's own label words (`code-hosting-words.ts` `hostLabel`, `ai-accounts-words.ts`
`serviceLabel`). `unknown` facts count as not connected in the summary, unless every fact is unknown.

### 4.4 Integrations after the trim

```tsx
export function IntegrationsIndex() {
  const list = useIntegrationWorkstations(); const me = useMe();
  const [sp] = useSearchParams(); const { hash } = useLocation();
  const to = legacySetupTarget(null, sp, hash);
  if (to) return <Navigate to={to} replace />;          // after the hooks, before the chooser
  …unchanged…
}
export function Integrations() {
  const { id } = useParams(); const [sp] = useSearchParams(); const { hash } = useLocation();
  const to = legacySetupTarget(id ?? null, sp, hash);
  const q = useWorkstationIntegrations(to ? undefined : id);   // no request when it redirects
  const ai = useAiRuntimes(to ? undefined : id);
  …the two useEffects as today…
  if (to) return <Navigate to={to} replace />;
  …
  <SetupLivesIn home="code" … /> <SetupLivesIn home="ai" … />   // a two-column row under the banners
  {GROUPS.map(…)}                                                // tracker + mcp + delivery
}
```

Hooks rule: every hook is called on every render; only the return changes. `useWorkstationIntegrations` and
`useAiRuntimes` are already `enabled: !!id` (`api/queries/integrations.ts:43`, `ai-runtimes.ts:19`), so passing
`undefined` when redirecting means no request before a redirect. The `if (to)` return must come before
`if (q.isPending)` (a disabled query is pending).

Remaining words: header "Integrations on <name>"; back link `{ to: '/settings/computers', label: 'Computers' }`; chooser
sub "Choose the computer whose issue trackers, MCP servers and delivery services you want to manage."; empty state "Add a
computer first; its issue trackers, MCP servers and delivery services are managed here."

### 4.5 Deep links on Code hosting and AI accounts

Both pages read `settingsTarget(useSearchParams()[0])`: `computer`, `service`, `connect` (and `github=` on Code hosting,
11.2).

- Target computer: `computer` if it is one of the own computers (`own.data.workstations`); else, when there is exactly one
  own computer, that one; else none. The page then lists everything and opens nothing.
- Target row:
  - Code hosting: `parseFocus(service).kind` is one of `CODE_HOSTS`.
  - AI accounts: `claude-code` → `claude`, `codex` → `chatgpt`, `gemini` → `gemini`, a key scope, `direct` or `opencode`
    → `keys`. The row ids `claude|chatgpt|gemini|keys` are accepted as they are.
- Plumbing: `CodeHosting` / `AiAccounts` pass `target` down to `OwnComputer` / `OwnComputerAi` and on to
  `CodeHostRow` / `AiServiceRow` as `initialOpen?: 'connect' | 'manage'` and `focusInstance?: string`. The row's
  `useState` initialiser uses `initialOpen` when given (so the row opens on first render, as if its toggle had been
  pressed). With `connect=1` it opens through the "Connect" path (`openConnect`), which is what `?connect=1` did on
  Integrations. An `instance` (`gitlab:git.example.com`, `claude-code:work`, `codex:work`) goes to the matching tile as
  `highlight` / `focus`.
- The target computer's section scrolls into view once its data is loaded (`scrollIntoView?.({ block: 'start' })`).
- Only once per page load: a `useRef` guard in the page (or the row's `useState` initialiser, which runs once per mount)
  so polling does not reopen a row the person closed.
- While a target computer is set, other computers' GitHub / Claude rows do not open by themselves (they still open on
  their toggle), so the person sees only the computer they came for.
- An id that is not an own computer opens nothing and gives no error. It must never trigger a request for that id
  (requests only go out for `own.data.workstations`, as today).

### 4.6 Settings > Computers card

In `WorkstationCard.tsx`, on each own computer's card, in place of `GitConnectionsPanel` (both places: `:410`, and the
business-mode fold at `:416` where `DevOpsPanel` stays): `<SetupLivesIn home="code" …/>`. In `ModelProviders` when
`canEdit`: the provider key list, `BackendsSection` and `NoClaudeSetup` give way to `<SetupLivesIn home="ai" …/>`. The
intro callout about keys shortens to one line that points to the block. `PrivateEndpoints`, `LocalEndpoints` and
`WorkstationModelSwitch` stay, because they are computer settings, not accounts. `WorkstationSignIns`' Claude callout
keeps its text, and its link goes to `serviceLink(w.id, 'claude-code', { connect: true })`. The per-computer
"Integrations" button (`:245`) stays.

### 4.7 Words in help, tour and videos

- `help/articles/integrations.md`: summary "Connect issue trackers, MCP servers and delivery services from the web.";
  body: Integrations lists a computer's Jira, MCP servers, WhatsApp and Google Sheets; "Code hosting (GitHub, GitLab,
  Bitbucket, Azure DevOps, SSH) is in [Settings, Code hosting](/settings/code); Claude, ChatGPT, Gemini and model keys are
  in [Settings, AI accounts](/settings/ai)." Keep the anchors `#connect` and `#disabled`.
- `ai-runtimes.md`: line 8 "Integrations, AI runtime" → "Settings, AI accounts"; 22 "(on the AI runtime section)" → "(on
  Settings, AI accounts)"; 27 "set on the AI runtime section" → "set under Model keys on Settings, AI accounts"; 49 likewise.
- `workstations-and-installer.md` (812 left these): summary (3) "…Claude sign-in, Windows and connecting git hosts" →
  "…and where to connect code hosts"; 63 "its git hosts" → drop from the list ("…its repositories, a Code hosting and AI
  accounts status with a link to Settings, and the DevOps engineer panel"; "on the **Workstations** page" → "on the
  **Computers** page"); section `## Git hosts {#git-hosts}` (145-): keep the heading and anchor (projects.md and
  devops-and-hygiene.md link to it), rewrite 151 to "Open **Settings, Code hosting**: each computer shows GitHub, GitLab,
  Bitbucket, Azure DevOps and SSH as Connected, Not connected or Needs attention…"; 182 "Below the git hosts the
  workstation card has a **Jira** line" → "The computer card has a **Jira** line"; 209 "sent to its Git hosts" → "sent to
  Settings, Code hosting".
- `troubleshooting.md:113` "On the **Git hosts** panel" → "On **Settings, Code hosting**"; `:117` "On **Workstations**,
  open the workstation, click **SSH** on the git host" → "On **Settings, Code hosting**, open the computer's **SSH** row".
- `devops-and-hygiene.md`: any "saved under Connect on the Workstation" sentence → Settings, Code hosting.
- `page-help-content.ts`: `/settings/computers` item "Git hosts" (`:1214`) → name "Code hosting and AI accounts", text
  "In the expanded card: a short status of this computer's code hosts and AI accounts, with a link to Settings, where they
  are connected, changed and disconnected."; `/integrations` (`:1320`) rewritten for trackers, MCP and delivery, with the
  two Settings pointers. `pageHelp.ts:43`: `'/start/ai': '/settings/ai'` if `/settings/ai` has page help, else
  `'/settings'` (keep the "every route has page help" test green).
- `lib/tour.ts:150` and `lib/videos.ts` `integrations`: "Connect Jira, sign in MCP servers and add WhatsApp or Google
  Sheets, per computer. Code hosting and AI accounts are in Settings."
- Then run `pnpm --filter @aom/server assistant:pack` and commit the regenerated pack.

### 4.8 Security and rights

- No server route, query or field changes. Status blocks render only where the old setup rendered (own computer, `!admin`
  / `canEdit`), from data that component already had.
- Redirects keep the computer id the old address carried. The destination pages ignore an id that is not an own computer
  and never request data for it.
- `integrationsLink` made private: Jira, MCP and Delivery links still work through `serviceLink`.
- Changed runner texts: no behaviour change. Old runners keep saying "Integrations", and Integrations then shows the
  status block with the link, so the old wording still leads to the right page.

### 4.9 Risks

- **Order.** Done: GWP-810, 811 and 812 have merged; every replacement exists on `development` (section 0).
- **Test churn.** `integrations.test.tsx` and `ai-runtimes.test.tsx` render the Integrations page to test AI and git
  tiles. Each such test must either already have an equivalent in `settings-code-hosting.test.tsx` /
  `settings-ai-accounts.test.tsx`, or move there (render `SettingsCode` / `SettingsAi`, or `AiTile` directly). Do not
  lose coverage: list in the handoff which old test went where.
- **Hook order** in `Integrations` with the early `Navigate` (4.4).
- **`GitConnectionsPanel` in two places** on the card (normal and business fold); `computers-page.test.tsx` and
  `workstations.test.tsx` may assert `git-connections` in either.
- **Size.** About 700-1000 changed lines across web, server, runner, help and tests. Recorded as large.
- **E2E.** Specs that drive the removed places change (section 8). Builders do not edit them; the tester does.

## 5. Acceptance criteria → design

| # | Criterion | Design |
|---|---|---|
| 1 | Integrations shows issue trackers, MCP servers and other services with no other home, and no setup for code hosts or AI accounts | `GROUPS` = tracker + mcp + delivery; AI and git groups, `AiRuntimeSection`, forge and Claude tiles removed (4.1, 4.4, 11.1) |
| 2 | Every page that used to offer code-host or AI-account setup shows a short status and a link | `SetupLivesIn` on Integrations (both), on the Computers card (code in place of both `GitConnectionsPanel`s, AI in place of the key rows / backends / `NoClaudeSetup`). The setup page's AI/Code steps keep their state line and now link to Settings. Bring-in's access failures get the Code hosting link. Project panels and Desk links repointed (4.3, 4.6, 2.3) |
| 3 | Old addresses redirect | `legacySetupTarget` in `IntegrationsIndex` / `Integrations`: every `focus=<code or AI kind>[:<inst>][&connect=1]` and `#group-git` / `#group-ai` / `#h-ai-keys`, with or without a computer id, also through the older `/workstations/<id>/integrations` (812's redirect first) (4.2, 4.4); the target page opens the right computer and row (4.5); `?github=<id>` focuses again (11.2) |
| 4 | Links from the setup page, the Desk, help and e-mails lead to the right Settings page | `HUB_LINKS`; `SignInFromWeb` via `serviceLink`; notice texts (Desk and their e-mails); runner texts; help, tour, videos, page help, regenerated pack (2.3, 4.7) |
| 5 | No service can be set up in two places | code hosts only on Code hosting; Claude / ChatGPT / Gemini / keys / opencode / `NoClaudeSetup` only on AI accounts (`/start/ai` is AI accounts' own guided step); WhatsApp / Sheets only on Integrations; `integrationsLink` private; guard test (7) |
| 6 | Nobody gains or loses rights | 4.8; rights test (7) |
| 7 | Tests cover the trimmed page, the blocks, the redirects and the link targets | section 7 |

## 6. Decisions taken in this design (for the owner to see at the gate)

1. `/start/ai` ("Sign in to your AI") stays. It is the guided first sign-in that Settings > AI accounts' own "Add an AI
   account" button opens. Its exits now return to Settings > AI accounts.
2. Settings > Model providers (organization keys and caps, Owner/Admin) stays. It is the organization's key, not a
   computer's, and AI accounts already links to it.
3. opencode's info tile and the "no Claude account here" quick setup (`NoClaudeSetup`) move to Settings > AI accounts,
   under Model keys.
4. Private endpoints, local model endpoints and "Run every agent on this computer on one backend" stay on the Computers
   page. They are computer settings, not accounts.
5. WhatsApp and Google Sheets get a "Delivery" group on Integrations (added scope, backlog 4e6088cd).

## 7. Tests

Web (vitest + testing-library, fetch stubbed per path as in `integrations.test.tsx` / `settings-code-hosting.test.tsx`):

`src/test/service-home.test.ts` (pure):
- `homeOfKind`: each of the 5 code kinds → `code`; each AI kind/scope (incl. `direct`, `opencode`) → `ai`; `jira`,
  `mcp`, `whatsapp`, `google-sheets` → null.
- `serviceLink`: `('w1','github',{connect:true})` → `/settings/code?computer=w1&service=github&connect=1`;
  `('w1','claude-code:work',{connect:true})` → `/settings/ai?computer=w1&service=claude-code%3Awork&connect=1`;
  `('w1','mcp:atl')` → `/settings/computers/w1/integrations?focus=mcp%3Aatl`; `(null,'jira')` → `/integrations?focus=jira`;
  `('w1','whatsapp',{connect:true})` → `/settings/computers/w1/integrations?focus=whatsapp&connect=1`.
- `legacySetupTarget`: table of every old address. `?focus=` each code / AI kind, with `:instance`, with and without
  `connect=1`, with and without an id. Hashes `#group-git`, `#group-ai`, `#h-ai-keys`. `?focus=jira` / `mcp` /
  `whatsapp` / none → null.
- `settingsTarget`: `computer/service/connect`; `github=w1` → `{computer:'w1', service:'github', access:true}`.
- `summarizeSetup`: attention wins; connected lists names in order; all unknown → unknown; empty → unknown.

`src/test/integrations.test.tsx` (rewritten parts):
- The page shows `group-tracker`, `group-mcp` and `group-delivery` only; no `group-ai`, `group-git`, `ai-section`, no
  tile for github / gitlab / claude-code / codex (AC1).
- `setup-lives-in-code` and `setup-lives-in-ai` blocks: GitHub connected → `data-state="connected"`, "Connected: GitHub";
  GitLab `refused` → "Needs attention: GitLab"; nothing → "Not connected"; links have href
  `/settings/code?computer=<WS>` / `/settings/ai?computer=<WS>` (AC2).
- Router: `MemoryRouter` with the real routes for `/workstations/*` (`ToComputers` or `computersRedirect`),
  `/settings/computers/:id/integrations`, `/integrations`, and stub `/settings/code`, `/settings/ai` elements that print
  `location.pathname + search`.
  `/settings/computers/WS/integrations?focus=github&connect=1` → `/settings/code?computer=WS&service=github&connect=1`;
  `/workstations/WS/integrations?focus=github&connect=1` → the same (two hops);
  `?focus=codex%3Awork&connect=1` → `/settings/ai…`; `/integrations?focus=claude-code` → `/settings/ai?service=claude-code`;
  `#group-git` → `/settings/code?computer=WS`; `?focus=jira`, `?focus=mcp%3Ax` and `?focus=whatsapp` stay on
  Integrations; no request to `/api/workstations/WS/integrations` or `/ai-runtimes` is made before a redirect (AC3).
- Jira / MCP tests that exist today stay green unchanged.

`src/test/settings-code-hosting.test.tsx` and `settings-ai-accounts.test.tsx` (added cases):
- `?computer=<id>&service=gitlab&connect=1` opens the GitLab row of that computer with the Connect dialog;
  `?service=github` with one own computer opens its GitHub row; an unknown computer id opens nothing and makes no request
  for it.
- `?github=<id>` with two own computers: that computer's section is scrolled to (spy on `scrollIntoView`), its GitHub row
  is open with the access card (`github-access-<id>`), the other computer's GitHub row is closed (11.2).
- `?computer=<id>&service=codex%3Awork&connect=1` opens the ChatGPT row with the `work` account focused;
  `service=anthropic` opens Model keys; the opencode tile is in the Model keys body; `NoClaudeSetup` shows there for a
  computer with no working Claude account (and not when one works).
- The tests ported from `ai-runtimes.test.tsx` / `integrations.test.tsx` (4.9).
- `github-confirm.test.tsx` stays green (`githubAccessLink` unchanged).

Computers page test (`computers-page.test.tsx`, or `workstations.test.tsx` where the card is tested): an own computer
shows `setup-lives-in-code` (no `git-connections`, no `github-connect`, no SSH panel; also in business mode inside the
fold) and `setup-lives-in-ai` (no `ai-key-save`, no provider key rows, no `claude-backends`, no `no-claude-callout`);
private endpoints and the model switch are still there; the `canEdit=false` view is unchanged (AC2, AC5).

Delivery (11.1): `integrations.test.tsx` renders `group-delivery` with a WhatsApp tile and a Google Sheets tile; with
`?focus=whatsapp&connect=1` the WhatsApp Connect dialog opens. Schedules test (the one covering `OutputSection`): with a
computer chosen and nothing connected, the link has href
`/settings/computers/<id>/integrations?focus=whatsapp&connect=1` (or `google-sheets`).

Link targets (AC4):
- `desk.test.tsx`: `claude_auth_expired` / `claude_account_login` / `provider_account_login` items' `desk-sign-in-web`
  href starts with `/settings/ai?computer=`; `mcp_needs_sign_in` still goes to Integrations.
- `claude-account-panel.test.tsx`, `provider-account-panel.test.tsx`, `local-code-status.test.tsx`,
  `ai-capacity.test.tsx`, `ai-signin.test.tsx`: expected hrefs updated to the Settings links.
- `bring-in-existing-code.test.tsx` (or the bring-in test that covers failures): `no_access` and `outside_limit` failed
  views show "Open Settings, Code hosting" with href `/settings/code?computer=<id>`.
- Guard `src/test/setup-links-guard.test.ts`. Read the web sources raw
  (`import.meta.glob('../**/*.{ts,tsx}', { query: '?raw', import: 'default', eager: true })`, skipping `test/`,
  `lib/service-home.ts` and `lib/integrations.ts`) and the help articles (`../help/articles/*.md`). Fail on:
  `integrationsLink` imported anywhere but `service-home.ts`;
  `/integrations?focus=(github|gitlab|bitbucket|azure|ssh|claude|codex|gemini|anthropic|openai|google|bedrock|vertex|gateway)`;
  `` /settings/computers/${…}/integrations `` outside `WorkstationChooser.tsx` / `Integrations.tsx`; and in help the
  phrases "Integrations, AI runtime", "under **AI runtime**", "on the AI runtime section", "**Git hosts** panel".
- `help.test.tsx` / `nav-shell.test.tsx` / 812's `no-old-computers-links` test stay green. The Integrations nav entry and
  the `#connect` anchor exist.

Server:
- `apps/server/test/setup-hub.test.ts`: `ai` → `/settings/ai`, `code` → `/settings/code`.
- `apps/server/test/provider-accounts.test.ts`: expects "Settings, AI accounts", not "Integrations page".
- The `claude-account-notices` test (if one asserts the browser sentence) and the offboarding notice text likewise.
- The assistant-pack freshness test passes after `assistant:pack`.

Runner: unit tests that assert the changed strings (grep `apps/runner/test` for each old sentence) updated. No behaviour
test changes.

Rights (AC6): in `integrations.test.tsx`, a member opens `/settings/computers/<other id>/integrations` → the server's 404
shows the error as before (no redirect leaks a page). In the settings tests, `?computer=<other member's id>` and
`?github=<other id>` make no request for that id. The 810/811 rights tests stay green.

Run (web): `pnpm --filter ./apps/web exec vitest run src/test/service-home.test.ts src/test/integrations.test.tsx
src/test/settings-code-hosting.test.tsx src/test/settings-ai-accounts.test.tsx src/test/ai-runtimes.test.tsx
src/test/desk.test.tsx src/test/claude-account-panel.test.tsx src/test/provider-account-panel.test.tsx
src/test/local-code-status.test.tsx src/test/ai-capacity.test.tsx src/test/ai-signin.test.tsx src/test/help.test.tsx
src/test/nav-shell.test.tsx src/test/github-confirm.test.tsx src/test/computers-page.test.tsx
src/test/computers-redirects.test.tsx src/test/setup-links-guard.test.ts` plus the bring-in and schedules tests. Then
server `setup-hub`, `provider-accounts`, the assistant-pack test, the runner string tests, typecheck and lint.

Manual / E2E (tester): from `/start` click the AI step and the Code step, and land on Settings > AI accounts / Code
hosting. From a Desk "Sign in from the web" item, land on AI accounts with the account's row open. Open an old address
`/workstations/<id>/integrations?focus=github&connect=1` and land on Code hosting with the GitHub row open. From the
schedule editor's WhatsApp output, follow the link and connect WhatsApp on Integrations.

## 8. E2E changes for the tester (existing specs)

- `e2e/tests/setup-hub.spec.ts` (test "each step links to the screen that completes it", lines 87-88, 106, 109):
  `ai: '/settings/ai'`, `code: '/settings/code'`; `toHaveURL(/\/settings\/ai/)` and `toHaveURL(/\/settings\/code/)`.
- `e2e/tests/team.spec.ts` (lines 199, 215, 227, 250): the plan line, plan picker and "When the plan runs out" are on
  Settings > AI accounts. Go to `/settings/ai?computer=${workstationId}&service=claude-code` (the Claude row opens)
  instead of `/workstations/${workstationId}/integrations` (which now redirects there only when it carries a focus).
- `e2e/tests/github-signin.spec.ts` (`githubCard()`, line 186): the GitHub sign-in is no longer on the computer card.
  Go to `/settings/code?computer=${STATION}&service=github`, take the row `code-${STATION}-github`.
- `e2e/tests/settings-health.spec.ts` (already recorded by GWP-810): no `/integrations` hop anymore.
- `e2e/video/ai-runtimes.spec.ts` (70-76, `ai-section`), `e2e/video/integrations.spec.ts` (184, `group-git`),
  `e2e/video/workstations.spec.ts` (122, `git-connections`): film Settings > AI accounts / Code hosting instead, and the
  Integrations video shows Jira, MCP and Delivery.
- `e2e/video/overview.spec.ts:605` ("integrations tiles"): check what it asserts; if it expects git or AI tiles on
  Integrations, point it at the remaining groups.

## 9. Follow-ups

None open from this design: the Delivery group is now in scope (11.1).

## 10. Assumptions about the dependencies

All checked against `8f8864be0` in section 0.

## 11. Added scope

### 11.1 Delivery group on Integrations (backlog 4e6088cd)

The schedule editor (`components/schedules/OutputSection.tsx:51,63`) and the server (`commands/schedules.ts:640`) tell
people to connect WhatsApp or Google Sheets on a computer's Integrations page. The registry has both kinds
(`packages/shared/src/integrations/registry.ts:588,625`, `group: 'other'`, multi-instance, `flow: 'fields'`, sealed with
the runner key) and the runner has their adapters (`apps/runner/src/integrations/whatsapp.ts`, `google-sheets.ts`), but
`GROUPS` leaves them out, so the page never shows them.

Design:
- `lib/integrations.ts` `GROUPS`: add `{ id: 'delivery', title: 'Delivery', kinds: ['whatsapp', 'google-sheets'] }` after
  `mcp`. The generic branch of `Integrations.tsx` already renders `instancesOf` rows with `IntegrationTile` and, for
  multi-instance kinds, `ConnectAnother` (gated by `runnerCanWeb`, which also applies each kind's `minRunner`). No new
  component. The tile's Connect dialog asks for the instance (phone number ID / service account e-mail) and the secret
  fields from the registry, as for Jira.
- `OutputSection.tsx`: the link under the select goes to
  `serviceLink(d.workstationId, d.kind === 'whatsapp' ? 'whatsapp' : 'google-sheets', { connect: true })`
  (= `/settings/computers/<id>/integrations?focus=whatsapp&connect=1`), text "Connect WhatsApp on <computer>" /
  "Connect Google Sheets on <computer>" (or keep "Open the Integrations page" if the words are drawn). The hint text
  stays true.
- Rights: unchanged. The integrations routes already accept every registry kind for the caller's own computer.
- Note: `d.kind` in the schedule is `google_sheet`; the integration kind is `google-sheets`. Map explicitly.

### 11.2 `?github=<id>` focuses that computer again; `GitHubAccessSummary` removed (backlog 7415a6f0)

`githubAccessLink(id)` = `/settings/code?github=<id>` is used by `IntegrationTile.tsx:56` (GitHub confirm line) and
`RepoSetupStatus.tsx:36` (setup and Computers). Before GWP-810 the old `GitHubAccessSummary` opened and scrolled that
computer's GitHub questions; GWP-810 replaced it by the GitHub row (`GitHubConnect` shows `GitHubAccessCard` while
`asking`, which starts true), and nothing reads `github=` any more. `GitHubAccessSummary.tsx` has no importer.

Design:
- `settingsTarget` maps `github=<id>` to `{ computer: id, service: 'github', access: true }` (4.2). `githubAccessLink` stays
  as it is (its tests in `github-confirm.test.tsx` stay green).
- On Code hosting, the target computer's section scrolls into view and its GitHub row opens in `manage` (connected) or
  `connect` (not connected); other computers' GitHub rows do not open by themselves (4.5).
- `GitHubConnect` gets `focusAccess?: boolean`; when true it scrolls `github-access-<id>` into view once
  (`useEffect` + `scrollIntoView?.({ block: 'center' })`) after the access card renders. `RowBody` passes it for the
  target computer when `access` is set.
- Delete `components/github/GitHubAccessSummary.tsx`. Check its words in `components/github/words.ts` (`G.*`) and remove
  only those used nowhere else.
- Test: section 7 (`?github=<id>` case).
