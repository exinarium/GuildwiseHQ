# GWP-250 (2.0 A6): One safety choice

Design report. First written on `development` at `bac67e06c`. Revised on 2026-12-17 against `eb7053cf0`, where A4a
(GWP-266), A5 (GWP-251) and A7 (GWP-249) have landed. **Section 11 lists what the landed code changed. Where it differs
from the sections above, section 11 wins.**

Read alongside:

- `docs/investigations/GWP-266-…` (A4a);
- `docs/investigations/GWP-249-2-0-a7-approval-passkey-during-setup.md` (A7);
- the A11 design (GWP-245, section 5 "Contracts A11 needs from A6").

## 1. The question

Replace the typed sentence and the twelve-line screen in computer setup with one explicit choice between two presets:

- **Balanced** is today's Standard;
- **Strict** is today's Strict.

Neither preset is preselected. The twelve settings stay one click away ("See the 12 settings behind this choice") and in
Settings > Computers. After setup, any change needs the approval passkey of that computer. Both presets must write
exactly today's sealed policy, and the terminal `setup` must keep working.

This report answers four questions:

- where each part lives;
- how the first choice is trusted without a typed sentence and without a passkey (none exists yet at that step);
- how later changes are bound to the passkey on every path;
- how the golden-file test proves "exactly today's configuration".

## 2. Findings

### 2.1 What "today's Standard / Strict" is

- **The typed acceptance (`setup/trust.ts`).** `askTrustProfile` prints `standardBlock` and reads one line. Only the
  exact `STANDARD_ACCEPT_PHRASE` ("I accept the Standard profile") calls `acceptStandard`. Enter is Strict and writes
  nothing. `runScreen` then shows the 12 items, and item 0 re-opens the block (`editTrustProfile`).
- **What `acceptStandard` changes (`setup/choices.ts`).** This is the whole of "Standard":
  - `trustProfile = 'standard'` and `standardAccepted = true`;
  - `depsRepoIds` gets every **offered** repository (GWP-30, written to `dependencyInstallRepos`);
  - every offered DevOps helper row is set to Yes (`devops.agents`);
  - item 7 `devopsInstall` is set to true;
  - the runner's code folders (`codeFoldersOf`) are added to `ceiling.mountRoots` (in `applyChoices`).

  `STANDARD_ALLOWS` (no dependency installs, ledger fac4e247) is read by the gate and is not written to the file.
- **What Strict writes.**
  - A fresh Strict writes **nothing** for the profile: no `trustProfile` field, byte-identical to 1.10.x.
  - Narrowing Standard to Strict (`chooseStrict` + `applyChoices`, the same as `grants.trustProfile(p,'strict')`)
    writes `trustProfile:'strict'` and drops `dependencyInstallRepos`.
  - Rows the same run's acceptance turned on are set back (GWP-180).
- **The offers come from the pairing.** Helpers and repositories are read from `<pairing>/setup-offers.json`, written
  at `pair` and refreshed by `welcome`. The terminal installer pairs **before** it sets local permissions (`linux.sh`
  `main`: `pair_runner`, then `set_local_permissions`). So today's Standard is computed with the organisation's offers
  present. The new path must apply the preset with the same offers, otherwise Balanced grants less than Standard.
- **The seal.** The seal is `HMAC-SHA256(policy.key, JSON.stringify(body))`. It is deterministic.
  - `writePolicy` (setup) and `PolicyStore.update` (runtime) both write `PolicySchema.parse(...)` in schema key order,
    sealed, with `JSON.stringify(x, null, 2) + "\n"`.
  - The same body and the same key therefore give the same bytes.
- **The twelve items.** "Twelve questions" (GW2-02 fr-04 to fr-07 footer) are the screen items **0 to 11** of
  `screen.ts renderScreen`:

  | # | Label on the terminal screen | Policy field |
  |---|---|---|
  | 0 | How much DevOps may do without asking | `trustProfile` |
  | 1 | DevOps helpers that may work outside the safety box | `devops.agents` |
  | 2 | When the website asks a DevOps helper for something | `devopsRequests` |
  | 3 | Docker, for apps your agents build and test | `docker` (+ root steps) |
  | 4 | Publishing your apps | `deploy` |
  | 5 | Install scripts that come with your code projects | `installScripts` |
  | 6 | Video transcripts (yt-dlp) | none: an install |
  | 7 | DevOps helpers may install the tools projects need | `devopsInstall` |
  | 8 | DevOps may download the tools projects need | `toolInstall` |
  | 9 | Tidy the code folders every day | `hygiene` |
  | 10 | The most DevOps may get from a click (10a Docker, 10b internet for test containers) | `ceiling.docker`, `ceiling.containerEgress` |
  | 11 | Browser for end-to-end tests | none: an install |

- **Who can change them today.** Changes come from four places, and the server cannot change any of them:
  - `guildwise-runner setup` (terminal, as the runner user);
  - the `policy/cli.ts` commands (`devops grant`, `devops install`, …, terminal);
  - the **local approvals page** (`window/api.ts ChangeSchema`): `trust.profile` (Standard needs the typed phrase),
    `trust.depsRepo.remove`, `devops.grant|revoke|requests|install|toolInstall|hygiene`, `ceiling.set`, `repo.scripts`,
    `deploy.mode`. Any **paired browser session** may make these changes, with no passkey.
  - Nothing else: `grep store.update` outside `policy/cli.ts` and `window/api.ts` finds only shared-docker,
    write-folders and pushable tips.

### 2.2 The passkey "of that computer"

- **Desk passkeys** (GWP-31: `policy.passkeys`, RP id = server domain, assertion relayed by the server) may approve only
  the hard-coded `PASSKEY_KINDS` plus eligible `env.ensure` (`policy/passkey-kinds.ts passkeyMayApproveRecord`). Owner
  decision 97e1ccbc: "Keep the three kinds only. Everything else stays local". The code comment gives the reason: the
  server serves the page the owner reads.
- **A7 (GWP-249, landed)** adds a **local** approval passkey:
  - RP id `localhost`, stored by `LocalPasskeyStore` (`window/local-passkeys.ts`, sealed), created from the desktop app
    during setup (fr-07; app API `POST /app/v1/passkey`, `GET /app/v1/passkey/<id>`);
  - a passkey session on the local page (`/api/passkey/session`; `who.type === 'passkey'`);
  - each change on a passkey session goes through `POST /api/passkey/change-challenge` then `POST /api/passkey/change`,
    a request-bound assertion over `changeHashOf(change)` = `sha256(canonicalJson(change))`, one touch;
  - on plain `/api/change` a passkey session may only `held.deny`, `held.denyGroup` and `localPasskey.remove`;
  - audit lines carry `method: 'setup-passkey'` (derived from a `passkey:` device);
  - the server never sees this passkey.
