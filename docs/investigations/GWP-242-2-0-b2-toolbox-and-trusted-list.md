# GWP-242 (2.0 B2): Toolbox and trusted list. Design

Status: design, revised after GWP-232 (A1) and GWP-243 (B1) landed (base `development` at bac67e06c). First written on 1ce375658.
Design sources: GW2-01-SPEC s4 (words), s5.7 T1 to T5 and s5.9 D2; GW2-02-SCREENS np-05, w-05, s-07 (also w-14, np-06, np-07); GW2-04-BUILD-CARDS B2, A6, B5, C1; GW2-prototype.html (`sec==='tools'`, `MODALS.safety`, Desk items `kind:'tool'`). All are now in `docs/design/v2/`.

## Revision (assumption review after B1 landed)

| # | Assumption | Result |
| --- | --- | --- |
| 1 | `docs/design/v2/` holds the spec, screens and prototype with the quoted words | **Holds.** Every quoted phrase is in `GW2-02-SCREENS.md` and/or `GW2-prototype.html`. The empty state and "In the agents’ private space, not on your account" are in the prototype only. The source uses the typographic apostrophe `’` ("agents’"): copy the strings from the source, not from this report. |
| 2 | B1's `STARTERS` declares tools by catalogue id with exact versions; Next.js = node, node-pnpm, playwright-chromium, image:postgres | **Did not hold.** `STARTERS` (`packages/shared/src/stacks/catalogue.ts`) declares `{ tool, name, version }` by runner `TOOLS` id with exact versions (so no `catalogueToolId` mapping is needed), but **Next.js declares only `node`** (it uses `--use-npm` and has "No database yet"). No starter declares pnpm, the Playwright browser or Postgres. The trusted list therefore shrinks to the **9** tools the starters declare, with the starters' exact versions (sections 3.4, 3.5). The `image` entry kind and its Docker pull path are dropped. np-05's four Next.js rows are an older board and are not followed: the catalogue decides. |
| 3 | A6 keeps the safety level local (Balanced = Standard, Strict = Strict) | **Holds.** A6 has not landed. Nothing in the runner, server or shared code stores a preset. |
| 4 | B5 consumes `ToolManager.ensure(needs, ctx)` with the outcomes of 3.7 | **Holds.** B5 has not landed. B1's `starter-run.ts` (`createStarter`, `installStarterDeps`, `startStarter`) does not install tools. It expects them on the PATH, so B5 calls `ToolManager.ensure` with `starter.tools` before `createStarter`. A `ToolNeed` maps 1:1 from a starter tool `{ tool, version }`. |

Also found: B1 marks the pins of ruby, bundler, php, composer, dotnet-sdk, go and python as **unverified placeholders** (`docs/STACK-CATALOGUE.md`, "Verification status"). The trusted list must match them exactly, and a pin may have to move (section 3.5, "Version rule").

## 1. Question

How do tools get installed for a new 2.0 project without the user, inside the runner's private space, with pinned versions and sha256 checks, under an organization policy (trusted list and ask for the rest, always ask, never), with off-policy requests as Desk items of kind `tool`, a Settings > Tools page, and setup rows 7 and 8 replaced, while every existing install path keeps working?

## 2. Findings (what is there today)

### 2.1 Installing tools (runner)
- `toolchain/stacks.ts` `TOOLS` is the catalogue: per tool a probe (`checks`), package-manager `recipes` (never run by the runner as root) and, for most, a `userInstall` resolver. `versionPinned` marks tools whose version is fixed in code (uv, Bun, Maven, Gradle, Playwright Chromium, Android cmdline tools).
- `toolchain/sources.ts` resolvers build an `UserInstallPlan` (`Archive {url, checksum{algo,hex}, format, tool, version, bins}`). The checksum is mostly read from the vendor at install time (Node `SHASUMS256.txt`, uv `.sha256`, .NET release metadata sha512); `pins.ts` pins sha256 only where the vendor publishes none (Android, yt-dlp, Playwright Chromium).
- `toolchain/user-install.ts` `runUserInstall`: downloads into `<root>.stage`, verifies, unpacks, renames into `<root>/<tool>/<version>`, links into `<root>/bin`. `<root>` = `<account home>/.local/share/guildwise/toolchains` (`toolchainsRoot()`). Never as root, never a package manager. Tool folders are pinned and verified before use (tool-pin-lib guard). **This is already the private space and the single installer; B2 must build on it.**
- POSIX only (`linux`, `darwin`, x64/arm64). Windows runs the runner inside WSL2, so it is `linux`.
- Ruby, Bundler, PHP and Composer have **no** `userInstall` (only system package recipes). Rails and Laravel therefore have no checksum-verified install today.
- pnpm and Yarn install with `npm install -g --prefix <root>` (a recipe step, not a checksum-pinned download).
- `toolchain/ensure.ts` `ensureEnvironment` runs `env.ensure` (server command per project): probes each needed tool, installs through the resolver, then dependency installs. `ensureTool` returns `ok | installed | needs_access | failed | skipped`.
- `runner.ts toolchainEnsure` serves `aom toolchain ensure <tool>` from a shift: refused unless `toolDownloadsAllowed(policy)`.
- `toolchain/registry.ts` `ToolchainRegistry`: what agents may use (detected, config, `aom toolchain add`). Reported to the server as `toolchains.report`.
- B1 (landed): `packages/shared/src/stacks/catalogue.ts` `STARTERS` (12 starters, `tools: { tool, name, version }[]`, exact versions, `tool` checked against `TOOLS` by `apps/runner/test/stack-catalogue-runner.test.ts`). `toolchain/starter-run.ts` creates and starts a starter and does not install tools.

