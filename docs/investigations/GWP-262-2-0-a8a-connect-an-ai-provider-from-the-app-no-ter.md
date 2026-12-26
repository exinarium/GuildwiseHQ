# GWP-262 (2.0 A8a): connect an AI provider from the app, with no terminal

Design report. Base: `development` at 1ce375658, reviewed again at 6c940a206 once the 2.0 design set (GWP-232) had landed in
`docs/design/v2/`. The words and boards below are those files (`GW2-01-SPEC.md`, `GW2-02-SCREENS.md`, `GW2-04-BUILD-CARDS.md`,
`GW2-prototype.html`); they are byte-identical to the vault copies the first version of this report was written from.

## 1. Question

How does a user connect Claude Code and Codex (and an API key) from the AI screen, with no terminal, when:

- a sign-in of the logged-in OS user may already exist ("Use this", fr-12),
- the runner must get its **own** sign-in through the provider's supported route and never copy, move, link or change the
  user's credential files,
- the runtime CLI may be missing (install from the app),
- the server only relays (no key, token or credential in the DB, logs or API responses)?

## 2. Findings (verified in code)

### 2.1 Most of the machinery already exists

| Need | What exists today | Where |
| --- | --- | --- |
| Run a provider's own login on the runner and show its link and code in the web | Integration **sessions**: the runner runs the CLI in a pseudo-terminal, parses the screen into `{url, urlHost, userCode?, inputKind}`, the page shows it, a paste goes back sealed; states end in `done/failed/expired/cancelled/connected` | `apps/runner/src/integrations/session.ts`, `terminal.ts`; web `components/integrations/SignInSession.tsx`; `api/queries/integrations.ts` (`useBeginIntegrationSession`, `useIntegrationRequest`, `useSendSessionInput`, `useCancelIntegrationSession`) |
| Claude sign-in from the web | `claude-code` methods: `setup_token` (main; token saved in the runner's `secrets/claude.json`), `claude_login` (`claude auth login --claudeai` with `CLAUDE_CONFIG_DIR` = a runner-owned folder; **named accounts only**, main refused), `api_key` / `oauth_token` connect (sealed, probed before saving) | `integrations/claude-code.ts`, `integrations/claude-store.ts`, shared `integrations/registry.ts:96-175` |
| Codex sign-in from the web | `codex_login`: `codex login --device-auth` with `CODEX_HOME` = the account's folder; main or named | `integrations/login-runtimes.ts`, `adapters/login-accounts.ts` |
| Secrets never seen by the server | The browser seals with the runner's public key (`lib/runner-seal.ts`, `sealProviderKey`); the server relays ciphertext | `ConnectDialog.tsx`, `api/queries/providers.ts`, runner `direct/store.ts` (`ProviderStore`) |
| Account folders the runner owns | Marker `.aom-runner-owned` (`OWNER_MARKER`), D6 rule: the runner only uses folders it created | `adapters/claude-account-provision.ts`, `docs/design/claude-accounts.md` §0, §2.3 |
| Runner user | `policy.runnerUser.mode`: `dedicated` (`guildwise-runner` user on Linux/macOS, own WSL distro on Windows) or `current` (the installing user) | `apps/runner/src/policy/schema.ts:182` |
| Install of Claude Code for the runner | Terminal installer only: `as_runner npm install -g --prefix "${RUNNER_HOME}/.local" @anthropic-ai/claude-code`; runner PATH starts with `${RUNNER_HOME}/.local/bin` then the bundled Node | `apps/server/src/installer/templates/common.sh:1073`, `:387` |
| Install of Codex | None. Codex is registered only if its binary is found **at start** ("installing either later needs a runner restart") | `adapters/registry.ts:20-60`, `adapters/codex.ts:156` |

So the new work is: detection, a runner-owned sign-in route for the **main** account in both runner-user modes, install,
the Codex API key, and the 2.0 screen with its states.

### 2.2 The runner usually cannot see the user's sign-in

In the 2.0 default (`dedicated`), the runner is another OS user. It cannot (and by G2/G4 should not) read the logged-in
user's home (`~/.claude`, `~/.codex`, or the macOS keychain where Claude Code keeps its login). Only a process that runs as the
logged-in user can detect it: the Guildwise desktop app (A4 in `GW2-04-BUILD-CARDS.md`: "installs and manages the runner",
sits in the tray or menu bar; not in the repository, no card ref yet), or the terminal installer, which runs as that user. The
prototype itself only shows the "Found" card where the app runs (`found = S.os !== 'linux'`). In `current` mode the runner is
the user and can detect directly.

### 2.3 "Use this" cannot be silent

No provider offers a supported way to derive a second sign-in from an existing one without a browser step. The supported
routes are:

- Claude: `claude auth login --claudeai` into a folder of its own (full login, `claude auth status --json` gives email and
  plan), or `claude setup-token` (a year-long token, inference only, no email).
- Codex: `codex login --device-auth` (device code; the page moves on by itself) or `codex login` (localhost callback),
  with `CODEX_HOME` set to the runner's folder; `codex login --with-api-key` reads a key on stdin.

Because the user's browser is already signed in to the provider, "Use this" becomes: start the provider's own login for
the runner, and the provider page asks for one "Authorize" click. This matches fr-13 ("Approve there and come back") and the
spec's own "not verified" note (GW2-01 §9, GW2-03). It meets the card: no terminal, no credential file touched. (The
prototype's `aiUseFound` jumps straight to done; that is a prototype shortcut, not a supported provider route.)

The drawn fr-12 line "The agents get their own copy of this sign-in inside their private space." is used as written; in
substance it is the runner's own sign-in, not a copy of the user's files.

### 2.4 The screens

Drawn (`docs/design/v2/GW2-02-SCREENS.md`): fr-12 (found + list), fr-13 (provider window, waiting), fr-14 (signed in +
capacity), s-05 (AI accounts). The prototype (`GW2-prototype.html`, route `/start/ai`) draws the same three phases
(`idle`, `browser`, `done`) and one more detail: the done card for the API key path shows **"Key ending {last 4}"**
(prototype: "Key ending 9f2c" on fr-14, "API key ending 9f2c" on s-05) in place of the email. The prototype's browser
host for Claude is `claude.ai/oauth/authorize`, for ChatGPT `auth.openai.com/authorize`.

**Not drawn**: install running/failed, sign-in failed/expired/cancelled, the Claude paste step, the API key entry form
(the prototype's "Paste key" jumps straight to done), computer offline, more than one computer. GW2-01 §4 is the
vocabulary table (Computer, private space, ...); the exact words are in GW2-02. The ledger already decided how to handle
undrawn states for 2.0 cards (B4/B6, ledger fcf7c081): build them only from drawn words and patterns, keep every undrawn
word in one words file, mark them pending owner confirmation, and say so in the handoff. This design follows that.

## 3. Options compared

### 3.1 Detection in `dedicated` mode

| Option | Verdict |
| --- | --- |
| A. Runner reads the user's home | Rejected: breaks the private-space rule, fails on 0700/0750 homes and on the macOS keychain. |
| B. A "found sign-ins" hint written by a process running as the user (installer now, the Guildwise app later), read by the runner | **Chosen.** Only non-secret facts (provider, email, plan name, time) cross. The hint is a suggestion: "Use this" always runs a fresh provider login, so a stale hint only shows an offer that ends in the normal sign-in. |
| C. Wait for A4 | Rejected as the only path: A4 has no card; AC1 would not be testable. B gives A4 a ready contract. |

### 3.2 The runner's own Claude sign-in (main account)

| Mode | Route | Why |
| --- | --- | --- |
| `dedicated` | `claude auth login --claudeai`, no `CLAUDE_CONFIG_DIR` override, HOME = runner home: the login lands in the runner user's own `~/.claude` (exactly what the terminal installer's sign-in does today) | Full login: email and plan for fr-14 and GWP-263; usage monitor keeps working |
| `current` | `claude setup-token` (existing `setup_token` method), token saved in the runner's `secrets/claude.json` (authMode `oauth`) | The main `~/.claude` is the user's own here: it must not be logged in or out. A token in the runner's secrets folder is the runner's own location and needs no new account plumbing. Label = the found email when started from "Use this". |

### 3.3 The runner's own Codex sign-in (main account)

| Mode | Route |
| --- | --- |
| `dedicated` | `codex login --device-auth` with `CODEX_HOME` = runner's `~/.codex` (existing main path). |
| `current` | First point the main login at a runner-owned folder: `<runner root>/accounts/codex-main` with the owner marker, saved as `runtimes.codex.loginDir` (already read by `codexMainFolder`). Then the same device login there. The user's `~/.codex` is never opened. |

Both: before the login, write `cli_auth_credentials_store = "file"` into that `CODEX_HOME/config.toml` (RUNNER.md: a login
kept only in the OS keyring is not found), and only into a folder the runner owns.

### 3.4 Install

| Option | Verdict |
| --- | --- |
| Toolchain installer (`toolchain/user-install.ts`, toolchains root) | Rejected: runtime binaries may not live under the toolchains root (bin-lookup rule R2: agents can write there). |
| `npm install -g --prefix <runner home>/.local <pkg>@<pinned>` with the Node the runner runs on, as the runner user | **Chosen.** Same as the terminal installer; `~/.local/bin` is first on the runner PATH; npm checks the registry integrity of the exact pinned version. |
| Restart the runner after a Codex install | Fallback only. Preferred: register the Codex adapter late (see 4.1.4). |

## 4. Design

### 4.1 Runner (`apps/runner`)

#### 4.1.1 Detection: new `src/integrations/ai-found.ts`

```ts
export type FoundProvider = 'claude-code' | 'codex';
export interface FoundSignIn { provider: FoundProvider; label?: string; plan?: string; checkedAt: string; source: 'runner' | 'installer' | 'app' }

/** current mode: run as this user, never read a credential file. */
export async function detectOwnSignIns(exec, bins: { claude?: string; codex?: string }, now): Promise<FoundSignIn[]>
//  claude: `claude auth status --json` with the user's env minus ANTHROPIC_API_KEY / CLAUDE_CODE_OAUTH_TOKEN and with
//          CLAUDE_CONFIG_DIR unset -> loggedIn, email, subscriptionType (plan, when present)
//  codex:  `codex login status` (exit 0 + "Logged in using ChatGPT") -> found; no label (we do not open auth.json)

/** dedicated mode: the hint file `<runner data>/found-sign-ins.json` written by the installer or the app. */
export function readFoundHint(file: string, now): FoundSignIn[]
//  Untrusted input: max 4 KB, max 4 entries, provider from the enum, label/plan <= 120 chars, printable only, entries
//  older than 30 days dropped, any other field ignored. Never a token, path or key.
```

A found entry is shown only when the runner's own sign-in for that provider is not connected (AC1: "no runner sign-in").
In `current` mode a found Claude entry that IS the runner's main `default_login` today (old installs) is still offered:
"Use this" moves the runner to its own token (3.2), which is the point of the card.

Reported with the runtimes: add `found?: FoundSignIn[]` to `RuntimesReportSchema` (or the integrations report, whichever the
builder finds the server already stores per workstation; the field is non-secret, like the account email reported today).

#### 4.1.2 Sign-in for the runner: extend the existing integrations

- `ClaudeCodeIntegration.begin('', 'claude_login')`: today refused for main. Allow it when `runnerUser.mode === 'dedicated'`
  (and the runner's HOME is its passwd home): run `claude auth login --claudeai` with `NO_TOKEN_ENV`, no
  `CLAUDE_CONFIG_DIR`; `finish` checks `claude auth status --json` (same code as `beginAccountLogin`, factor it out). In
  `current` mode main keeps refusing `claude_login` and the screen uses `setup_token`. Add to the shared registry
  (`machineMethods`) and its policy check (`registry.ts:745`, "sign in needs an account key") accordingly.
- `LoginRuntimeIntegration.begin('', 'codex_login')`: in `current` mode, if `runtimes.codex.loginDir` is unset or names
  the user's `~/.codex`, first create the runner-owned folder with `OWNER_MARKER`, save `loginDir`, refresh the registry,
  then start the login there. Never write into a folder without the marker (dedicated mode: the runner's own `~/.codex` is
  its passwd home and is accepted, as today).
- Both: write the `config.toml` store setting (3.3) before the login, only in a runner-owned or runner-home folder.
- Expired and cancelled are the session's own end states (10-minute window in `SignInSession`); nothing new beyond mapping
  them to the failed screen with "Try again" (a new session).

The choice of route lives in one helper so the web does not need to know the mode:

```ts
// src/integrations/ai-connect.ts
export function signInRoute(provider: FoundProvider, mode: 'dedicated' | 'current'):
  { kind: 'claude-code'; method: 'claude_login' | 'setup_token' } | { kind: 'codex'; method: 'codex_login' }
```

Report it with the integration status (`IntegrationStatus.signInMethod?`) so the page starts the right session.

#### 4.1.3 API key

- Claude: existing `connect('', 'api_key', { apiKey })` (sealed, probed, saved in `secrets/claude.json`). No change.
- Codex: new method `api_key` on `LoginRuntimeIntegration.connect` for `codex` only: run
  `codex login --with-api-key` with `CODEX_HOME` = the runner's main folder (same folder rules as 4.1.2) and the key on
  **stdin** (never argv, never env of a long-lived process, never logged; register it with the log redactor as
  `registerCodexLoginSecrets` does). This keeps `authMode: 'login'` working: no config change, the adapter copies
  `auth.json` per session as today.
- "Other providers" in the key dialog opens the existing workstation provider key dialog (`useSetProviderKey`).
- Drawn done label (prototype fr-14 / s-05): "Key ending {last4}". The runner reports `keyEnding` (the last 4 characters
  only, computed on the runner when the key is saved; never more) with the integration status for an `api_key`
  connection. The server passes it through like the account email. If no `keyEnding` is reported (old runner, key set
  outside the app), the card shows the provider name and "Signed in" with no second line. The server no-secret test
  (4.3) still checks the full key, its ciphertext and token-like strings.

#### 4.1.4 Install: new action `integration.install`

```ts
// packages/shared protocol: 'integration.install': { requestId, kind: 'claude-code' | 'codex' }
// runner: src/integrations/runtime-install.ts
export const RUNTIME_PACKAGES = { 'claude-code': '@anthropic-ai/claude-code', codex: '@openai/codex' };
export const RUNTIME_PINS = { 'claude-code': '<exact version>', codex: CODEX_VERIFIED_VERSION };
export async function installRuntime(kind, deps): Promise<{ ok: true; bin: string } | { ok: false; reason: string }>
```

- Command: `<dirname(process.execPath)>/npm install -g --prefix <passwd home>/.local <pkg>@<pin>` as the runner user,
  exact env (PATH = Node bin + `/usr/bin:/bin`, HOME = runner home), timeout 10 min, one at a time (lock).
- Refuse if the prefix is under a forbidden root (`lookupBin` R2/R3 after install must pass for the new binary).
- Progress: request state `running` with `detail` lines "downloading" / "installing" (from npm's exit only; no streaming
  parser needed). Failure reason: one sanitised line (no network, npm missing, disk full, permission, timeout) plus the
  manual command from `provider-accounts.ts:221` for the old way.
- After success: Claude: write `runtimes['claude-code'].bin` = the absolute path when `claude` does not resolve on the
  runner PATH; probe and report. Codex: register the adapter now. Extract `buildCodexAdapter(config, paths, deps)` from
  `buildAdapters` and add `Runner.registerLateRuntime('codex')` that adds it to `this.adapters` and re-reports runtimes. If a
  consumer caches the adapter set at start and this proves unsafe, fall back to `RestartAfterReply` (restart when idle) and
  say so in the request detail.
- `status()` for a missing CLI returns a new `installable: true` flag next to `unavailable`, so the page offers install
  instead of "Install it, then restart the runner".

#### 4.1.5 Installer hint (terminal installer, `apps/server/src/installer/templates/common.sh`)

New step `detect_ai_signins` before the Claude sign-in step, dedicated mode only: as the installing user, if `claude` is on
the user's PATH run `claude auth status --json`, if `codex` is, run `codex login status`; turn the results into the hint
JSON with the bundled Node (`node -e`, reading stdin; never `eval`), and write it as the runner
(`as_runner sh -c 'umask 077; cat > "$1"' _ "${DATA_DIR}/found-sign-ins.json"`). Never fails the install. The Guildwise app
(A4) writes the same file through the same contract later. Nothing else in the installer changes (old way keeps working).

### 4.2 Shared (`packages/shared`)

- `protocol/runner.ts`: `found` on the runtimes (or integrations) report; `integration.install` command and payload;
  `IntegrationStatus.installable?`, `signInMethod?`, `keyEnding?` (4 characters max, validated).
- `integrations/registry.ts`: `claude-code` main may use `claude_login` (policy, see 4.1.2); `codex` gains `api_key`
  (fields: `apiKey`, secret).
- `accounts/provider-accounts.ts`: `AiRuntimesResponse` carries `found` per workstation.

### 4.3 Server (`apps/server`) - relay only

- `routes/integrations.ts`: `POST /workstations/:id/integrations/install` → `integration.install`, same request record and
  polling as `test`/`remove`. Owner-of-workstation check as the other routes.
- `GET /workstations/:id/ai-runtimes`: pass `found` through.
- Nothing new is stored except what the runner already reports (labels, `keyEnding`). The install request record holds
  kind, state, detail; no secret exists on that path.
- Test (new `apps/server/test/ai-connect-relay.test.ts`): drive connect (sealed api key), a session with input, install and
  status through the routes with a fake runner; then scan every table row written and every API response body for the
  plaintext key, the sealed ciphertext of an `api_key`/session input after relay, `sk-ant-`, `sk-` and token-like strings:
  none may appear.

### 4.4 Web (`apps/web`)

New page `src/pages/ai-signin/AiSignIn.tsx` at `/start/ai` (full-page frame with "Save and close", as fr-12/13/14), words in
`src/pages/ai-signin/words.ts`. It uses the existing hooks (`useAiRuntimes`, `useWorkstationIntegrations`,
`useBeginIntegrationSession`, `useIntegrationRequest`, `useSendSessionInput`, `useCancelIntegrationSession`,
`useConnectIntegration` + `sealIntegration`) plus `useInstallRuntime` (new, in `api/queries/integrations.ts`).

State machine (one reducer, tested on its own):

```
idle ──Use this / Sign in──▶ [installing] ──ok──▶ browser(waiting) ──done/connected──▶ done
  ▲                              │fail                 │failed/expired/cancelled
  └──────────Try again───────────┴──── failed ◀────────┘
idle ──Paste key──▶ key dialog ──saved──▶ done
```

- idle (fr-12): "Found on this computer: {Provider}, signed in" card with "{label} · {plan}" and "Use this" when `found`
  has an entry and the runner is not signed in, plus the drawn line under it; then "Or sign in to something else" and the
  four rows (Claude, ChatGPT, Gemini, An API key) with the drawn words; the "See what each plan allows" link (content:
  GWP-263).
- browser (fr-13): "Finish in the {Provider} window", the lead line, the provider host (`urlHost`), the link opened with
  `window.open(url)` from the click that started it (pop-up rules) plus a visible link, "Waiting for {Provider}…" with a
  spinner. Codex: the device code shown. Claude: when the session asks for a code (`awaiting: 'code'`), a paste box (undrawn).
- done (fr-14): "{Provider} is signed in", the lead line, the account card with "Signed in". Second line: "{email} · on
  {computer}" for an account sign-in; "Key ending {keyEnding} · on {computer}" for an API key (drawn in the prototype).
  For the key path the heading names the provider the key is for ("Claude is signed in" / "ChatGPT is signed in"), not
  "An API key". The capacity block ("Room for about N agents at once" and its line) is a slot left for GWP-263; this card
  does not show a number.
- Gemini row: wired to the existing `gemini_login` session (no new runner work); install for Gemini is not in scope.
- More than one computer: a chooser line above the list (undrawn); one computer: none.
- Entry points: Integrations > AI runtime gets an "Add an AI account" button to `/start/ai`; the setup hub (A3) and
  Settings > AI accounts (s-05) link here when they land. Existing AiRuntimeSection, ProviderAccountPanel and SignInSession
  stay as they are (old way).

Undrawn words (go in `words.ts`, pending owner confirmation, as for B4/B6):

| State | Proposed words |
| --- | --- |
| Install running | "Installing {Runtime} on {computer}…" |
| Install failed | "{Runtime} could not be installed on {computer}." / {reason} / "Try again" |
| Sign-in failed | "The {Provider} sign-in did not finish." / {reason} / "Try again" · "Sign in to something else" |
| Expired | "The {Provider} sign-in page expired." / "Try again" |
| Cancelled | "The {Provider} sign-in was cancelled." / "Try again" |
| Claude code paste | "Paste the code {Provider} shows after you approve." / "Continue" |
| Codex device code | "Enter this code on the {Provider} page: {code}" |
| API key dialog | "Paste your API key" / "Anthropic (Claude)" · "OpenAI (ChatGPT, Codex)" · "Other providers" / "The key is sealed in this browser and stored on {computer} only." / "Save key" |
| Offline | "{computer} is offline. Open the Guildwise app on it and try again." |
| Chooser | "Sign in on" {computer} |

`{Runtime}` is "Claude Code" or "Codex"; `{Provider}` is "Claude" or "ChatGPT" (as drawn).

### 4.5 Docs

- `apps/web/src/help/articles/ai-runtimes.md`: "Connect AI from the app" (Use this, sign in, install, API key; where each
  sign-in is stored; the old terminal way).
- `docs/USER-GUIDE.md` AI/runtime section, `docs/RUNNER.md` (found-sign-ins hint file, main sign-in routes per runner-user
  mode, runtime install prefix and pins, `codex login --with-api-key`), `apps/server/src/assistant/pack/topics/ai-runtimes.md`.

## 5. Acceptance criteria → design

| AC | Where |
| --- | --- |
| Found + "Use this" → runner signed in, no terminal | 4.1.1 detection (installer hint / current-mode probe), 4.1.2 route, 4.4 idle → browser → done |
| User's files unchanged; runner's sign-in in its own location | 3.2/3.3 routes never touch the user's folders; detection runs status commands only. Unit test: snapshot content + mtime of a fake user `~/.claude`/`~/.codex` before and after, and assert every spawned login has HOME/CLAUDE_CONFIG_DIR/CODEX_HOME under the runner's own folders |
| No sign-in → provider page, waiting, connected | 4.4 browser state on the existing session |
| Same for Codex | 3.3, 4.1.2 |
| Missing CLI → install → continue; failure → reason + retry | 4.1.4, 4.4 installing/failed |
| API key on the runner only; DB and API free of keys/tokens | 4.1.3 (sealed in browser; only `keyEnding` leaves the runner), 4.3 server test |
| Cancelled/expired → failed state, restart | session end states → failed → "Try again" |
| Screen words | GW2-02 words and the prototype's drawn labels verbatim; undrawn words in `words.ts`, pending owner confirmation |
| Old ways still work | No change to installer sign-in, `accounts login`, SSH keys, hiring; existing tests must pass |
| Docs | 4.5 |

## 6. Tests

- Runner unit (extend `apps/runner/test/provider-login-integrations.test.ts`; new `ai-found.test.ts`,
  `runtime-install.test.ts`): detection present/absent/expired (fake `claude auth status`/`codex login status`), hint file
  validation (oversize, bad provider, extra fields, old), main `claude_login` allowed only in dedicated mode, `setup_token`
  in current mode, codex `loginDir` switch in current mode with marker, `config.toml` written, the user-files snapshot test,
  codex `--with-api-key` key on stdin only, `keyEnding` is exactly the last 4 characters, install success/failure/timeout
  with a fake npm, late Codex registration.
- Server: the relay test in 4.3.
- Web: component tests for idle (found / not found), installing, browser (Claude paste, Codex code), done (account and key),
  failed, expired, cancelled, key dialog, offline; texts asserted against the GW2-02 strings.
- E2E (tester; fake runner): Use this for Claude, Codex via sign-in page, API key, failed install then retry.
- Regression: existing installer, login, SSH key and hiring tests.
- Manual: a clean machine with Claude Code signed in; connect from the app; check the user's files are unchanged.

## 7. Risks

- **CLI wording is unverified** (the existing `claude auth login` and `codex login --device-auth` parsers say so). The
  `finish` checks read files/status, not screen text, which limits the damage. Record real transcripts on the manual test.
- **`codex login --device-auth`** may need device-code sign-in enabled in the ChatGPT account settings (workspace
  accounts). If refused, the failed state says so; note it in the card thread (rare case).
- **Claude paste step**: the printed link usually ends on a page that shows a code to paste; fr-13 says the page "moves on by
  itself". With the browser on the same computer the CLI's localhost callback may finish it alone; otherwise the paste box
  shows. Accepted deviation, noted in words.
- **Late Codex registration** may surprise code that caches the adapter list; restart-when-idle is the fallback.
- **Installer overlap** with GWP-245 (A11, terminal installer): both touch `common.sh`; the step here is one self-contained
  function.
- **Windows**: the user's Claude Code may be on Windows itself, not in the runner's WSL distro; the hint covers only what
  the installer/app can see. Card-thread note, not backlog.
- Size: large (runner + shared + server + web + docs). Already recorded.

## 8. Assumptions about unlanded dependencies (reviewed after GWP-232 landed)

1. **Holds.** `docs/design/v2/GW2-02-SCREENS.md`, `GW2-01-SPEC.md` and `GW2-prototype.html` are byte-identical to the vault
   copies this report was first written from; the fr-12/13/14 and s-05 words quoted here are the repository words.
2. **Revised.** The repository copy draws no install, failed, expired, cancelled, paste or API-key entry state for the AI
   screen. It does draw one API-key detail the first version missed: the done card shows "Key ending {last4}" (fr-14 in
   the prototype; "API key ending 9f2c" on s-05). Added to 4.1.3, 4.2, 4.4 and the tests; everything else in `words.ts`
   stays as proposed.
3. **Holds.** A4 in `GW2-04-BUILD-CARDS.md` is a desktop app that installs and manages the runner and sits in the tray or
   menu bar, i.e. a process of the logged-in user; it still has no card or code. The terminal installer writes the hint
   until it exists. If A4 chooses another channel (for example a local message to the runner), only `readFoundHint` and the
   installer step change.
4. The setup hub (A3) and Settings > AI accounts (s-05 shell, D4) are not built yet; `/start/ai` is reachable from
   Integrations until they link to it. GWP-263 adds the capacity block, the s-05 usage lines and "what each plan allows".
