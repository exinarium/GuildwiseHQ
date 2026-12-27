# GWP-785: the check list after an installation must not call optional things a problem

## Question

UAT on a correct Mac without Docker showed, in the installer check list, the web page and the desktop app:

- "Docker, Needs you, not found (optional)" **and** "Docker, Done";
- "Pinned downloads, Needs you" with a Linux instruction (`apt install`) on a Mac;
- "Repositories, Needs you, 0 found" on a brand-new computer;
- "Connected to the organization" twice.

What has to change so that only real problems are problems, only real actions say "Needs you", and older
runners, servers, installer scripts and desktop apps keep working together?

## Findings

### Where the wrong lines come from

| Symptom | Cause (file:line on the base commit) |
|---|---|
| Every legacy warning becomes "Needs you" | `apps/runner/src/doctor/types.ts:19` `stateOfLegacy`: `'warn'` maps to `needs_you`, whatever the line means. |
| Two Docker lines | `apps/runner/src/doctor/legacy.ts:216-223` prints `docker-cli` (title "Docker", `warn`, "not found (optional)") and `legacy.ts:244-263` prints `docker-daemon` (title "Docker", `ok`, "none for this runner"). `docker-server-stack` (`legacy.ts:312`) is a third record titled "Docker". |
| Linux instruction on a Mac | `legacy.ts:231`: the gpg detail is one fixed string, `apt install gnupg gpgv / brew install gnupg`, for every OS. |
| Repositories "Needs you" | `legacy.ts:338-344`: zero repositories is `warn`. |
| "Connected to the organization" twice | `legacy.ts:148` (`server-connection`, from the running runner's status file) and `legacy.ts:363-373` (`server-health`, an HTTP GET of `/api/health`) both use that title. `server-connection` also says `warn` (so "Needs you") in the first five minutes after start, which is exactly when the installer runs the checks (`apps/runner/src/health/connection.ts:47`). |

Other legacy `warn` lines that become "Needs you" without anything the person can press: `claude-cli` not found
("only needed for the claude-code runtime"), `yt-dlp` not installed ("optional"), `handoff-check` "not bridged: no
network namespace for checks on this platform" (every macOS runner with test services), `sandbox` `unsandboxed`
(the owner's own `allowUnsandboxed` setting), Docker `shared`/`host` (accepted at install), `merge-check` not
answering, `sealing-key` unreadable, `devops-box` without the userns fix, `test-service` not opened/not answering,
`test-service-shm` too small, socat missing.

### Who reads the states (and what an unknown state does to them today)

| Reader | Where | Unknown state today |
|---|---|---|
| Server, `preflight.report` | `apps/server/src/runner-gateway/gateway.ts:120` parses every frame with `RunnerToServerSchema`; `PreflightReportMsgSchema` (`packages/shared/src/protocol/runner.ts:2385`) uses the closed enum | **The whole report is rejected** ("invalid runner message"); Settings keeps the old list or shows "Checking…" forever. |
| Server, stored list | `apps/server/src/commands/preflight.ts:34`, `apps/server/src/queries/org-health.ts:67` (`PreflightCheckSchema.safeParse` per record) | The record is dropped silently. |
| Terminal installer | `apps/server/src/installer/templates/common.sh:1885-1925` (`run_checks`) | `*)` branch: **any unknown state is "failed"**, sets `DOCTOR_FAILED`, the summary says "some checks failed". |
| Installer progress route | `apps/server/src/routes/installer.ts:275` (`InstallerProgressRequestSchema`, `InstallerCheckStateSchema` closed enum) | 400; the line never reaches the install page. |
| Web install page | `apps/web/src/components/setup/ComputerChecklist.tsx` (`CHECK_STATE_WORDS: Record<InstallerCheckState,…>`) | Compile-time record; no runtime fallback. |
| Web Settings health | `apps/web/src/components/health/lines.ts:101` (`toneOf`), `:214`, `:259`, `:347` (`r.state !== 'ok'` means a problem), `packages/shared/src/preflight/sections.ts:60` (`RANK`) | Anything not `ok` is a problem line; `RANK[unknown]` is `undefined`. |
| Web Settings > Computers | `apps/web/src/pages/settings/SettingsComputers.tsx:126` | Prints the raw state. |
| Desktop app | `apps/desktop/src/core/app-api-client.ts:109` parses `GET /app/v1/checks` with `AppChecksSchema` (closed enum) | **The whole checks screen fails** (zod throws). |
| Desktop steps | `apps/desktop/src/core/setup-steps.ts:64` (`ORDER`), `:154` (`connected` only when every step is `ok`), `fix-plan.ts:15` (`canFix`) | — |

The home page "N things need you" count (`apps/web/src/components/home/format.ts`, `sections.tsx`) counts Desk items,
not doctor records: it is not affected.

So an additive enum value is **not** enough for R7: an older server, an older installer script and an older desktop
app would each break (reject, "failed", crash). The new states must only be sent to readers that said they know them.

## Options

### A. Where the new state lives

1. **Only in the installer and app layers** (map in the runner's `--lines` output and in the UIs). Rejected: the
   server's Settings health list and the desktop app read the same records; three different mappings would drift and
   the web health page would still show Docker off as a problem.
2. **In `PREFLIGHT_STATES` (the one shared contract), sent only to readers that announce they know it, with a lenient
   parse for any future unknown state.** Recommended. One vocabulary everywhere; each channel has a cheap, existing
   negotiation point (see below).

### B. What a legacy `warn` without a fix becomes

1. Keep it `needs_you`. Breaks R6: there is nothing to press for "merge-check service does not answer".
2. Make it `failed`. Escalates: it sets the doctor's exit code and makes the installer say "some checks failed"
   (forbidden: do not make problems worse, and the installer must not fail on them).
3. Make it `optional`. Hides real problems (an unreadable sealing key is not "Off").
4. **Add a second new state `warning`: a real problem the person should look at, with no one-click fix.**
   Recommended. It is what R1 already names ("separate from ok, warning, needs-you and failed"), and with the same
   negotiation older readers get exactly today's behaviour (`needs_you`), so nothing is reduced for them.

### C. Wording of the new state

The owner fixed "Docker, Off". One word for the state keeps the four UIs and the installer simple: **"Off"**. The
detail carries the sentence ("No projects yet: …", "gpg is not installed: …"). A per-record label field was
considered and rejected: it would need a seventh `--lines` column, which older installer scripts read into the detail.

## Recommendation (design)

### 1. Shared contract (`packages/shared`)

`packages/shared/src/preflight/index.ts`:

```ts
/** v1 states: what every runner, server, installer and app has always known. */
export const PREFLIGHT_STATES_V1 = ['ok', 'running', 'needs_you', 'failed', 'waiting'] as const;
/**
 * `optional`: switched off, not installed, not available here or nothing yet (Docker off, no projects yet): never a
 * problem, never counted. `warning`: a real problem with no one-click fix: shown, never "Needs you", never fails.
 */
export const PREFLIGHT_STATES = [...PREFLIGHT_STATES_V1, 'optional', 'warning'] as const;
export const PreflightStateSchema = z.enum(PREFLIGHT_STATES);

/** A state from a newer runner that this build does not know reads as `optional` (shown, never a problem). */
export const PreflightStateReadSchema = z.preprocess(
  (v) => (typeof v === 'string' && !(PREFLIGHT_STATES as readonly string[]).includes(v) ? 'optional' : v),
  PreflightStateSchema,
);
// PreflightCheckSchema.state uses PreflightStateReadSchema.

/** For a reader that only knows v1: optional reads as ok, warning as needs_you (exactly what they showed before). */
export function v1StateOf(s: PreflightState): PreflightStateV1 { … }
export function v1Report(r: PreflightReport): PreflightReport { … } // maps every record

/** Problem rules, one place: */
export const isQuietState = (s: PreflightState) => s === 'ok' || s === 'optional';   // no attention at all
export const isNeedsYouState = (s: PreflightState) => s === 'needs_you';
```

- `sections.ts` `RANK`: `{ ok: 0, optional: 0, running: 1, waiting: 1, warning: 2, needs_you: 3, failed: 4 }`;
  `worstState` never returns `optional` when an `ok` is there (ties go to the first seen; `optional` and `ok` are both
  "nothing to do").
- `packages/shared/src/api/installer.ts`: `InstallerCheckStateSchema` gets the two states through `PREFLIGHT_STATES`
  and the same lenient read (unknown → `optional`) for `InstallerCheckReportSchema` and `InstallerCheckSchema`.
- `packages/shared/src/protocol/runner.ts`: `export const PREFLIGHT_STATES_FEATURE = 'preflight-states:2';`
  (announced in `welcome.features` by a server that stores `optional` and `warning`).
- `packages/shared/src/preflight/fixes.ts`: add `PREFLIGHT_FIX_HINTS: Record<PreflightFixId, string>`, the one
  sentence/command per manual fix (move the strings from `common.sh` `fix_hint`, e.g. `sign-in-ai` →
  "run guildwise-runner connect ai --terminal") and `fixCommandOf(fixId, platform)`: runner fix →
  `guildwise-runner fix <id>`, admin fix → `sudo guildwise-admin fix <id>`, manual → the hint. Move the web's target
  table (`apps/web/src/components/health/lines.ts:46` `fixFor`) paths into shared as `PREFLIGHT_FIX_WEB_PATH` so the
  desktop app can open the same page.
- Do **not** bump `PREFLIGHT_REPORT_VERSION` (older servers check `z.literal(1)` and would drop the report).
- No check id or fix id is renamed or removed. `docker-cli` stays in `PREFLIGHT_CHECK_IDS` (still used on native
  Windows).

### 2. Negotiation (R7): send the new states only to readers that know them

| Channel | Signal | Without the signal |
|---|---|---|
| Runner → server `preflight.report` | Server adds `PREFLIGHT_STATES_FEATURE` to `welcome.features` (`apps/server/src/runner-gateway/handlers.ts` ~1597). Runner: `send: (r) => client.send('preflight.report', serverFeatures.has(F) ? r : v1Report(r))` (`apps/runner/src/runner.ts:1076`). | `v1Report`: old server parses as before. |
| Desktop app → runner app API | New desktop calls `GET /app/v1/checks?states=2` (`app-api-client.ts:109`). Runner `app-api/server.ts:166` returns the full report only when `url.searchParams.get('states') === '2'`. An older runner ignores the query (it matches `url.pathname`). | `v1Report`: old desktop parses as before. |
| Installer script → `doctor --lines` / `--json` | New CLI option `--states <n>` on `doctor` (`apps/runner/src/cli.ts:2055`); `--states 2` prints all states. The new `common.sh` detects it like `lines_supported` (`runner doctor --help` contains `--states`) and passes it to both `doctor --lines` calls. | v1 states: an old script never sees `optional`/`warning`, so its `*)` → failed branch cannot fire. |
| Old runner → new server / new installer / new desktop | — | They only ever send v1 states; nothing changes. |
| Future unknown state → new reader | `PreflightStateReadSchema` | Reads as `optional` (shown, never a problem). |

Unit-test the matrix (see Tests).

### 3. Runner doctor (`apps/runner/src/doctor`)

`types.ts`:
- `LegacyOk` becomes `boolean | 'warn' | 'off'` and `TextLine` gets an optional `state?: PreflightState` so a line
  can say exactly what it is. `prefixOf('off')` = `'off '`; a `warning` line still prints `warn`, `needs_you` prints
  `warn` (text unchanged for them).
- `stateOfLegacy(ok, fixId?)`: `true` → `ok`; `false` → `failed`; `'off'` → `optional`; `'warn'` **with** a fix id →
  `needs_you`; `'warn'` **without** a fix id → `warning`. This one rule makes R6 hold for every legacy line by
  construction: a legacy "Needs you" always carries a fix.
- `legacyOkOf`: `optional` → `'off'`; `warning`/`needs_you`/`waiting`/`running` → `'warn'`; `failed` → `false`.
- `line()` in `legacy.ts` passes its `fixId` to `stateOfLegacy`; it accepts an explicit `PreflightState` override for
  the few lines below that are `waiting`.

`legacy.ts`, line by line:

| Record | New behaviour |
|---|---|
| `server-connection` (title **"Connected to the organization"**) | Always one record when a config was read. Runner running and connected → `ok` "Connected." Not connected < 5 min → `waiting` (was `warn`). ≥ 5 min → `failed` (unchanged). Runner not running (status file missing/dead pid) → `waiting` "The runner is not running, so it is not connected now." (was: no line). No config → `waiting` "Not paired with an organization yet." Text name stays `server connection`. |
| `server-health` (title **"Server reachable"**, text name `server reachable`) | Same probe; `ok` "<url> answers (HTTP 200)", `failed` otherwise (unchanged state). No config → one `waiting` record "Not paired with an organization yet." so both lines appear exactly once in every state. |
| Docker on Linux/macOS: one record `docker-daemon`, title **"Docker"** | The `docker --version` probe moves into this block; no `docker-cli` record on non-Windows. Policy `none` → `optional`, detail "Off: this runner does not use Docker." plus " (<version> is installed on this computer.)" when the CLI answers. Rootless running → `ok` (detail as today + CLI version). Rootless not running → `needs_you`, `set-up-docker` (unchanged). Policy uses Docker but no CLI → `needs_you`, `set-up-docker`. `shared`/`host` → `warning` (accepted risk, no fix). |
| Docker on Windows: one record `docker-cli`, title "Docker" | Found → `ok`; not found → `optional` "Off: Docker is not installed." |
| `docker-server-stack` | Title "Guildwise server on Docker" (it is not a second Docker line); state `warning`. |
| `pinned-fetch` | gpg found → `ok`. Missing → `optional`, detail from `gpgHint(platform, osRelease)`: "gpg is not installed: pinned downloads signed with OpenPGP (aom fetch-pinned) are refused; minisign-signed downloads still work. To turn it on: …" with **only** `brew install gnupg` (darwin), `sudo apt install gnupg gpgv` (Debian/Ubuntu/WSL, from `ID`/`ID_LIKE`), `sudo dnf install gnupg2` (Fedora/RHEL), "install gnupg with your package manager" (other Linux), `winget install GnuPG.GnuPG` (win32). Add `osRelease(): string \| null` to `LegacyProbes` (real one: the existing `readOsRelease` in `apps/runner/src/app-api/link.ts`). |
| `repos` | > 0 → `ok` "N found under M root(s)" (unchanged). 0 → `optional` "No projects yet: repositories are cloned here when this computer works on a project." |
| `claude-cli` not found | `optional` "Not installed (only needed for Claude Code)". The real action stays on `ai-runtime-sign-in` (`install-ai-runtime`/`sign-in-ai`, `needs_you`). |
| `yt-dlp` not installed | `optional` with its `install-yt-dlp` fix kept (offered, not counted). Does not run / too old: `needs_you` with the fix (unchanged). `yt-dlp-unused` → `optional`. |
| `handoff-check` "no network namespace for checks on this platform" | `optional` (not available on macOS/Windows). "not checked now" / "not answering now" → `waiting`. Refused by the runner/proxy and socat missing → `warning`. |
| `sandbox` `unsandboxed` | `warning` (the owner's own `allowUnsandboxed`; never hidden). |
| `devops-box`, `merge-check`, `sealing-key`, `test-service`, `test-service-shm` warnings | With a fix id → `needs_you` (as today); without → `warning`. |
| `sandbox-windows-steps`, `pdf-renderer` | Unchanged (`needs_you` with `install-wsl2` / `install-pdf-renderer`). |

`run.ts`:
- `renderText`: for every `needs_you` record print one more line under it,
  `      to fix: <fixCommandOf(fixId, platform)>` (R6 for the CLI doctor). Pass the `FixPlatform` in (the caller has it).
- `exitCodeOf` unchanged (only `failed`).
- `renderLines`/`renderJson`/`buildReport` take `states: 1 | 2`; with 1 apply `v1Report` after `buildReport`.
- Invariant (assert in tests, not at run time): no record is `needs_you` without a `fixId` known to
  `PREFLIGHT_FIXES`. The new checks in `checks/*.ts` already satisfy it (ai-sign-in, passkey, git-host, disk,
  virtualization all pass a fix id with `needs_you`); keep it that way.

### 4. Terminal installer (`apps/server/src/installer/templates/common.sh`)

- `states_supported()` like `lines_supported`; `run_checks` uses `runner doctor --lines ${STATES_ARG}` in both calls.
- New `case` arm before `*)`: `optional)` → `say "${title} … off: ${detail}"`, `report_check … optional …`, never
  sets `ok=1`, no fix question (an optional line with a fix id gets no prompt during install).
  `warning)` → `say "${title} … warning: ${detail}"`, reported, never sets `ok=1`, and is added to `WARNINGS` so the
  summary's "A few things to look at later" lists it.
- `state_word`: `optional` → `off`, `warning` → `warning`.
- `fix_hint`: the cases come from `PREFLIGHT_FIX_HINTS` (keep them literal in bash; a test compares them). Default
  stays for Windows-only ids.
- The `*)` arm keeps treating truly unknown states as failed only for v1 runners; with `--states 2` an unknown state
  cannot come (the runner sends only `PREFLIGHT_STATES`). Note for the builder: siblings GWP-784 and GWP-796/797 also
  edit `common.sh` and `render.ts`; keep this change inside `run_checks`, `state_word`, `fix_hint` and one new
  `states_supported` function so a merge is mechanical. The BA sets the merge order.

### 5. Server

- `handlers.ts` welcome: add `PREFLIGHT_STATES_FEATURE` to `features`.
- `preflight.ts`, `org-health.ts`, `installer.ts` (`installerChecks`) need no logic change: they read through the
  shared schemas, which now accept the two states and read unknown ones as `optional`.

### 6. Web (`apps/web`)

- `components/setup/ComputerChecklist.tsx`: `CHECK_STATE_WORDS.optional = 'Off'`, `warning = 'Warning'`; icon:
  `optional` → muted `CircleMinus` (no danger colour), `warning` → `CircleAlert` in the warning colour. Detail is shown
  for `optional` too (it carries "No projects yet …").
- `components/health/lines.ts`: replace every `r.state !== 'ok'` problem test with `!isQuietState(r.state)`
  (`:214`, `:259`, `:347`; the sandbox test at `:154` and `okKey` at `:346` stay `=== 'ok'`); `toneOf` (`:101`):
  `optional` → `ok`, `warning` → `waiting`; the AI/code "Not signed in/Not connected" words stay keyed on `needs_you`. Every `needs_you` line keeps
  its `recordFix` button (exists).
- `pages/settings/SettingsComputers.tsx:126`: show `Off` for `optional`, `warning` as "warning".

### 7. Desktop app (`apps/desktop`)

- `core/app-api-client.ts`: `checks()` calls `checks?states=2`.
- `core/setup-steps.ts`: `LineState` adds `optional` and `warning`; `STATE_LABELS.optional = 'off'`,
  `warning = 'warning'`; `ORDER = ['failed','needs_you','warning','running','not_checked','waiting','ok','optional']`
  with `worst` treating `optional` as `ok` (an all-optional step is `ok`); `bad` and `moreOpen` and `connected` use
  `isQuietState`. `connected` stays false on `warning` (same as today's `needs_you` for those lines).
- `core/fix-plan.ts` `canFix`: also `optional` with an available fix (e.g. yt-dlp "Install"), but `fixAll` counts only
  `failed`/`needs_you` lines.
- `renderer/App.tsx` `ICON`: `optional` → `–`, `warning` → `!`.
- R6: a `needs_you` line whose fix is `manual` (sign-in-ai, install-ai-runtime, connect-code-hosting, add-ssh-key,
  trust-approval-passkey, free-disk-space) has no button today. Add a `button: 'open'` that opens
  `<server>${PREFLIGHT_FIX_WEB_PATH[fixId]}` in the browser (the pairing's server URL; the passkey line keeps its own
  `create-passkey` flow). The builder checks which bridge call opens a URL (main process `shell.openExternal`).

## Risks

- **Compat regressions** are the main risk: a missed channel means an old reader sees `optional` and either drops the
  report (server), fails the install (script) or crashes (desktop). The negotiation table above lists every channel;
  each needs a test.
- `worstState` / `RANK` is used for Settings tone: `optional` must never outrank `ok`.
- Text output changes (`off ` prefix, new titles, extra "to fix" lines, one Docker line) are intended; the golden
  tests are rewritten, not patched around. No program parses the human text except the installer's fallback for
  runners without `--lines` (older runners only), which is unaffected.
- Sibling installer cards (GWP-784, GWP-796, GWP-797) edit `common.sh`/`render.ts`; GWP-797 adds "Off/Skipped" for
  installer **steps** (`InstallerStepStatusSchema`), a different schema; keep the word "Off" consistent.
- Size: shared + runner + server + web + desktop + installer script; well over 200 changed lines.

## Acceptance criteria → design

| AC | Design |
|---|---|
| 1. Separate state, not counted anywhere | `optional` in `PREFLIGHT_STATES`; `isQuietState` in web health lines, `RANK`, desktop `worst`/`bad`/`moreOpen`/`fixAll`/`connected`, installer `run_checks` (never sets `ok=1`, no `DOCTOR_FAILED`), `exitCodeOf` unchanged. |
| 2. One "Docker, Off" line | Docker block merged into one `docker-daemon` record (one `docker-cli` on Windows); `docker-server-stack` retitled. |
| 3. No repositories = "No projects yet", optional | `repos` → `optional`, new sentence. |
| 4. gpg: own-OS instruction + what does not work | `gpgHint(platform, osRelease)`; `optional`. |
| 5. Two clear lines, once each | `server-connection` "Connected to the organization", `server-health` "Server reachable"; both always present once (waiting when not paired / runner not running). |
| 6. Needs you = real action with a working button/command | `stateOfLegacy`: `warn` without fix → `warning`; invariant test "every `needs_you` has a known fix id"; CLI `to fix:` line; installer `fix_hint` from shared hints; web `recordFix` (exists); desktop Fix (runner/admin) or Open (manual) or passkey flow. |
| 7. Old/new runners, servers, clients | Negotiation table (welcome feature, `?states=2`, `--states 2`), `v1Report`, lenient read of unknown states. |
| 8. Tests | Below. |

## Tests (builder)

Runner (`apps/runner/test`, stubs in `doctor-stub.ts`):
1. `doctor-lines.test.ts` (or a new `doctor-states.test.ts`): `stateOfLegacy`/`legacyOkOf` table; Docker policy
   `none` with and without CLI → exactly one record titled "Docker", state `optional`, no `ok` Docker record;
   rootless running → one `ok` Docker record; zero repos → `optional` with "No projects yet"; `server-connection` and
   `server-health` exactly once each with distinct titles in connected / runner-not-running / unreachable / no-config.
2. gpg missing with `platform` darwin, linux (Ubuntu os-release), linux (Fedora), win32: each detail contains only
   its own command (assert the others are absent) and names `aom fetch-pinned`.
3. Invariant: over all stubbed computers in the golden file, every `needs_you` record has a `fixId` in
   `PREFLIGHT_FIXES`, and every `fixId` has a `PREFLIGHT_FIX_HINTS`/`fixCommandOf` entry.
4. `doctor-golden.test.ts`: add "a clean Mac without Docker and with no repositories" (darwin, policy `none`, docker
   exec undefined, `pgpFound` false, `scanAllRepos` → []): no `needs_you`, exit 0; one `off   docker:` line. Rewrite
   the existing goldens for the new titles/lines.
5. `renderLines(..., states: 1)` maps `optional` → `ok`, `warning` → `needs_you`; `states: 2` keeps them. CLI
   `doctor --help` lists `--states`.
6. `doctor-reporter.test.ts` / runner wiring: report sent as v1 without the welcome feature, full with it.
7. App API (`apps/runner/test` app-api tests): `GET checks` → v1; `GET checks?states=2` → full.

Shared (`packages/shared/test`):
8. `PreflightCheckSchema`/`InstallerCheckReportSchema` accept `optional`/`warning`; a v1 payload parses unchanged; an
   unknown state (`"later"`) parses as `optional`; `v1Report` output parses with a copy of the **v1** enum (simulates
   an old reader). `worstState(['ok','optional'])` is not a problem state.

Server (`apps/server/test`):
9. `installer-run-checks.test.ts`: with a fake runner printing `optional`/`warning` under `--states 2`, the script
   says "off"/"warning", does not set `DOCTOR_FAILED`, summary "is ready"; with a fake runner without `--states` the
   script does not pass it. A fake old runner never prints the new states. Hint strings equal `PREFLIGHT_FIX_HINTS`.
10. `org-health.test.ts` / preflight apply: an old-runner report (v1 states only) stores and reads as before; a report
    with `optional` stores it; welcome carries `preflight-states:2`.

Web (`apps/web/src/test`):
11. `computer-checklist.test.tsx`: `optional` renders "Off" with no danger class; `warning` renders "Warning".
12. `settings-health.test.tsx`: a computer whose only non-ok records are `optional` gives no problem line and "All
    tools … installed"; a `needs_you` record still renders its fix button.

Desktop (`apps/desktop/test/core.test.ts`):
13. `setupView`: an all-`optional` step is `ok`, `connected` true, `fixAll` false; a manual `needs_you` line gets
    `button: 'open'`; the client requests `checks?states=2`.

Manual/UAT (tester, not the builder): fresh macOS without Docker: terminal installer, web install page and Settings,
desktop checks screen; AI sign-in and passkey buttons/commands work.

## Out of scope / follow-ups

- Reclassifying each remaining `warning` line into a real one-click fix (e.g. a fix for "merge-check service does not
  answer") is future work per check.