### 2.2 Who may install (runner policy)
- `policy/trust-profile.ts`: `TrustProfile = 'strict' | 'standard'`, local only, never from the server. `STANDARD_ALLOWS.toolInstall = true` (checksum-verified downloads into the toolchains folder without a local yes); `dependencyInstalls = false` (owner decision fac4e247, still asks; per-repository acceptance at setup, c13992e5).
- `toolDownloadsAllowed(p)` = (`toolInstall` tick OR Standard) AND setup done.
- `policy/env-plan.ts envPlanHold`: an `env.ensure` under Strict is held as one grouped approval (tool downloads, dependency steps, paths). Under Standard the checksum-verified downloads are left out of the hold ("ranWithout") and run first (`ranFirst`).
- Holds are mirrored to the server (`approvals.held` -> `commands/workstation-holds.ts`), one Desk item (kind `approval`, subkind workstation hold) per hold. The server never approves: approval is a local yes or a passkey assertion the runner verifies (GWP-31; env.ensure is passkey-approvable when every step is one Standard would allow, ledger a631a760). The Desk relays only refusals.

### 2.3 "Setup lines 7 and 8"
They are rows 7 and 8 of the runner's terminal setup screen (`apps/runner/src/setup/screen.ts`, `choices.ts`), not the web checklist:
- row 7 "DevOps helpers may install the tools projects need (runner's own folder)" (`devopsInstall`, the website's per-workstation "Install packages and tools" switch, shown as "As set on the website");
- row 8 "DevOps may download the tools projects need (checksum-checked, into the runner's own folder)" (`toolInstall`, "included in Standard" under Standard, else Yes/No, default No).
With row 7's switch off by default and row 8 off under Strict, the first `env.ensure` of a new project is held: that is the "first card waits on the user" (GW2-03 "Tools ... Installing is off by default ... System packages 'are yours to install'"). The web `queries/setup-checklist.ts` has no tool lines, so `setup-steps.test.ts` does not change for this card (A3 replaces that checklist anyway).

### 2.4 Server and web
- `DeskItemKind = ['question','approval','escalation','alert','rating']` (`packages/shared/src/events/desk.ts`); `DeskItemCreated.kind` the same minus question. `subjectKey` dedupes an open item.
- Org settings are columns on `organizations` changed by events (`OrgCostSettingsChanged` pattern, projection in `projections/`). Migrations are `apps/server/migrations/NNNN_*.sql` (take the next free number when building).
- Runner/server compatibility uses `hello.capabilities` and `welcome.features`; the server "may narrow, never widen" (`requireSignedRunners`).
- Web: `/settings`, `/settings/org`, `/settings/vaults`, ... in `apps/web/src/router.tsx`; no `/settings/tools`. `pages/Desk.tsx` renders items by kind/subkind; `usePasskeyHeldApproval` exists.
- No docs index file exists (`README.md` links `docs/ARCHITECTURE.md` and `docs/USER-GUIDE.md`).

### 2.5 What the design files say
- C8 / A6: **Balanced equals today's Standard; Strict equals today's Strict.**
- Prototype safety table (`MODALS.safety`): "Tools from the trusted list: Balanced = Install without asking, Strict = Ask every time. Other tools: Ask / Ask."
- s-07 (prototype): default policy `trusted` ("Recommended"); rows "Installed on {pc}" with "In the agents’ private space, not on your account", chip "Up to date"; open tool Desk items as rows with chip "Waiting for you" and "Decide"; **empty state drawn in code**: "Nothing yet. Tools are installed when a project needs them, inside the agents’ private space."
- w-05: title "Install the Stripe tool on Sam's PC", label "Tool install", body "{agent} needs it so {why}. From the trusted list, 24 MB.", "Ada recommends: approve" / "It is on the trusted list and stays inside the agents’ private space.", buttons Approve / Not now, level "Routine" / "Easy to undo and stays inside the sandbox. Can be decided on: watch, phone or computer." It shows a trusted-list tool that asks: that is the Strict-computer (or "Always ask me") case, consistent with the safety table.
- np-05: "TOOLS TO INSTALL ON {PC}", rows "{label} / {size} / Trusted list", note "Installed inside the agents’ private space on {pc}, not on your own account. Later, when an agent needs something else, Atlas asks you on the Desk." The board lists Node.js 22, pnpm, Postgres 17 (container) and the Playwright browser for Next.js. **B1's landed catalogue declares only Node.js for Next.js; the catalogue wins** (np-05 is B5's screen and shows `starter.tools`).
- np-07 (failed tool step) words: "The browser for tests did not download." / "The connection dropped at 61%. Nothing is broken; the other tools are installed." / Try again.
- D2: tool installs from the trusted list are Routine.

## 3. Decisions