- **Conclusion.** "The approval passkey of that computer" is A7's local passkey. A6 adds the rule that the 12 settings
  can **only** change through it (or the terminal). A6 does not widen the Desk passkey kinds, so 97e1ccbc stays
  exactly as it is.

### 2.3 Where the screen lives

- fr-06 draws the choice inside the **Guildwise app window** ("Guildwise setup", line 4 "Choose how careful to be").
  The web page `/start/computer` only "follows along" (A3).
- A4a reaches the runner through a loopback **app API** inside the runner service (`apps/runner/src/app-api/server.ts`):
  - bearer token from a root-minted `app-link.json` (SHA-256 compared in constant time), no `Origin` allowed, Host
    pinned to `127.0.0.1:<port>`, 16 KB bodies, 120 requests a minute;
  - routes under `APP_API_PREFIX` (`/app/v1`): `status`, `checks`, `fix`, `jobs/<id>`, `pair`, `passkey`,
    `passkey/<id>`;
  - `SETUP_STEPS` (`packages/shared/src/preflight/steps.ts`) has `{ id: 'safety', checks: [] }`;
  - the installer `--app` mode sets `OPT_YES=1`, so `set_local_permissions` runs `setup --yes` and the policy stays
    Strict;
  - Linux and macOS: the batch ends with `app_finish` → `guildwise-admin app-link --for-user <name>`.
- fr-07 draws the done state of the line ("Choose how careful to be / Balanced").
- s-03/s-04 (Settings > Computers, built by D4 GWP-236) draw "Careful by default / Balanced · 12 settings" and a
  "Safety settings" button.

### 2.4 The drawn words (GW2-02 fr-06, prototype `setup.js` l.85-114)

- Line: **"Choose how careful to be"** / **"One choice now. You can change the details later."** (already in
  `apps/desktop/src/core/words.ts` `stepTitle`/`stepSentence`).
- Option 1: **"Balanced"** + chip **"Most people choose this"** / **"Agents may install tools from a trusted list and
  run tests in containers. Anything that reaches outside the private space asks you first."**
- Option 2: **"Strict"** / **"Every tool install and every network destination asks you first. Slower, with more
  approvals."**
- Link **"See the 12 settings behind this choice"**. Button **"Continue"**, disabled until a click (`dis:!c.safety`).
- The modal title is **"What “Balanced” and “Strict” set"**, with the footnote **"Columns: setting, Balanced, Strict.
  All twelve are in Settings, Computers."** and the button **"Close"**.
- Done line (fr-07): **"Balanced"** / **"Strict"** under the title. Settings: **"Careful by default"**, **"Balanced · 12
  settings"**, **"Safety settings"**.
- **Not drawn:** waiting while the runner writes, failure to write or seal, passkey refused or cancelled, computer
  offline. These words go in the words files marked `// undrawn` (A4a/A7 pattern, ledger fcf7c081).
- **Prototype conflict.** The prototype modal has **7** rows whose values are not today's Standard. For example,
  "Project install scripts: Run inside the private space" contradicts fac4e247, where dependency installs still ask.
  "Network destinations: trusted list open" is not a setting. AC 6 requires the **twelve** settings with **true**
  values, so the modal shows the 12 real rows (§4.2) under the drawn title, footnote and columns. Showing the
  prototype's rows would misdescribe the policy, which is a security defect.

## 3. Options compared

### 3.1 How the first choice is trusted (no sentence, no passkey yet)

| Option | Problem |
|---|---|
| A. The app API applies any preset at any time | A standing no-passkey path to widen. It breaks the constraint "no path … without it". |
| B. A `--preset balanced` flag on `setup` | The A12.4 rule is "no flag, no env var, no server field" for Standard. Anything that can run the runner CLI could widen. |
| C. The installer asks before the batch and passes the preset in | It breaks the drawn order (choice after "private space"), and the batch would have to wait for the click. |
| **D. A one-time "first choice" ticket minted by root when the app's link is first made, used up by the click** | Recommended. |

**Decision: D.**

- Root mints the ticket. On Linux and macOS that happens in the batch the person approved at the OS prompt. On Windows
  it happens in `wsl -u root`, which is root over the runner's distribution anyway. This is the same trust that mints
  the app link.
- The ticket allows one choice. It ends:
  - when used;
  - after 7 days;
  - when any approval passkey (A7 local, or a Desk passkey) is registered;
  - or when the policy already holds `trustProfile`.

  After that, only the passkey (or the terminal) can change anything.

### 3.2 How later changes reach the runner

| Option | Verdict |
|---|---|
| A. Desk passkey (`policy.passkeys`), add `safety.change` to `PASSKEY_KINDS` | Rejected. It needs the owner to reverse 97e1ccbc, and the server would serve the page that shows what is signed. Not "of that computer". |
| B. Web links straight to the local page | It works only on that computer's own browser. It gives the web no waiting or result state and nothing for a remote computer. |
| **C. The web sends a change *request*. The runner holds it as a `safety.change` item. Only a local passkey touch (A7) or the terminal approves it. The runner applies it, re-sealed.** | Recommended. It reuses the held-item relay (Desk item, 24 h expiry, deny from the web). The local page renders the change from the runner's own record, so a lying server cannot change what is signed. |

### 3.3 Where the preset → policy mapping lives

One pure function used by every path:

- the terminal;
- the app's first choice;
- the local page;
- the held change.

`presetChoices(choices, preset)` sits next to `acceptStandard`/`chooseStrict`, as A11 §5 already expects. "The same
file" therefore holds by construction, and the golden test proves it.

## 4. Design

### 4.1 Shared (`packages/shared`)

New file `src/safety.ts`, exported from the index:

```ts
export const SAFETY_PRESETS = ['balanced', 'strict'] as const;
export type SafetyPreset = (typeof SAFETY_PRESETS)[number];
/** Screen words, exactly as drawn (GW2-02 fr-06). The app, the web and A11's terminal question use these. */
export const SAFETY_CHOICE_WORDS = {
  title: 'Choose how careful to be',
  line: 'One choice now. You can change the details later.',
  balanced: { name: 'Balanced', chip: 'Most people choose this',
    text: 'Agents may install tools from a trusted list and run tests in containers. Anything that reaches outside the private space asks you first.' },
  strict: { name: 'Strict',
    text: 'Every tool install and every network destination asks you first. Slower, with more approvals.' },
  seeSettings: 'See the 12 settings behind this choice',
  continue: 'Continue',
  modalTitle: 'What “Balanced” and “Strict” set',
  modalNote: 'Columns: setting, Balanced, Strict. All twelve are in Settings, Computers.',
  close: 'Close',
  settingsRow: 'Careful by default',            // s-03
  settingsValue: (p: SafetyPreset) => `${p === 'balanced' ? 'Balanced' : 'Strict'} · 12 settings`,
  settingsButton: 'Safety settings',
} as const;
/** The 12 items (terminal screen 0-11). `editable`: may change after setup with the passkey (3, 6, 11: no; see 4.6). */
export const SAFETY_SETTINGS = [
  { id: 'profile', n: '0', label: 'How much DevOps may do without asking', editable: true },
  { id: 'helpers', n: '1', label: 'DevOps helpers that may work outside the safety box', editable: true },
  { id: 'devopsRequests', n: '2', label: 'When the website asks a DevOps helper for something', editable: true },
  { id: 'docker', n: '3', label: 'Docker, for apps your agents build and test', editable: false },
  { id: 'deploy', n: '4', label: 'Publishing your apps', editable: true },
  { id: 'installScripts', n: '5', label: 'Install scripts that come with your code projects', editable: true },
  { id: 'ytdlp', n: '6', label: 'Video transcripts (yt-dlp)', editable: false },
  { id: 'devopsInstall', n: '7', label: 'DevOps helpers may install the tools projects need', editable: true },
  { id: 'toolInstall', n: '8', label: 'DevOps may download the tools projects need (checksum-checked)', editable: true },
  { id: 'hygiene', n: '9', label: 'Tidy the code folders every day', editable: true },
  { id: 'ceiling', n: '10', label: 'The most DevOps may get from a click (Docker, internet for test containers)', editable: true },
  { id: 'e2eBrowser', n: '11', label: 'Browser for end-to-end tests', editable: false },
] as const;
export const SafetySettingRowSchema = z.object({
  id: z.enum(SAFETY_SETTINGS.map(s => s.id)), value: z.string().max(80),       // a value word, e.g. "Ask me first"
  items: z.array(z.object({ key: z.string().max(200), name: z.string().max(200), on: z.boolean() })).max(200).optional(),
}).strict();
/** A requested change. Exactly one of preset or settings. Never free text. */
export const SafetyChangeSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('preset'), preset: z.enum(SAFETY_PRESETS) }).strict(),
  z.object({ kind: z.literal('settings'), set: z.object({
    devopsRequests: z.enum(['ask', 'auto']).optional(), deploy: z.enum(['ask', 'off']).optional(),
    devopsInstall: z.boolean().optional(), toolInstall: z.boolean().optional(), hygiene: z.boolean().optional(),
    ceilingDocker: z.boolean().optional(), containerEgress: z.boolean().optional(),
    helpers: z.record(z.uuid(), z.boolean()).optional(),           // orgId -> allow (only offered orgs with a helper)
    installScripts: z.record(z.string().max(500), z.boolean()).optional(), // normalized repo id -> allow (offered only)
  }).strict().refine(s => Object.keys(s).length > 0) }).strict(),
]);
```

- Row 0's value is the preset name.
- The values of rows 1 and 5 are counts ("Yes for 1 of 2"), with `items` listing the organisations or repositories.
- Value words are the terminal screen's words ("Ask me first", "Start without asking", "Never from this computer",
  "Its own private Docker", "Installed", …), moved to one map. `renderScreen` keeps its exact output, and its tests
  must not change.
- Labels and value words that are not drawn are marked `// undrawn` for the owner's later wording pass.
- The app API's request and response shapes for the safety endpoints (§4.3) go next to A4a's app API schemas in
  `@aom/shared` (where `AppPairRequestSchema` and `PasskeyStartRequestSchema` live): `SafetyChooseRequestSchema =
  z.object({ preset: z.enum(SAFETY_PRESETS) }).strict()` and the `AppSafety` response type.

Protocol (`src/protocol/runner.ts`):

- **runner → server, not acked**: `safety.state`, sent on welcome and whenever the policy or ticket changes, like
  `devops.state`:

  ```ts
  msg('safety.state', {
    preset: z.enum(SAFETY_PRESETS),         // profileOf(policy): standard -> balanced
    choiceOpen: z.boolean(),                // the first choice ticket is open (setup line "needs you")
    settings: z.array(SafetySettingRowSchema).max(12),
    canChange: z.enum(['passkey', 'terminal']), // a local approval passkey exists, or only the terminal can change it
    approvalsUrl: z.string().regex(/^http:\/\/localhost:\d{4,5}\/$/).optional(),
  })
  ```

  **Privacy.** Rows 1 and 5 list only the organisations and repositories that **this pairing's** offers name. A
  runner shared by two organisations never tells one about the other.
- **server → runner, a command**: `safety.request` added to `RunnerCommandNameSchema` and `CommandPayloadSchemas`,
  with payload `{ change: SafetyChangeSchema, requestedBy: z.string().max(200) }`. The command result is `{ ok, state:
  'applied'|'refused'|'expired'|'failed'|'stale', reason? }`.

### 4.2 Runner: one mapping, one view (`apps/runner/src/setup/`)

- **`choices.ts`**, new:

  ```ts
  /** A6: the preset as today's terminal path makes it. Balanced = the typed acceptance; Strict = Enter / item 0 → 2. */
  export function presetChoices(c: Choices, preset: SafetyPreset): Choices {
    return preset === 'balanced' ? acceptStandard(c) : c.trustProfile === 'standard' ? chooseStrict(c) : c;
  }
  ```

  Strict on a Strict policy returns `c` unchanged, so `applyChoices` writes nothing for the profile (today's Enter).
- **`safety-context.ts`**, new: `safetyInputs(deps)` is extracted from `runSetup` (the block that reads the offers,
  the clones folder and the code folders). It returns the same inputs setup uses:
  - `offers = readAllOffers(pairingDirs)`;
  - `clones = clonesDir(home, mode)`;
  - `codeFolders = codeFoldersOf(dirs, clones, nl)`;
  - the platform;
  - the e2e status.

  `runSetup` calls it too, so the terminal and the runtime can never compute different code folders or offers.
- **`safety-apply.ts`**, new and pure:

  ```ts
  /** The next policy for a preset, through the SAME code as setup: initialChoices -> presetChoices -> applyChoices. */
  export function policyForPreset(current: Policy, preset: SafetyPreset, inp: SafetyInputs): Policy
  /** A settings change through the existing grants.* functions (the ones the page and CLI use). Offered items only. */
  export function policyForSettings(current: Policy, set: SafetySettingsSet, inp: SafetyInputs): Policy
  export function applySafetyChange(current: Policy, ch: SafetyChange, inp: SafetyInputs): Policy
  /** sha256 of the canonical JSON of the 12 settings' fields: the compare-and-set base of a held change. */
  export function safetyHash(p: Policy): string
  ```

  `policyForPreset` uses `initialChoices({current, orgs, repos, opts: {}, platform, interactive: false})` with
  `codeFolders`, then `presetChoices`, then `applyChoices(choices, next)`. It does **not** set `setupDone`,
  `startupRefusal` or Docker: those belong to setup, which already ran. `safetyHash` uses A7's `canonicalJson`
  (`window/pairing.ts`); move it to a shared runner util if importing from `window/` into `setup/` is awkward.
- **`safety-rows.ts`**, new: `safetyRows(policy, inp, pairing?) → SafetySettingRow[]` (12 rows; rows 1 and 5 filtered by
  the pairing for `safety.state`). `presetPreview(current, inp) → { balanced: rows, strict: rows }`, computed with
  `policyForPreset`, so "See the 12 settings" shows exactly what a click would write.
- **`first-choice.ts`**, new: the ticket.
  - File `<runner data root>/safety-first-choice.json` = `{ version: 1, createdAt }`. It is owned by the runner user,
    mode 0600, and written by root (§4.4).
  - `firstChoiceOpen(dataRoot, policy, passkeys, now)` is true only when **all** hold:
    - the file exists and parses;
    - `createdAt` is less than 7 days ago;
    - `policy.trustProfile === undefined`;
    - `policy.passkeys.length === 0`;
    - A7's `LocalPasskeyStore.list().length === 0`.

    When any of these fails, it deletes the file (audit `safety.ticket.closed`).
  - `chooseFirst(preset)`:
    1. Refuse 409 unless the ticket is open.
    2. Refuse 409 `not_paired` when no pairing has offers yet (§2.1: Balanced must see the same offers as today).
    3. `assertNotAgentSession()`.
    4. `balanced` → `store.update(p => policyForPreset(p, 'balanced', inp))`. `strict` → **no write at all**.
    5. Delete the ticket, audit `safety.first` `{preset, via: 'app'}`, send `safety.state`.
- **`trust.ts` / `screen.ts` / `setup.ts` (the terminal): no change in behaviour.**
  - `askTrustProfile` keeps the typed sentence. The card scopes removal to the no-terminal flow, and A11's
    `setup --guided` replaces it on the terminal later by calling `presetChoices`.
  - The only edit is `runSetup` calling `safetyInputs` (a pure extraction). All existing setup tests pass unchanged.

### 4.3 Runner: the app API endpoints (on `src/app-api/server.ts`)

All of them sit behind the existing bearer, Host and no-Origin checks in `handle`. They are added as optional deps on
`AppApiDeps` (`safety?()`, `safetyChoose?(preset)`) and wired through `AppApiFromLinkDeps`/`startAppApiFromLink`, the
same way A7 added `passkeyStart`/`passkeyState`. Absent deps mean 404.

| Endpoint | Does |
|---|---|
| `GET /app/v1/safety` | `{ choiceOpen, paired, preset, rows, preview: {balanced, strict}, canChange }`. Read only. Viewing changes nothing (AC 6). |
| `POST /app/v1/safety/choose {preset}` | `chooseFirst`. A body without `preset`, or with any other value, is 400 (no default). 409 `{reason:'closed'}` when the ticket is not open, 409 `{reason:'not_paired'}`, 500 `{reason:'write_failed', detail}` when the write or seal throws (nothing is half-written: `store.update` writes atomically). Returns `{ preset, rows }`. |

The handler's generic `catch` answers 500 `The runner could not answer.`. `safetyChoose` must return its own result
object for 409/500 rather than throw, so the app can show the right failed words.

There is **no** endpoint that changes the policy after the ticket closes. The app's later "change" opens the local page
(§4.5) or Settings > Computers.

### 4.4 `guildwise-admin` and the installer

See §11.2 for the Windows rule, which replaces the last bullet of the first version.

- `guildwise-admin app-link … --first-choice` (new flag) also writes `safety-first-choice.json` into the runner data
  root (`runnerDataRoot(u, opts.dataDir)`, next to `app-link.json`). It uses the existing `writeUserFile` with its
  symlink guards. Root reads nothing from the runner tree for it.
- Linux and macOS: `app_finish` in `common.sh` passes `--first-choice` **only on a fresh install**, when this run
  created the runner user or found no `policy.json`. A repair or re-run of an existing install never opens a ticket,
  so its changes need the passkey.
- Windows: §11.2.

### 4.5 Runner: later changes need the passkey on every path

See §11.3 for the exact predicate on the landed A7 code.

1. **The held kind `safety.change`.**
   - `safety.request` reaches the gate (`gateCommand`), which always returns `hold` with:
     - kind `safety.change`;
     - summary `Change the safety settings of this computer: <short>` (e.g. "Strict → Balanced", "2 settings");
     - detail: one line per changed row, `before → after`, computed by the runner with
       `safetyRows(current)` against `safetyRows(applySafetyChange(current, …))`.

     The record stores `base = safetyHash(current)` in the replay body.
   - `groupKeyOf` returns null for it, so it is never grouped.
   - `passkeyMayApproveRecord` stays false, so the Desk passkey cannot approve it (97e1ccbc unchanged).
2. **Who may approve it.** In `window/api.ts`, next to `TERMINAL_ONLY`, a new `LOCAL_PASSKEY_ONLY = new
   Set(['safety.change'])`:
   - `held.approve` of such an item is allowed only through a verified passkey touch (§11.3). A paired-browser session
     gets 403 "Confirm this with your approval passkey." (undrawn).
   - The terminal `guildwise-runner approve <id>` stays allowed (the terminal exception in the constraints).
   - Deny is allowed from anywhere, the web included (spec G6: saying no never needs a passkey).
3. **Applying.** `execute(r)` for `safety.change`:
   1. Recompute `safetyHash(current)`. If it differs from `base`, refuse with `stale` ("The settings changed after this
      was asked. Nothing changed.").
   2. Otherwise `store.update(p => applySafetyChange(p, change, safetyInputs()))`. This is one atomic, sealed write.
   3. Audit `safety.change` `{before, after, via: 'passkey'|'terminal'}`, send `safety.state` and the command result
      `applied`.
   4. Any throw means result `failed`, with the detail redacted.
4. **The local page's own setting changes.** In `applyChange`, `SAFETY_ACTIONS` =
   - `trust.profile`, `trust.depsRepo.remove`;
   - `devops.grant`, `devops.revoke`, `devops.requests`, `devops.install`, `devops.toolInstall`, `devops.hygiene`;
   - `ceiling.set`, `repo.scripts`, `deploy.mode`.

   These need a verified passkey touch (§11.3), meaning they came through A7's `/api/passkey/change`. Otherwise the
   answer is 403 plus an audit `refused`.
   - `trust.profile` loses the typed phrase. It becomes `{action:'trust.profile', profile}` and routes to
     `policyForPreset`, so Balanced from the page equals setup's Standard and no longer only flips the field.
   - `accept` is dropped from the schema. `trustProfilePhrase` leaves `buildState`.
   - Not in the 12, so unchanged: held approve/deny of other kinds, `writeFolder.remove` (narrowing),
     `deploy.pinCommit`, `deploy.unpin`, `formatter.pin`, `passkey.trust|remove`, `localPasskey.remove`,
     `vault.forget`.
5. **The terminal stays the root of trust.** `setup` and the `policy/cli.ts` commands run as the runner user (`sudo -u`
   or `wsl -u`), as today. They are the constraint's "terminal on that computer".
6. **The local page UI (`static/window.js`).** In the settings section, the phrase box goes. Each control shows "Asks
   for your approval passkey" (undrawn) and runs A7's change flow (change-challenge → touch → change). Without a local
   passkey the controls are disabled, with "Create an approval passkey first, or change it in the terminal:
   guildwise-runner setup" (undrawn). A held `safety.change` shows its before → after lines and "Allow with passkey"
   (A7/w-07 words).

### 4.6 Rows that cannot change from the web or the page

- Row 3 (Docker) needs root steps (`guildwise-admin docker …`) and the typed root-equivalent acceptances.
- Rows 6 and 11 are installs, not permissions.

They are shown read-only everywhere with "Change it in the terminal: guildwise-runner setup" (undrawn). The A2/A4a fixes
already cover installing yt-dlp. This is a rare case for the thread.

### 4.7 Desktop app (`apps/desktop`)

See §11.4 for how this fits the landed view model.

- `src/core/safety-step.ts` (pure, unit-tested) holds the view model of the `safety` step from `GET /app/v1/safety`:

  | State | When | Shows |
  |---|---|---|
  | `waiting` (empty line) | earlier steps not done | title + "One choice now. You can change the details later." (drawn) |
  | `choose` | `choiceOpen && paired` | the two options, **none selected**; link; Continue **disabled** (drawn fr-06) |
  | `waiting-pairing` | `choiceOpen && !paired` | title + "Waiting for this computer to connect." (undrawn) |
  | `saving` | after Continue | spinner + "Saving your choice on this computer." (undrawn) |
  | `failed` | 409/500/timeout | fr-09/fr-10 callout pattern: bold "Your choice was not saved." + plain "Nothing changed on this computer. {detail}" + primary "Try again" (undrawn words, drawn pattern) |
  | `done` | `!choiceOpen` | title + "Balanced" / "Strict" (drawn fr-07) |

- **No default by any path (AC 2).**
  - The selection lives only in renderer memory. It is never written to disk, local storage or the API before
    Continue.
  - A reload, a reopen from the tray or back navigation re-reads `choiceOpen` and starts with nothing selected.
  - The options are two `<button aria-pressed>`, not a radio group, so arrow keys move focus and never select.
  - Nothing has `autofocus`. Enter on a disabled Continue does nothing.
  - The controller sends `choose` only with the clicked value. The API refuses a missing preset.
- **"See the 12 settings behind this choice"** opens the modal with the drawn title and footnote. It has two value
  columns (Balanced, Strict) from `preview`. The highlighted preset's column is emphasised, or none is when nothing is
  clicked. "Close" is the only action, and the modal writes nothing.
- All words come from `SAFETY_CHOICE_WORDS`. Undrawn ones go in `apps/desktop/src/core/words.ts`, marked
  `// undrawn`.
- A11 renders the same words as its numbered terminal question (`setup --guided`), and A6 provides only the constant
  and `presetChoices` for it.

### 4.8 Server (`apps/server`)

- **Migration.**
  - `workstations.safety_state jsonb null`: the last `safety.state`, zod-parsed. It is display only and **never** read
    by any decision.
  - New table `workstation_safety_requests (id uuid pk, workstation_id, org_id, requested_by, change jsonb, command_id,
    status text check in ('sent','waiting','applied','refused','expired','stale','failed'), reason text, created_at,
    decided_at)`.
  - Nothing secret is stored. The change is a preset or booleans, and no sign-in is involved.
- **Handler.** The `safety.state` handler stores the state for the pairing's workstation and organisation, and emits
  the usual workstation-updated event.
- **Routes**, under the existing workstation management permission (owner or admin of the organisation; no step-up,
  because the passkey on the computer is the gate):
  - `GET /api/workstations/:id/safety` → `{ state, request: latest open or last 24 h }`;
  - `POST /api/workstations/:id/safety-requests {change}`:
    - validates the body with `SafetyChangeSchema`;
    - 409 when the workstation is offline ("{computer} is offline. Nothing changed." undrawn) or one request is
      already open;
    - inserts the row, sends the `safety.request` command and returns the row.

    The command result updates the status. An existing workstation hold (GWP-39) for the held item is the Desk
    "waiting" entry.
  - `POST /api/workstations/:id/safety-requests/:rid/cancel` relays the existing `approval.deny` for the held item.

The server never verifies a passkey for this and never applies anything (requirement 9).

### 4.9 Web (`apps/web`)

- `src/api/queries/workstation-safety.ts`: `useWorkstationSafety(id)` and `useRequestSafetyChange(id)`, which polls
  while a request is `sent` or `waiting`.
- **`src/components/computer-safety/`**:
  - `SafetySummaryRow` shows "Careful by default · Balanced · 12 settings" (drawn s-03).
  - `SafetySettingsSheet` opens from "Safety settings":
    - the preset (two buttons, current one marked as current, never preselected as a new choice);
    - the 12 rows, with editable controls only for `editable` rows;
    - the primary "Ask for the passkey on {computer}" (undrawn), enabled only after an edit or a different preset.
  - **States:**
    - empty: "No safety settings from {computer} yet." (undrawn; an old runner that never sent `safety.state`);
    - waiting: "Waiting for your approval passkey on {computer}.", with the link "Open Approvals on this computer" →
      `approvalsUrl` when given;
    - applied: "Changed on {computer}.";
    - refused, expired or stale: "Nothing changed." + the reason, with the values left as they were;
    - offline, and `canChange: 'terminal'`: "Change it in the terminal on {computer}: guildwise-runner setup".
- **Placement.** Settings > Computers is built by D4 (GWP-236). If D4 has merged when A6 builds, mount both components
  in its Computers card. Otherwise mount them per workstation on today's `pages/Workstations.tsx`, and D4 moves them.
  The components take only a workstation id.

### 4.10 Docs

- `docs/RUNNER.md` "Trust profile (Standard / Strict)":
  - Balanced = Standard, Strict = Strict, the 12 items table (§2.1);
  - the first-choice ticket and its end conditions;
  - "later changes need the approval passkey of this computer (A7) or the terminal";
  - the `safety.change` held kind (local passkey only, never the Desk passkey);
  - the removed safeguard.
- "Choosing the profile during setup" keeps the terminal text and adds the app's one-click choice.
- "Approvals on this computer": a paired browser can no longer change the 12 settings.
- `apps/web/src/help/articles/workstations-and-installer.md` `#local-permissions` and `#approvals-page`: Balanced or
  Strict, "See the 12 settings", Settings > Computers, the passkey requirement, the terminal fallback.
- `CHANGELOG.md` / what's-new entry.

## 5. Security review notes (for the card thread before merge)

- **Removed.** The typed sentence "I accept the Standard profile":
  - in the no-terminal setup flow (replaced by one click on Balanced, under a root-minted single-use ticket);
  - on the local approvals page (replaced by the local passkey).

  The terminal `setup` keeps it until A11.
- **Now protecting widening and every later change.**
  1. The first choice exists only while a ticket is open. Root mints it when the app's link is first made: inside the
     elevated fresh-install batch on Linux and macOS, and in `wsl -u root` on Windows (§11.2). It is single use and
     lasts 7 days, and it closes as soon as any passkey exists or a profile is set.
  2. After that, a change happens only through:
     - a request-bound assertion of a **local** approval passkey (A7: RP id `localhost`, challenge over
       `changeHashOf(change)`, one touch, nonce single use), on a page served by the runner from its own record;
     - or the runner CLI in a terminal as the runner user.
  3. The server can only **propose** (`safety.request`) and **refuse**.
  4. `base`-hash compare-and-set against stale approvals.
  5. Seal on every write. Audit lines name the method.
- **Newly closed path.** A paired browser session (no passkey) could change all of these before. Now it cannot (403).
  This deliberately narrows ledger GWP-27/GWP-31 "the local page stays a working approval path", which stays true for
  held items.
- **Unchanged.** The Desk passkey kinds (97e1ccbc, a631a760), `STANDARD_ALLOWS` (fac4e247) and the gate.

## 6. Risks and rare cases (thread notes, no backlog items)

- **R1. Order of pairing.** Balanced needs the organisation's offers. The app API refuses `not_paired`, and the step
  waits. In app mode without a typed code, the batch skips pairing and the app pairs afterwards (code or link), so the
  step shows `waiting-pairing` until then.
- **R2. No local passkey** (Linux without a security key, terminal installs, Safari issue A7-R1). Settings change only
  in the terminal. Web and page say so.
- **R3. Lost passkey.** Terminal `setup` or `approvals passkey add` (as the runner user), as A7 documents.
- **R4. Existing users of the local page** lose no-passkey edits. This is intended by the card. Note it in what's-new.
- **R5. A2/A11 overlap.** A11 calls `presetChoices` and `SAFETY_CHOICE_WORDS`. Whichever lands second rebases.
- **R6. The window-server tests** that change settings on a paired session change on purpose to expect 403. The
  passkey-session variants use A7's test helpers (the local passkey sign-in and change-touch helpers in the A7 window
  tests). The builder lists them in the handoff.
- **R7. A passkey made before the choice** (new, §11.4). It closes the ticket. The safety line then shows done with
  the current preset (Strict), and Balanced is one passkey touch away on the local page.

## 7. Tests

**Runner (vitest, per file):**

1. **Golden files (`safety-presets.test.ts`).**
   - **First commit of the build, before any code change:** a generator in the test writes
     `test/fixtures/safety-presets/{standard,strict}.policy.json`. It runs today's `runSetup` on Linux as
     `guildwise-runner` with:
     - a fixed `policy.key`;
     - two offered organisations (one with a helper) and two offered repositories;
     - a scripted prompter: the typed sentence then Enter, or Enter then Enter.

     The tmp root is replaced by `<ROOT>`, and the files are committed.
   - **The test, three comparisons:**
     - (a) The new path is `runSetup --yes` then `chooseFirst('balanced')`, and `chooseFirst('strict')`. Its body,
       with `<ROOT>` put back, is equal to the fixture as a JSON string (key order included), and `checkSeal` is `ok`
       with the same key. This is "field-for-field after the seal" against a fixture taken from the old code.
     - (b) In the same tmp root and with the same key, the new path's `policy.json` is **byte-equal** to today's
       terminal path's file.
     - (c) Strict leaves `policy.json` byte-identical to the `--yes` file (no write).
   - Also tested: a later Strict → Balanced and Balanced → Strict through `applySafetyChange` equal today's setup re-run
     with item 0. `dependencyInstallRepos` is present for Balanced, and `STANDARD_ALLOWS.dependencyInstalls` stays
     false.
2. **`first-choice.test.ts`:**
   - no ticket, expired ticket, profile set, a Desk passkey present, a local passkey present → 409 and the ticket
     deleted;
   - no body, `{}` or `{preset:'standard'}` → 400;
   - used twice → the second is 409;
   - `not_paired` → 409;
   - agent session → refused;
   - a write failure → 500 and the policy unchanged.
3. **`safety-change.test.ts`:**
   - `safety.request` is always held, never grouped, and the Desk passkey assertion is refused (`a passkey cannot
     approve safety.change`);
   - a paired-browser `held.approve` → 403;
   - a passkey-touch approve through `/api/passkey/change` → applied and re-sealed, audit `method: 'setup-passkey'`;
   - a terminal approve → applied;
   - deny from the web → refused result, the policy unchanged;
   - a `base` mismatch → `stale`, unchanged;
   - expiry after 24 h → `expired`;
   - non-offered org or repo ids → 400 at parse.
4. **`window-server.test.ts` / `window-page.test.ts`:** every `SAFETY_ACTIONS` change on a paired session → 403 plus
   an audit line. The same on a passkey session through plain `/api/change` → 403 (A7's existing rule). Through
   `/api/passkey/change` → ok. `trust.profile standard` produces the Balanced policy. `trustProfilePhrase` is gone.
5. **`safety-rows.test.ts`:** 12 rows, values match `renderScreen` words, rows 1 and 5 filtered per pairing, and the
   preview equals the written policy's rows.
6. **`app-api.test.ts`:** the two safety routes behind the existing bearer, Host and Origin checks; 404 when the deps
   are absent; 400 on a missing preset.
7. **Admin (`admin-desktop.test.ts`):** `app-link --first-choice` writes the ticket with the symlink guards; with
   `--stdout` it writes the ticket only when no `app-link.json` existed before (§11.2); without the flag, no ticket.
   **Installer (`installer-app-mode.test.ts`):** `--first-choice` only on a fresh install.
8. **Unchanged and green:** `setup-trust-profile`, `setup-choices`, `setup-strict-reset`, `setup-stale-grant`,
   `installer-policy-seal`, `setup`, `trust-profile`, `trust-deps-repos`, `quiet-approvals*`, `docker-choice-keep`,
   `setup-e2e-browser`, `policy-passkey*`.

**Shared:** schemas for `SafetyChange` (strict, no extra fields, non-empty settings) and `safety.state`.

**Server:**
- the `safety.state` store and its org isolation;
- the routes: permission, offline 409, one open request, command sent, result → status, cancel → `approval.deny`;
- no route changes the stored state except the runner message.

**Desktop app:** `safety-step.test.ts` for every state in §4.7 and the overlay in §11.4. The no-default checks:
- initial render: none pressed, Continue disabled;
- keyboard: Tab and arrows do not select;
- a remount after a click shows none selected;
- the modal changes nothing and calls no POST;
- Continue posts exactly the clicked preset;
- failed shows "Try again";
- the installer's `policy` progress does not mark the safety line done;
- `connected` stays false while the choice is open;
- the passkey line has no button until the safety line is done.

**Web:**
- `SafetySettingsSheet`: rows, preset, no preselection of a new choice, the button disabled without an edit;
- waiting, applied, refused, offline and empty states;
- `SafetySummaryRow` text.

**E2E (tester, new spec):**
- a fresh-install simulation with a ticket: choose Balanced through the app API, then the gate lets a checksum tool
  download run without asking, as Standard does;
- a Settings request, then approval on the local page with a CDP virtual authenticator (A7's E2E setup), then the
  runner applies it;
- a paired-browser change → 403.

## 8. Acceptance criteria → design

| AC | Where |
|---|---|
| 1 Two presets, drawn words, none selected | 4.1 `SAFETY_CHOICE_WORDS`, 4.7 `choose` state |
| 2 No default by any path | 4.7 (memory only, buttons not radios, no autofocus), 4.3 400 on missing preset |
| 3 No typed sentence in the no-terminal flow | 4.3/4.7 (click only), 4.5.4 (phrase removed from the page) |
| 4 Balanced = today's Standard, golden test | 4.2 `presetChoices`/`policyForPreset`, 7.1 a+b |
| 5 Strict = today's Strict, golden test | 4.2, 7.1 a+c |
| 6 "See the 12 settings" shows true values, changes nothing | 4.2 `presetPreview`, 4.3 GET, 4.7 modal |
| 7 Settings > Computers shows the preset and 12 settings | 4.1 `safety.state`, 4.8, 4.9 |
| 8 Later change asks for the passkey; refused/cancelled/unavailable → nothing changes + failed state | 4.5, 11.3, 4.8, 4.9 states |
| 9 Drawn empty, waiting, failed states | 4.7, 11.4, 4.9 (drawn where drawn; others undrawn in words files) |
| 10 Terminal setup unchanged | 4.2 (no behaviour change), 7.8 |
| 11 Docs | 4.10 |
| 12 Security review | §5 text for the thread; reviewer records it |

## 9. Order and size

- **Depends on (both merged):**
  - GWP-266 (A4a: app API, app shell, installer `--app`, `app-link`);
  - GWP-249 (A7: the local approval passkey, `/api/passkey/change`, `LocalPasskeyStore`).
- Coordinate with:
  - D4 GWP-236 (placement, 4.9);
  - A11 GWP-245 (it consumes `presetChoices` and the words);
  - A3 (the web follow-along reads `safety.state.choiceOpen`).
- Size: **large**, about 1,200 to 1,600 changed lines over shared, runner (5 new modules, window api/page, approvals
  gate, app API), admin tool and installer, server (migration, handler, routes), desktop, web, tests and docs. It
  crosses a security boundary. Recorded as `risk large`.

## 10. Assumptions about dependencies (checked on 2026-12-17 against `eb7053cf0`)

| # | Assumption | Result |
|---|---|---|
| 1 | A4a ships the loopback app API (bearer from `app-link.json`, no Origin, Host pinned) with `/app/v1` routes | **Holds.** `apps/runner/src/app-api/server.ts` and `link.ts`. |
| 2 | A4a's app-mode batch runs `setup --yes` and ends with `guildwise-admin app-link`, where `--first-choice` can mint the ticket | **Holds on Linux and macOS** (`validate_app_flags` sets `OPT_YES=1`; `app_finish` runs `app-link --for-user`). **Revised for Windows**, §11.2. |
| 3 | Pairing happens before the safety step | **Holds with the designed fallback.** A typed code pairs inside the batch (before `setup`). Without one, the batch skips pairing (`pair_runner`: "the Guildwise app connects with your code next") and the app pairs afterwards through `POST /app/v1/pair`, so the step shows `waiting-pairing` until then. |
| 4 | A4a provides `words.ts`, a step view model with a `safety` slot and the failed-callout pattern | **Holds** (`apps/desktop/src/core/words.ts`, `setup-steps.ts`, `StepLine.callout`, `SETUP_STEPS` `safety`). §11.4 adds what the landed view model needs from A6. |
| 5 | A7 lands `who.method 'setup-passkey'` in `applyChange`, `/api/passkey/change` with a canonical change hash, and `LocalPasskeyStore` | **Revised.** `/api/passkey/change`, `changeHashOf` and `LocalPasskeyStore` landed. `applyChange` has no `who` or method argument. §11.3 gives the predicate. A7's passkey line is not gated on the safety line, §11.4. |

## 11. Revision against the landed code (2026-12-17)

### 11.1 What holds as designed

Everything in §4 that does not appear below. In particular:

- the app API's auth (bearer, Host `127.0.0.1:<port>`, no Origin) covers the two new routes for free;
- `setup --yes` in app mode leaves the fresh Strict policy the ticket rule expects;
- the desktop app already has the `safety` step, its drawn title and sentence, and the callout pattern.

### 11.2 Windows: where the ticket is minted (assumption 2)

On Windows there is no elevated batch that ends with `app-link`:

- the WSL-side installer runs as an app script (`APP_SCRIPT=1`, `OPT_YES=1`);
- the desktop main process makes the link itself, with no prompt, through `windowsLink()` in
  `apps/desktop/src/main/index.ts`. It runs `wsl -u root -- guildwise-admin app-link --stdout`, whenever the installed
  runner has no link the app can read (`AppControllerDeps.link`).

So the app cannot know whether this is a fresh install, and the rule moves into `guildwise-admin`:

- `windowsLink()` always passes `--first-choice`.
- `appLink` writes the ticket only when there was **no `app-link.json` in the data root before this call**, meaning
  the first link of this runner. A rotation or a re-link never opens a ticket. Check this with `fs.existsSync` before
  `writeUserFile`; that is a stat, not a read of runner-owned content.
- The same "first link only" guard also applies on Linux and macOS, on top of the installer's fresh-install condition.
  This is defence in depth: a re-run batch on a runner that already had a link does not open a ticket, even if the
  installer's check misjudged.
- The runtime conditions of §4.2 are unchanged: no profile set, no passkey of either kind, 7 days. A Strict runner
  that gets its first app link long after install could therefore get a ticket. Only the person's own app can use it
  (the bearer), the click widens to exactly Standard, and whoever can run `wsl -u root` is already root over that
  distribution. This is acceptable, and it goes in the thread as a rare case.

### 11.3 The passkey predicate on A7's landed code (assumption 5)

A7 landed `applyChange(ctx, device, body)` with three arguments. A passkey session is known as `who.type ===
'passkey'` in `window/server.ts`, and its `device` string is `passkey:<credentialId>`. The audit derives `method:
'setup-passkey'` from that prefix (`window/audit.ts`). On plain `/api/change` a passkey session is already limited to
`held.deny`, `held.denyGroup` and `localPasskey.remove`. Everything else from it must come through
`/api/passkey/change`, after `sessions.verifyChange` checked the touch.

Rule for A6:

- Give `applyChange` an explicit fourth argument, `touch: 'passkey' | 'none' = 'none'`. Only the `/api/passkey/change`
  branch passes `'passkey'`, and only after `verifyChange` succeeded. Do **not** infer it from the `device` prefix: the
  explicit argument keeps a future route from widening the rule by accident.
- In `applyChange`:
  - `SAFETY_ACTIONS.has(c.action) && touch !== 'passkey'` → 403 "Confirm this with your approval passkey."
    (undrawn) plus the audit `refused`.
  - `held.approve` of a record whose kind is in `LOCAL_PASSKEY_ONLY` (`safety.change`) when `touch !== 'passkey'` →
    the same 403. Put this check next to the existing `TERMINAL_ONLY` check.
  - `held.approveGroup` never sees `safety.change`, because `groupKeyOf` returns null for it. Assert that in a test.
- The audit needs no change: the `passkey:` device already writes `method: 'setup-passkey'`.
- The terminal `approve` path in `policy/cli.ts` does not go through `applyChange` and stays allowed.
- `canChange` in `safety.state` and `GET /app/v1/safety` is `'passkey'` when `new LocalPasskeyStore(dir,
  now).list().length > 0`, else `'terminal'`.

### 11.4 The desktop view model (assumption 4, and A7's passkey line)

The landed view model needs three things from A6 beyond §4.7:

1. **The installer's progress must not finish the line.** `installer.ts` maps the installer's `policy` progress record
   to the `safety` line. `setup --yes` reports `ok`, so the line would show done before any choice. A6 adds an overlay
   `withSafety(view, safety)` in `safety-step.ts`, the same pattern as A7's `withPasskey`. It owns the `safety` line
   from `GET /app/v1/safety` (`choose`, `waiting-pairing`, `saving`, `failed`, `done`), and the installer's
   `policy: ok` counts only as "earlier steps done".
2. **`connected` must wait for the choice.** `setupView` and `withPasskey` both treat `safety: 'waiting'` as good
   enough for `connected` (the A4a placeholder "A6 fills it"). A6 removes that exception: `connected` needs the safety
   line `ok`, meaning the ticket is closed. An old runner whose app API has no `/safety` route (404) keeps today's
   behaviour, with the line hidden as `ok`, so a newer app does not block on an older runner.
3. **The passkey line waits for the choice.** A7's passkey line offers "Create your approval passkey" as soon as its
   own check runs, and a registered local passkey closes the ticket (§4.2). A6 therefore shows the passkey line as
   `waiting`, with no button, while the safety line is not `ok`. This is the drawn order: line 4, then line 5. If a
   passkey still exists first (made from the terminal or a second window), the ticket is closed and the safety line
   shows done with the current preset (R7).

The App renderer gets a `SafetyChoice` block under the safety line (two `aria-pressed` buttons, the link, the modal,
Continue). It follows the existing `create-passkey` button pattern in `App.tsx`. All words come from
`SAFETY_CHOICE_WORDS` and `words.ts`.