### 3.1 One manager on top of the existing installer (no second installer)
A new runner module `apps/runner/src/toolbox/` holds the **tool manager**. It never downloads by itself: for a trusted entry it builds the existing `UserInstallPlan` with the **pinned** url and sha256 from the trusted list and calls `createUserInstaller().install(...)` (stage, verify, unpack, rename, link: unchanged). For a catalogue tool off the list it calls the tool's existing resolver (vendor checksum, as today). `ensure.ts`, `toolchainEnsure` and B5's tools step call the manager; the registry, `aom toolchain add`, `aom fetch-pinned` and dependency installs stay as they are.

### 3.2 Who decides: organization policy, capped by the computer
- The organization's policy is stored on the server: `trusted` (default) | `ask` | `never`. It travels **with each request** that can install (the `env.ensure` payload, B5's tools step payload, `shift.start` for `aom toolchain ensure`), because one computer can serve several organizations.
- The runner combines it with its own level and takes the **stricter**. The server can narrow, never widen:

| Computer \ Org policy | trusted (Recommended) | ask | never |
| --- | --- | --- | --- |
| Balanced (= Standard, or the row-8 tick) | on list: install, no question. off list: Desk `tool` item | Desk item per tool | refuse |
| Strict | Desk item per tool (on list and off list) | Desk item per tool | refuse |
| Setup not finished | Desk item per tool | Desk item per tool | refuse |

- "Default follows the trust profile" (AC 8) is this table: an organization that never changed the setting gets "trusted list plus ask" on Balanced computers and "ask for every tool" on Strict ones.
- **Standard maps to Balanced exactly** (spec C8, A6). Recorded on the card. The only behaviour change under Standard: a checksum-verified tool that is **off** the trusted list and not yet installed now asks on the Desk (spec T3 "ask me for anything else") instead of installing silently. Tools that are already installed (detected, registered by hand, earlier installs) are found by the probe and never ask. With the smaller list (section 3.5) pnpm, the Playwright browser and other catalogue tools are off the list: on a 2.0 server they ask on a Balanced computer, which is the spec's rule.
- **Old servers** (no `tool-policy` field in the request): the runner behaves exactly as today (Standard downloads, Strict holds the env.ensure as one grouped item). **Old runners** (no `tool-manager:1` capability): the server sends no policy and creates no `tool` items for them; today's flow holds.

### 3.3 What a Desk approval may do (relay rule)
A Desk approval is relayed by the server, so the runner accepts it only where it is safe without a passkey:
- trusted-list entry with a pinned sha256 for this platform: accepted on Balanced and Strict (spec D2: Routine; prototype: Strict "Ask every time" means a Desk answer). **Confirmed by the owner (Ada, 2026-12-16): on Strict a plain Desk approval may install a trusted-list tool at its pinned version, sha256-verified, inside the private space.**
- off-list catalogue tool with a checksum-verified resolver: accepted on Balanced (today's Standard would install it with no question at all);
- off-list on Strict: needs the passkey (existing passkey assertion, bound to the request hash) or a local yes on Approvals on this computer. The item says "Needs your passkey" and the Approve button opens the existing passkey sheet.
- A tool with no checksum-verified install at all is never a `tool` item: it stays today's "system dependency" report with its manual line.
The runner only installs a request **it raised itself** (persisted request id), at the exact tool id, version and platform file of that request. Keep the rule in one function (`relayAllowed`).

### 3.4 Trusted list: data in the runner, pinned per platform
`apps/runner/src/toolbox/trusted-list.ts` (data only, reviewed through GWP cards):

```ts
export const TRUSTED_LIST_REVISION = '2027-01';           // bumped with every change
export const TRUSTED_PLATFORMS = ['linux-x64','linux-arm64','darwin-x64','darwin-arm64'] as const;
export type TrustedPlatform = (typeof TRUSTED_PLATFORMS)[number];

export interface TrustedFile {
  url: string;                       // https, vendor host only
  sha256: string;                    // 64 hex, read at pin time with `aom fetch-pinned`, never a placeholder
  sizeBytes: number;
  format: 'tar' | 'zip' | 'file';
  strip?: boolean;
  bins: Record<string, string>;      // link name -> path inside the install folder
}
export interface TrustedTool {
  id: string;                        // runner TOOLS key, the same id B1's STARTERS use ('node', 'python-uv', ...)
  label: string;                     // screen words: 'Node.js 22', 'uv', 'Python 3.13', ...
  version: string;                   // exact; equal to the version every starter declares for this id
  files: Partial<Record<TrustedPlatform, TrustedFile>>;
  unsupported?: Partial<Record<TrustedPlatform, string>>;     // reason, when no vendor build exists
}
export const TRUSTED_TOOLS: readonly TrustedTool[] = [ /* section 3.5 */ ];
export const trustedEntry = (id: string, version?: string): TrustedTool | null;
export const trustedFileFor = (t: TrustedTool, platform: Platform, arch: string): TrustedFile | null;
```
(The first design had a `kind: 'image'` entry for the Postgres container and a `starters` field. Both are gone: no starter needs a container, and the starters that need a tool are computed from `STARTERS` in the test, not stored twice.)

Rules (enforced by `test/trusted-list.test.ts`):
- every entry has, for each of the four platforms, either a `TrustedFile` (https URL on the vendor host, 64-hex sha256, size > 0) or an `unsupported` reason;
- ids are unique, every id is a `TOOLS` key, every label is non-empty;
- **coverage, both ways, by id and exact version**: for every starter in `STARTERS` (from `@aom/shared`) and every `{ tool, version }` it declares there is an entry with that id and that version; every entry is declared by at least one starter (keeps the list small: owner decision 7);
- the list holds at most 40 entries.
Pinned versions in the list win over the floating resolvers: when the manager installs a trusted tool, `params` carry the exact version, and the `Archive` uses the list's url and sha256 (the vendor checksum file is not read).

### 3.5 Contents: exactly what the twelve starters declare
From B1's landed `STARTERS` (the `empty` starter declares none):

| id | label | version (B1 pin) | starters | source (to pin with `aom fetch-pinned`) |
| --- | --- | --- | --- | --- |
| node | Node.js 22 | 22.23.5 | Next.js, Astro, Vite + React, SvelteKit, Expo | nodejs.org/dist tarballs (SHASUMS256 is signed: fetch-pinned --sig) |
| python | Python 3.13 | 3.13.9 | Django, FastAPI | python-build-standalone tarballs |
| python-uv | uv | 0.13.9 (= `UV_VERSION`) | Django, FastAPI | the existing uv release files (`UV_VERSION`; reuse, do not copy) |
| ruby | Ruby 3.4 | 3.4.7 | Rails | portable builds (ruby/ruby-builder releases) or `unsupported` per platform |
| bundler | Bundler | 2.6.9 | Rails | rubygems `.gem` file (kind file, installed with the list's Ruby into the private space) |
| php | PHP 8.4 | 8.4.15 | Laravel | static-php-cli builds |
| composer | Composer | 2.9.2 | Laravel | getcomposer.org `composer.phar` (kind file) |
| dotnet-sdk | .NET SDK 10 | 10.0.100 | .NET | dotnetcli release files (sha512 published; store the sha256 too) |
| go | Go 1.25 | 1.25.5 | Go | go.dev/dl files |

9 entries × 4 platforms. That is below the "about 30" of the card on purpose: nothing is added to reach a number (owner decision 7). **pnpm, the Playwright browser and the Postgres container are not on the list** because no starter declares them (the first design had them from np-05). Docker itself, git and GitHub's tool are not on the list: Docker is the installer's (`DOCKER_BY_INSTALLER`), `gh` is A9's.

Ruby, Bundler, PHP and Composer get new user-space resolvers in `sources.ts` (`rubyUserInstall`, `phpUserInstall`, `composerUserInstall`, `bundlerUserInstall`) that take their file from the list. **If a portable, checksum-pinnable build cannot be found for a platform, the entry carries an `unsupported` reason for it and the Rails/Laravel plan says so** (rare case, noted on the thread).

**Version rule.** B1 marks the ruby, bundler, php, composer, dotnet-sdk, go and python pins as unverified placeholders. The trusted list uses the same versions (the coverage test requires it). If the vendor has no file at a B1 version for some platform (for example no static PHP 8.4.15 or no portable Ruby 3.4.7), change the starter's pin in `catalogue.ts` and the list entry together, in this card, to the nearest patch release that has files, and note it on the thread. B1's docs allow this ("set the pins and commands to what passes"). Never pin a version without files to make the test pass.

### 3.6 Records: what is installed, where, for which project
`apps/runner/src/toolbox/installed.ts`, file `<runner state dir>/tools.json` (runner-owned, mode 600, temp file plus rename, like `PolicyStore`):
```ts
interface InstalledTool {
  id: string; label: string; version: string;
  path: string;                              // under toolchainsRoot()
  source: 'trusted' | 'approved' | 'found';  // 'found': already there (probe ok, registered or detected)
  projects: string[];                        // project ids (uuid), most recent first, max 50
  installedAt: string; lastUsedAt: string;
}
interface ToolRequestRecord {               // what the runner asked on the Desk
  requestId: string; id: string; version: string; platform: string;
  projectId: string; orgId: string; cardId?: string; agentId?: string; shiftId?: string;
  onList: boolean; relayOk: boolean;         // section 3.3, decided when raised
  state: 'waiting' | 'approved' | 'declined' | 'installing' | 'installed' | 'failed';
  failure?: { code: 'download_failed' | 'checksum_failed' | 'not_allowed'; percent?: number };
  raisedAt: string;
}
```
Same id and version already installed and its folder verifies: `reused`, the project is added, nothing is downloaded (AC: install a second time reuses).

### 3.7 Manager API (runner)
```ts
// apps/runner/src/toolbox/manager.ts
export type ToolPolicy = 'trusted' | 'ask' | 'never';
export interface ToolNeed { id: string; version?: string; why?: string }   // B5: one per starter.tools entry { tool, version }
export interface EnsureCtx {
  projectId: string; orgId: string; policy: ToolPolicy | null;   // null: old server, legacy behaviour
  cardId?: string; agentId?: string; shiftId?: string;
}
export type ToolOutcome =
  | { id: string; status: 'reused' | 'installed'; version: string }
  | { id: string; status: 'held'; requestId: string }                  // a Desk item exists
  | { id: string; status: 'declined'; requestId: string }
  | { id: string; status: 'refused'; reason: 'policy_never' }
  | { id: string; status: 'failed'; code: 'download_failed' | 'checksum_failed' | 'unsupported'; percent?: number; detail: string };
export function decide(need, computer: { level: 'balanced' | 'strict' | 'setup'; }, policy, onList): 'install' | 'ask' | 'refuse';  // pure, table 3.2
export class ToolManager {
  ensure(needs: ToolNeed[], ctx: EnsureCtx): Promise<ToolOutcome[]>;   // B5 calls this
  approve(requestId: string, via: 'relay' | 'passkey' | 'local'): Promise<ToolOutcome>;
  decline(requestId: string): void;
  list(): InstalledTool[];                                           // tools.report
}
```
- `decide` is pure and unit-tested over 3 policies x on/off list x 3 computer levels.
- On `ask`: write a `ToolRequestRecord`, send `tool.request` (outbox, acked), return `held`. The same tool and version for the same project while one is waiting reuses the request (no second Desk item).
- On a checksum mismatch: the stage folder is removed (existing `runUserInstall` behaviour), nothing is linked, outcome `failed checksum_failed`, `tools.json` unchanged except the request state. Add a unit test that the tool folder and `bin` link do not exist afterwards.
- Download progress: the existing download helper gets an optional `onProgress(bytes, total)`; the manager turns it into `percent` for B5's np-07 sentence.
- A platform marked `unsupported` in the list: `failed unsupported` with the entry's reason (no Desk item: nothing could be installed).
- (The first design had an image pull through the Docker gatekeeper here. It is dropped: no list entry is a container.)

### 3.8 Wiring into today's paths
- `ensure.ts ensureTool`: when the request carries a policy and `deps.toolManager` is set, a tool that the probe finds missing is passed to the manager instead of the resolver directly. `held` maps to `status: 'needs_access'` with `detail: "Waiting for your answer on the Desk: install {label}"` and a new optional `waitingOn: { kind: 'desk', requestId }` in the tool report; `refused` maps to `failed` with "Not installed: your organization's tool policy is Never install. Agents work with what is there." (AC 3); `declined` maps to `needs_access` with "You said no to installing {label} on the Desk."
- `policy/env-plan.ts envPlanHold`: new option `toolsByManager: boolean`. When true, `tool.install` actions are left out of the hold and listed in `ranWithout` as "{label} (installed from the trusted list)" or "{label} (asked on the Desk)". Dependency installs and paths are held exactly as today. When no action remains, the env.ensure runs (no empty hold). This is how Strict gives **one Desk item per tool** and no grouped item for tools (AC 2).
- `runner.ts toolchainEnsure` (`aom toolchain ensure`): with a policy in `shift.start`, goes through the manager; the agent gets "waiting for the owner's answer on the Desk (tool install {label})" instead of the hard refusal. Without a policy: unchanged.
- `runCommandGated`, dependency installs, `installs.ts planInstall`, `repo allow-scripts`, `aom toolchain add`, `fetch-pinned`, B1's `starter-run.ts`: unchanged.

### 3.9 Protocol (`packages/shared/src/protocol/runner.ts`)
- `hello.capabilities` += `TOOL_MANAGER_CAPABILITY = 'tool-manager:1'`; `welcome.features` += `'tool-policy:1'`.
- `EnvEnsurePayloadSchema` += `toolPolicy: ToolPolicySchema.optional()`, `orgId: z.uuid().optional()`; `shift.start` += `toolPolicy` (optional). Sent only to runners with the capability.
- runner -> server `tool.request` (acked): `{ requestId, projectId, orgId, cardId?, agentId?, shiftId?, toolId, label (<=80), version (<=40), sizeBytes, onList, needsPasskey, why (<=300) }` (`.strict()`, no URL, no path).
- runner -> server `tools.report` (after welcome and on change, not acked): `{ revision, tools: InstalledToolInfo[] (max 100), requests: ToolRequestInfo[] (max 100) }` with `InstalledToolInfo = { toolId, label, version, source, projectIds, state: 'installed' | 'installing' | 'failed', failure? }`.
- server -> runner commands: `tool.install { requestId }`, `tool.decline { requestId }`, `tool.retry { toolId, projectId }` (Try again on a failed row; the runner re-runs `decide` itself).

### 3.10 Server
- Migration `NNNN_tool_policy.sql` (next free number): `organizations.tool_policy text NOT NULL DEFAULT 'trusted' CHECK (tool_policy IN ('trusted','ask','never'))`; table `workstation_tools (workstation_id uuid, tool_id text, version text, label text, source text, project_ids uuid[], state text, failure_code text NULL, failure_percent int NULL, updated_at timestamptz, PRIMARY KEY (workstation_id, tool_id, version))` (a snapshot table replaced per report, like other `*.report` tables; not event-sourced).
- Event `OrgToolPolicyChanged { orgId, policy, previous }` in `events/org.ts` with its projection; command `setOrgToolPolicy` (Owner or Admin).
- Routes: `GET /api/orgs/:orgId/tools` -> `{ policy, computers: [{ workstationId, name, tools: [...] }], waiting: [{ deskItemId, title }] }` (only projects of this org are named; another org's project ids on a shared computer show as nothing). `PUT /api/orgs/:orgId/tools/policy { policy }`.
- `tool.request` handler: one Desk item, `kind: 'tool'`, `subkind: 'on_list' | 'off_list'`, `title: 'Install {label} on {computer}'`, `body` (w-05 shape; section 3.11), options `approve` "Approve" / `decline` "Not now", `recommendation: 'approve'` only when on the list, `projectId`, `cardId`, `askedBy` the agent, `data: { workstationId, requestId, toolId, version, label, sizeBytes, onList, needsPasskey }`, `subjectKey: tool:{workstationId}:{projectId}:{toolId}@{version}`. A repeat while open raises the counter, never a second item.
- Resolution: `approved` -> `enqueueRunnerCommand(tool.install)` (for `needsPasskey`, only through the passkey route: the existing challenge with subject `tool:{requestId}` and the runner's verification); `rejected` -> `tool.decline`. The server installs nothing and decides nothing about what may be installed: the runner checks again.
- After `tools.report` shows a request `installed` for a project with an env.ensure that waited on it, queue the project's `env.ensure` again (`environmentRequestEvents` reason `tool_approved`); B5 resends its tools step itself.
- The pass that offline runners use: a `tool` item of a workstation that is removed is dismissed with "The computer was removed".
- `packages/shared/src/events/desk.ts`: `DeskItemKind` and `DeskItemCreated.kind` gain `'tool'`; `api/desk.ts` DTO carries `data` for it. Every `switch` on kind (desk-attention, notifier, digest, reporter, testing builders) gets a `tool` case (the compiler finds them once the enum grows).
- Stored: tool ids, labels, versions, sizes, project ids. No URL, no path, no credential, no model call (AC 12; test scans the rows).

### 3.11 Web (screen words verbatim; copy them from `docs/design/v2/`, which uses the typographic apostrophe ’)
- `pages/SettingsTools.tsx` at `/settings/tools`, linked from Settings (D4 moves it into the new settings shell later). Header "Tools" / "What is installed for your agents, and who may install more. You do not install anything yourself."
  - Card "When an agent needs a tool": three radios, words exact: "Install from the trusted list, ask me for anything else" + chip "Recommended" / "The tools the starter stacks need, about 30, checked and pinned by Guildwise."; "Always ask me" / "Each request comes to your Desk and watch."; "Never install" / "Agents work with what is there and tell you what is missing." Owner and Admin change it; others see it read-only. (The spec words say "about 30"; the list has 9. Keep the spec words; noted on the thread.)
  - Card "Installed on {computer}" per computer, right note "In the agents’ private space, not on your account". Row: box icon, label, project names joined with ", ", chip "Up to date".
  - Waiting (drawn): each open `tool` Desk item as a row with chip "Waiting for you" and button "Decide" -> `/desk/{id}`. Install running (not drawn): the same row with chip "Installing" (undrawn word, noted on the thread).
  - Failed: np-07's words: "The {plain name} did not download." / "The connection dropped at {percent}%. Nothing is broken; the other tools are installed." (no percent: the first sentence only); checksum: "The {label} download did not match its checksum." / "Nothing was installed. Try again; if it happens again, ask Atlas to look." Button "Try again" -> `tool.retry`. Plain name: `playwright-chromium` -> "browser for tests" (an off-list tool can still be approved and fail), else the label.
  - Empty (drawn in the prototype): "Nothing yet. Tools are installed when a project needs them, inside the agents’ private space."
- `pages/Desk.tsx`: a `tool` item renders w-05: label "Tool install", body, "Ada recommends: approve" + "It is on the trusted list and stays inside the agents’ private space." (on list only), Approve / Not now, level line "Routine" + "Easy to undo and stays inside the sandbox. Can be decided on: watch, phone or computer." When `needsPasskey`, Approve opens the existing passkey sheet and the level line is C1's passkey wording (until C1 lands: "Needs your passkey").
- Body words: `{agent} needs it{why ? ' so ' + why : ''}. From the trusted list, {size}.` or `... Not on the trusted list, {size}.` Size: MB rounded, from `sizeBytes`.
- Help article `apps/web/src/help/articles/tools.md` (what the three options do, Balanced/Strict, where tools go).

### 3.12 Setup rows 7 and 8 (runner terminal setup)
`setup/screen.ts` and `choices.ts`: rows 7 and 8 are replaced by **one row 7** "Tools your projects need (checked and pinned, in the agents' private space)" with value "Trusted list without asking" under Standard and "Asks you each time" under Strict, and a line under the screen: "Your organization chooses the rest in Settings, Tools." Editing row 7 under Strict explains that the Standard profile installs trusted-list tools without asking (it does not flip `toolInstall` by itself). The underlying policy fields (`devopsInstall`, `toolInstall`, `trustProfile`) are written exactly as today, so A6's file comparison stays true; `--set 8=...` and the old CLI subcommands keep working (accepted, not shown). On a 2.0 server the `env.ensure` access sent to a `tool-manager:1` runner sets `allowInstall` from the org policy (`never` -> false, else true), so the website switch no longer blocks a new project; the switch stays on the Workstations page for old runners.

### 3.13 Docs
- New `docs/TRUSTED-TOOLS.md` (short): what the list is for, the "only what the starters declare" rule (the list follows `STARTERS` in `packages/shared/src/stacks/catalogue.ts`; a test checks both ways), **adding a tool** (a GWP card naming the starter that needs it; add the tool to the starter in the catalogue and the entry to the list; pin every platform file with `aom fetch-pinned --url <file> --sig|--checksums <vendor sums>`; never type a hash by hand; the integrity test must pass), **bumping a version** (same card flow; change the starter's pin and the list entry together, new files pinned, `TRUSTED_LIST_REVISION` bumped, the old version stays installed until no project uses it), and the reviewer's checksum check (re-run fetch-pinned and compare). Link `docs/STACK-CATALOGUE.md`.
- New `docs/README.md` docs index (one line per page, including STACK-CATALOGUE.md) linking it, plus a link from `README.md` next to ARCHITECTURE/USER-GUIDE (AC 10).
- `docs/RUNNER.md` "Trust profile (Standard / Strict)": Standard is shown as Balanced, the table of 3.2, the relay rule of 3.3; "Stack tools": the manager and `tools.json`.

## 4. Options considered

| Option | For | Against | Verdict |
| --- | --- | --- | --- |
| A. New standalone installer for the trusted list | simple to reason about | a second installer beside `user-install.ts` (card forbids), duplicate guard and staging code | rejected |
| B. Manager on top of `user-install.ts`, policy per request, computer caps (chosen) | one install path, server can only narrow, old runners and servers unchanged | more wiring in `ensure.ts` and `env-plan.ts` | **chosen** |
| C. Reuse workstation holds for tool approvals (no new Desk kind) | no new Desk kind | one item per env.ensure, not per tool (fails AC 2); passkey for every tool (fails D2 Routine) | rejected |
| D. Org policy as the only rule (ignore Strict) | simplest | a server setting widens a Strict computer (breaks "Strict equals today's Strict") | rejected |
| E. Policy pushed in `welcome` per workstation | one message | a computer serves several organizations; the request knows its org | rejected |
| F. (revision) Keep np-05's pnpm, Playwright browser and Postgres on the list | matches the board | no starter declares them; breaks owner decision 7 and the both-ways coverage test | rejected |

## 5. Build slices (one branch, in this order; each ends green)

The card is large; these are the split. One builder works them in order on this card (owner may lift any slice into its own card; they map 1:1).
1. **Trusted list and manager (runner only).** `toolbox/trusted-list.ts` (9 entries), `toolbox/installed.ts`, `toolbox/manager.ts` (`decide`, `ensure`, reuse, records), new Ruby/PHP/Composer/Bundler resolvers, pinned-plan path in `user-install.ts` (optional progress callback). Tests: trusted-list integrity and both-ways coverage against `STARTERS`, manager install/reuse/checksum mismatch leaves nothing, `decide` matrix. No behaviour change yet (not wired).
2. **Policy and protocol.** Shared schemas (`ToolPolicy`, `tool.request`, `tools.report`, commands, capability/feature, `DeskItemKind 'tool'`), server migration, event, routes, `tool.request` -> Desk item, resolution -> commands, `tools.report` storage, `env.ensure` with `toolPolicy`/`orgId`. Runner: wire `ensure.ts`, `env-plan.ts` (`toolsByManager`), `toolchainEnsure`, command handlers, relay rule. Tests: server desk-tool create/approve/decline/dedupe, policy default and change, runner policy x list x level.
3. **Web.** `SettingsTools.tsx`, Desk `tool` item, help article. Tests: states and words.
4. **Setup rows.** `setup/screen.ts`, `choices.ts`, setup tests (`setup-trust-profile.test.ts` and the screen tests).
5. **Docs.** `TRUSTED-TOOLS.md`, `docs/README.md`, README link, RUNNER.md, CHANGELOG.

## 6. Acceptance criteria -> design

| AC | Where |
| --- | --- |
| 1 Balanced Next.js: no question, no Desk item | 3.2 table (Balanced + trusted), 3.5 Next.js declares only `node`, which is on the list, 3.8 env-plan leaves tools out of the hold, 3.12 website switch from policy |
| 2 Strict: one `tool` item per missing tool; approve installs, project continues | 3.2 (Strict row), 3.7 one request per tool and project, 3.8 `toolsByManager`, 3.10 subjectKey, re-queue env.ensure on install, 3.3 relay accepted for list tools (owner confirmed). On a clean machine Next.js gives one item (Node.js 22). |
| 3 never: no install, clear waiting/failed reason | 3.2, 3.8 refused text, B5 `tool_not_allowed` |
| 4 trusted: off-list tool -> one item, not installed until approved | 3.2, 3.3, 3.7 (e.g. pnpm or the Playwright browser, now off the list) |
| 5 private space, pinned version, checksum mismatch rejected, failed state | 3.1, 3.4 pinned sha256, 3.7 mismatch test, 3.11 failed row |
| 6 list ships with runner, only starter needs, pins per platform | 3.4 rules and test, 3.5 |
| 7 Settings > Tools list and states with spec words | 3.11 |
| 8 policy readable/changeable, default follows profile | 3.10 routes, 3.11 radios, 3.2 |
| 9 setup rows 7 and 8 gone | 3.12 |
| 10 docs page linked from docs index | 3.13 |
| 11 old way works | 3.2 old servers/runners, 3.8 unchanged paths, 3.12 old keys accepted, hand-registered toolchains probe ok |
| 12 server: no install, no model call, no credential | 3.10 (commands only, runner re-checks; row scan test) |

## 7. Tests
- Runner: `test/trusted-list.test.ts` (integrity; coverage both ways against `STARTERS` by id and exact version), `test/toolbox-manager.test.ts` (install into a temp toolchains root at the pinned version; checksum mismatch: no folder, no link, no record; second ensure: `reused`, project added; `unsupported` platform), `test/toolbox-decide.test.ts` (3 policies x on/off list x balanced/strict/setup), `test/toolbox-relay.test.ts` (relay accepted/refused per 3.3; unknown request id refused), updates to `env-plan.test.ts` (`toolsByManager`), `trust-profile.test.ts`, `setup-trust-profile.test.ts`, `trust-deps-repos.test.ts` (unchanged results: dependency installs still ask), `toolchain-ensure` (legacy path unchanged without a policy). `stack-catalogue-runner.test.ts` keeps passing (if a B1 pin moves under the version rule, its uv check and the shared catalogue test still hold).
- Server: `test/tool-policy.test.ts` (default `trusted`, change by Owner/Admin, member refused), `test/desk-tool.test.ts` (create, dedupe, approve -> `tool.install` queued, decline -> `tool.decline`, passkey item not approvable by relay), `tools.report` storage scoped by org, row scan (no URL, path, token). `setup-steps.test.ts` unchanged (no tool lines there).
- Web: `SettingsTools` (installed rows, empty, waiting, installing, failed words), Desk `tool` item render and approve.
- E2E (tester, existing harness; browsers may be waived as per ledger): Balanced + Next.js starter (Node.js installed, no Desk item), Strict + Next.js (one item, Node.js 22; approve, project continues), never, regression (installer, SSH keys, hire one agent, hand-registered toolchain). Use the mock runtime to drive the runner side.

## 8. Risks and traps
- `stacks.ts` is imported by 53 files: add, do not reshape `ToolSpec`. Put the list in `toolbox/`, not in `stacks.ts`.
- `envPlanHold` and the gate share commandHash rules (gate-fixes, quiet-approvals): `toolsByManager` must not change `commandHash`; Strict with only dependency steps must still hold exactly as today.
- Pinning per platform means real sha256 values for about 36 files (9 × 4, fewer where `unsupported` or one file serves all platforms). Never commit a placeholder; get each with `aom fetch-pinned`. If a host is blocked in the build sandbox, ask DevOps, do not guess.
- B1's pins for ruby, bundler, php, composer, dotnet-sdk, go and python are unverified. Follow the version rule of 3.5: move the starter pin and the list entry together, never one alone.
- Ruby and PHP portable builds may not exist for every platform; use `unsupported` with a reason, never a system package manager.
- The relay rule is in one function (`relayAllowed`) so it is easy to change.
- Shared computer, two organizations: policy travels per request; `tools.report` names project ids and the server shows only the viewer's org projects.
- Overlap: GWP-238 (B6) and GWP-239 (B5) touch the same toolchain and setup code; B5 consumes `ToolManager.ensure`. B2 goes before B5.

## 9. Open points
- Answered (Ada, 2026-12-16): on a **Strict** computer a plain Desk approval may install a trusted-list tool (pinned version, sha256-verified, private space).
- Board w-05 shows a Stripe tool "From the trusted list"; the Stripe CLI is not a starter need, so under decision 7 it is not on the list and its item reads "Not on the trusted list". Noted on the thread.
- np-05 shows pnpm, the Playwright browser and Postgres for Next.js; B1's catalogue does not declare them, so they are not on the list. s-07's "about 30" wording is kept as written. Noted on the thread.
- The "installing" chip and the failed row on s-07 are not drawn; the words used are listed in 3.11 (np-07's words for failed). Noted on the thread.

## 10. Assumptions (reviewed after B1 landed)
1. **GWP-232 (A1)**: holds (see the revision table).
2. **GWP-243 (B1)**: revised. `STARTERS` declares `{ tool, name, version }` by runner tool id with exact versions; Next.js declares only `node`. The list is the 9 declared tools at the declared versions.
3. **A6 (one safety choice)**: holds; not landed. Balanced writes today's Standard policy and Strict today's Strict (spec C8), and the profile stays local. If A6 also stores the preset on the server, the org default could follow it; the runner rule (stricter of the two) does not change.
4. **GWP-239 (B5)**: holds; not landed. B5 calls `ToolManager.ensure(starter.tools.map(t => ({ id: t.tool, version: t.version })), ctx)` before `createStarter`, with the outcome shape of 3.7.
5. **C1 (two levels)** is not built: the `tool` item shows its level line itself; when C1 lands, the server classifies `tool/on_list` as routine and `tool/off_list` on Strict as passkey.
