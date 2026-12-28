# GWP-797: Add workstation wizard shows the step the installer is really at, and Off/Skipped

Part 2 of 2 (the browser) of owner card 197. Part 1 is GWP-796 (the Linux and Mac installer: new order, waits with time limits and a skip key, new step states). This design was first written before GWP-796 landed and was then checked against the landed code. See "Review after GWP-796 landed" at the end. The design text below already includes the changes from that review.

## Question

While the terminal step "Connect your code" waited for GitHub, the browser showed "Health checks" as busy. How should the "Add a workstation" wizard show the step the installer is really at? It must use only the step states the installer reports (started, waiting, done, skipped, failed, off), show Off and Skipped, follow the installer's order, and still work with installers that do not send the new states.

## Findings (code on `development`, GWP-796 included)

### Why "Health checks" is busy after pairing

`apps/web/src/components/workstations/AddWorkstationWizard.tsx`:

- `const STAGES = ['started', 'paired', 'checks', 'done']` is a fixed list of four milestones.
- `stagesDone(status)` maps only the overall `status.state` to a count: `paired`/`checking` → 2, `running` → 1 or 2.
- In `Progress`, the row at index `complete` gets the spinner (`current = i === complete && ...`). After pairing, `complete === 2`, so the `checks` row ("Health checks") spins until the run ends. It spins whatever the terminal is doing: AI sign-in, Connect your code, or the safety question.
- `status.steps` (the per-step reports) feeds only the "Installer log" disclosure and `lastFail`. The step the installer is at is never used to pick the highlighted row.

### What the installer reports (after GWP-796)

`apps/server/src/installer/templates/common.sh`:

- `step "<name>"` prints `[n/N] <name>`, sets `CURRENT_STEP` and reports `{step: <name>, status: 'start'}`.
- `step_ok`/`step_warn` report `ok`/`warn` on `CURRENT_STEP`. Many steps end with no report at all; the next `step` call is the only sign that they finished.
- Waits (new in GWP-796):
  - `wait_line` (used by `wait_until` and `wait_program`) and `wait_required` report `waiting` on `CURRENT_STEP`. `detail` is only **what** it waits for (for example "the runner to connect to …", "Docker Desktop to start"), and `limitSeconds` carries the limit. The skip key is not in the report. `wait_required` (old runner, Mac Command Line Tools) cannot be skipped; the report does not say which kind of wait it is.
  - `connect_step` (Sign in to your AI, Connect your code) reports `waiting` on `CURRENT_STEP` with `detail` "GitHub's sign-in code, then your approval in a browser" (or the AI equivalent). With a current runner it sends **no** `limitSeconds`, because the runner prints the limits itself. With an older runner it sends `limitSeconds: 180`.
  - When a wait ends well, **nothing is reported**: `wait_until` and `wait_required` return 0 silently, and the step carries on. A skip or time-out with no "later" text (for example `wait_until_connected`) reports nothing either.
  - `step_skipped` reports `skipped` on `CURRENT_STEP`. `step_off` reports `off` on `CURRENT_STEP`. `connect_step` also reports `ok` (signed in), `skipped` (S, time limit, GitHub did not answer) or `fail` ("not signed in"), all on `CURRENT_STEP`.
  - `GUILDWISE_SKIP_CLAUDE=1` / `GUILDWISE_SKIP_GITHUB=1` report `off` on `CURRENT_STEP`.
- Docker:
  - Linux: `apply_root_choices` runs inside "Setting local permissions". It reports `{step: 'Docker', status: 'off', detail: '--docker none' | 'chosen in setup'}` (no `start` for "Docker"), or `Docker` `ok` `host|shared`.
  - Mac: the step "Checking Docker" reports `off` "--docker none" through `step_off`. The same `Docker` `off` report then follows inside "Setting local permissions". With `--docker none` a Mac run therefore shows two Off rows: "Checking Docker" and "Docker".
- "Preparing your projects" reports `skipped` under its own name when its wait is skipped or times out.
- Sub-reports use other names: `Paired` ok, `Pairing` info, `Connected` ok, `Service` ok, `Code folders` ok, `Runner` info, `app-link`, `doctor:<name>`, `check:<id>` (status `info`; `installerStatus` moves these into `checks`).
- Meta reports: `installer` start `<os>` (`linux`/`macos`) at the start of a run, and `summary` done `success|failed: …|finished with failed checks` at the end.
- `die` reports `fail` on the current step, then `summary` done `failed: …`.
- Order (Linux, `linux.sh` main): Checking this computer → Looking for an older runner → Administrator rights (once) → Installing the baseline → Installing Node 22 → Downloading the runner → Runner user → Installing the runner → Installing Claude Code → **Pairing with `<app>`** → Choosing your code folder → **Setting local permissions** (the safety choice) → Installing GitHub's sign-in tool → Installing the PDF renderer → **Sign in to your AI** → **Connect your code** → Starting the runner and checking everything (doctor/check lines) → Preparing your projects.
- Mac is the same, but it starts with Checking this Mac, Looking for an older runner, Administrator rights (once), Xcode Command Line Tools, Homebrew, Installing Node 22 and git and Checking Docker, and then goes on from Downloading the runner.
- The safety choice is the step "Setting local permissions". One step, "Choosing your code folder", sits between pairing and the safety choice. The safety choice still comes before both sign-ins.

`windows.ps1` was not changed by GWP-796. It reports `installer` start `windows` and then `start`/`ok`/`warn`/`fail` per `Start-Step`. Inside WSL it runs the Linux script with the same session token. That inner script reports its own `installer` start `linux` and its own steps into the same session.

### Shared model and server

- `packages/shared/src/api/installer.ts`: GWP-796 changed `InstallerStepStatusSchema` to `start|ok|warn|fail|info|done|needs_you|waiting|skipped|off`. It also added `limitSeconds` (optional, a whole number from 1 to 86400) to `InstallerProgressRequestSchema` and to `InstallerStepSchema`.
- `apps/server/src/commands/installer.ts`:
  - `appendInstallerStep` stores the status and, for `waiting` only, `limitSeconds`.
  - `installerStatus` returns `limitSeconds` when it is set.
  - Other statuses pass through unchanged.
  - Tests for this already exist (GWP-796): `apps/server/test/installer.test.ts` ("stores waiting (with its time limit), skipped and off; the limit only with waiting") and `packages/shared/test/installer-progress.test.ts`.
- The web parses the response with `InstallerStatusSchema` (`useInstallerStatus`, `apps/web/src/api/queries/workstations.ts`). No change is needed there.
- Other readers of the steps:
  - `officeView` (OfficeSetup.tsx)
  - `DesktopSetupNotice`
  - `setup-checklist.ts`
  - the desktop app's own `/desktop/progress` (`DesktopProgressRequestSchema`, `needs_you|info`)

  None of them is affected.

### Tests that pin the current DOM

- Unit: `apps/web/src/test/add-workstation.test.tsx` uses `stage-paired` (text "Paired as Desk"), `stage-checks`/`stage-done` `data-done` after success, and `install-progress[data-state]`.
- E2E (testers own these; builders must not edit them):
  - `e2e/tests/installer.spec.ts`: `stage-paired` text, `install-progress[data-state]`, `doctor-*`, `install-success`.
  - `e2e/video/workstations.spec.ts`: `stage-started` text "Waiting for you to run the command".
  - `e2e/tests/office-only.spec.ts`: `data-state`.

  The design keeps all of these test ids and texts, so no E2E spec needs to change.

## Options

**A. Keep the four milestones and only fix which one spins.** Small, but it does not meet AC 2 (no waiting message), AC 4/5 (no Off/Skipped per step) or AC 6 (no step order).

**B. A fixed list of every installer step in the web app** (per OS, in the new order), merged with the reports. It shows what is coming. But it duplicates the bash step list in TypeScript, which drifts. The list also changes with flags (app mode, legacy, office) and OS. An older installer would then show steps it never reports, which works against AC 7. Rejected.

**C. (Recommended) The installer's own reported steps as the step list, plus the four milestones as a summary.**
- The list is built from the reports of the current run, in the order they arrived, so it follows the installer's order by construction.
- A row is busy only if the installer reported it started (or waiting) and nothing later replaced it.
- The milestones keep their test ids and texts, but no milestone ever spins for a step the installer has not reached.
- It works unchanged for Windows and for older scripts that send only `start`/`ok`/`warn`/`fail`.

## Recommendation and design (option C)

### 1. New pure module `apps/web/src/lib/installer-progress.ts`

This module sits next to `installer-guide.ts` and has no React in it, so it can be tested on its own.

```ts
import type { InstallerStatus, InstallerStepStatus } from '@aom/shared';

export type StepRowState = 'busy' | 'waiting' | 'done' | 'warn' | 'failed' | 'skipped' | 'off';
export interface StepRow {
  name: string;
  state: StepRowState;
  detail: string;
  at: string;
  limitSeconds?: number;           // only on a waiting row, when the installer sent it
}
export interface InstallerView {
  rows: StepRow[];                 // the current run's steps, installer order
  current: StepRow | null;         // the one busy/waiting row, if any
  checks: 'pending' | 'current' | 'done';   // the "Health checks" milestone
}

/** How each reported status reads. Exhaustive: a new status must be mapped here (compile error otherwise). */
const KIND = {
  start: 'open', info: 'open', waiting: 'wait', needs_you: 'wait',
  ok: 'done', done: 'done', warn: 'warn', fail: 'failed', skipped: 'skipped', off: 'off',
} as const satisfies Record<InstallerStepStatus, 'open' | 'wait' | 'done' | 'warn' | 'failed' | 'skipped' | 'off'>;

/** Statuses that make a row: a step the installer started, waits in, skipped or switched off. */
const MAKES_ROW = new Set<InstallerStepStatus>(['start', 'waiting', 'skipped', 'off']);
const META = new Set(['installer', 'summary']);

export function installerView(status: InstallerStatus | undefined): InstallerView
```

Rules (in this order):

1. **Current run.** Take `status.steps` after the last entry with `step === 'installer' && status === 'start' && detail === status.os`. If there is none, take all of them.
   - A re-run of the same command starts a fresh list.
   - The Linux run inside WSL (`detail 'linux'` in a `windows` session) does not cut away the Windows steps.
2. **Rows.** Walk the run in order and skip `installer`/`summary`.
   - An entry whose `step` already has a row updates that row's last status, detail, `at` and `limitSeconds`.
   - An entry with a new name makes a row only if its status is in `MAKES_ROW`. Sub-reports (`Paired` ok, `Code folders` ok, `Connected` ok, `Docker` ok, `Pairing` info, `linux-feature` needs_you, `office*`) never make rows. They stay in the log and in `officeView`.
   - `Docker` `off` (Linux and Mac, reported without a `start`) does make its own row. That row is intended.
3. **Open rows.** A row is open when its last status is `open` or `wait` per `KIND`.
4. **Current.** The open row that was made last (the highest first index). Every other open row is shown `done`, because the installer moved on (older scripts never report `ok` for most steps).
   - When `status.state === 'done'` or `'expired'`, there is no current row and every open row is `done`.
   - The current row is `waiting` only if:
     - its last status has kind `wait`, **and**
     - nothing else arrived after that wait entry: no later entry in the run's `steps` (whatever its name), and no `status.doctor[]` or `status.checks[]` entry with a later `at`.

     Otherwise it is `busy`. (A wait that ends well is not reported, so "a later report came in" is the only sign that the wait is over and the step is working again. Example: "Starting the runner and checking everything" waits for the runner to connect, then the doctor lines come in.)
5. **Closed rows.** These map straight across: `done`, `warn`, `failed`, `skipped` (shown as "Skipped") and `off` (shown as "Off"). A skipped or off row is never busy and never done.
6. **Health checks milestone (`checks`).**
   - `done` when the run finished with `result === 'success'`, or when some row was made after the first doctor/check line arrived (by `at`, earliest of `status.doctor[].at` and `status.checks[].at`), meaning the installer moved past the checks.
   - `current` when doctor or check lines have arrived, the run is not done, and no row was made after the first of them.
   - Otherwise `pending`.
   - Pairing alone **never** makes it current. That is the bug fix.

### 2. `Progress` in `AddWorkstationWizard.tsx`

- Remove `stagesDone`. Keep the four milestone rows with the same ids, texts and `data-done` attributes. Change only the spinner and `aria-current`:
  - `started`: spinner while `state === 'waiting'` (today's "Waiting for you to run the command"); done afterwards. Label as today.
  - `paired`: done when paired (as today: `workstationId`, or state `paired`/`checking`, or `done` with a workstation). **Never a spinner.** Before pairing it is pending.
  - `checks`: from `view.checks` (done, spinner when current, otherwise pending).
  - `done`: done on success, never a spinner.
- Below the milestones, while `state` is `running`/`paired`/`checking`, add a **"Now" line**: a `Callout`, `role="status"`, `data-testid="install-now"`, `data-state` set to busy or waiting. It shows only when `view.current` is set:
  - waiting:
    - Headline: **"Your terminal is waiting for you: {name with first letter lowercased}"**, for example "Your terminal is waiting for you: connect your code".
    - Second line, built from the report: `Waiting for {detail}` and, when `limitSeconds` is set, ` (at most {human limit})`, ending with a full stop. For example: "Waiting for GitHub's sign-in code, then your approval in a browser." or "Waiting for Docker Desktop to start (at most 10 minutes)." The human limit is worded like the terminal's `human_secs`: "30 seconds", "1 minute", "3 minutes"; anything that is not whole minutes is given in seconds.
    - Leave out the second line when `detail` is empty.
    - **Do not name a skip key**: the report does not say whether the wait can be skipped (`wait_required` cannot). The terminal shows the key.
  - busy: "Now on your computer: {name}".
- Then the **step list** (only when `view.rows.length > 0`): `<ol aria-label="Steps on your computer" data-testid="terminal-steps">`, one `<li data-testid="terminal-step" data-step={name} data-state={state} aria-current={current ? 'step' : undefined}>` per row.
  - Icons: done `CircleCheck` (success); busy `Spinner inline`; waiting `Hourglass`; skipped `SkipForward` + `Badge` "Skipped" (amber); off `CircleSlash` + `Badge` "Off" (neutral); warn `CircleAlert` amber; failed `CircleAlert` red + `Badge` "Failed". All of these icons are already used in apps/web.
  - Show the detail under skipped, off, warn, failed and waiting rows. For skipped and off rows it is the reason, such as "you pressed S", "nothing came within 30 seconds" or "--docker none". Done rows stay one muted line each.
  - Step names are shown exactly as reported, so they match the terminal's wording.
- Do not change: `ComputerChecklist`, `doctor-checks`, `install-log`, `OfficeProgress`, `install-success`, `InstallFailure`, `install-waiting-hint`, or the codespace, VPS and desktop sections.
- Keep the wording plain and short. Do not add a countdown.

### 3. Shared schema (`packages/shared/src/api/installer.ts`)

No change. GWP-796 already added `waiting`, `skipped` and `off` (and `limitSeconds`), with doc comments and tests. Do not touch `DesktopProgressRequestSchema`.

### 4. Server

No code change and no new tests. GWP-796 already covers storing and returning `waiting` (with its limit), `skipped` and `off` in `apps/server/test/installer.test.ts`, and the old statuses in `packages/shared/test/installer-progress.test.ts`.

### Data model

No migration. `installer_sessions.steps` (jsonb) already stores any validated status.

### Risks

- **Mac with `--docker none` shows two Off rows** ("Checking Docker" and "Docker"). Both are true and both read "Off". This is accepted; no merging of rows by name.
- **Steps with a warning mid-step.** `step_warn` in "Starting the runner and checking everything" closes that row as `warn` while doctor lines still come in. The checks milestone then carries the spinner. This is acceptable: it is still the step the installer is at.
- **"Waiting for you" on a wait that is not the person's.** For example, "the runner to connect" or "your projects to be cloned". The report cannot tell these apart. The headline still holds, because the person can skip the wait in the terminal or must leave it running. The second line says exactly what it waits for.
- **Timestamps.** The checks rule and the waiting rule compare server `at` strings. They come from one clock per session, so ISO string order is enough; use `<=` for ties in the checks rule, and a strictly later `at` in the waiting rule.
- **Long list.** Up to about 20 rows in the dialog. They are compact (text-sm, muted when done). This is the same as the terminal's `[n/N]` list.

## Acceptance criteria → design → test

| AC | Design | Test (builder) |
|---|---|---|
| After pairing, the highlighted step is the last reported started/waiting step, not Health checks | Rule 4 (current row, `aria-current="step"`); paired never spins; rule 6 | Component (a): `stage-checks` has no `aria-current` and no spinner; the `terminal-step[data-step="Connect your code"]` has `aria-current="step"` |
| While waiting on Connect your code, show "Your terminal is waiting for you: connect your code" | "Now" line for `waiting` | Component (a): `install-now` headline, plus "Waiting for GitHub's sign-in code, then your approval in a browser." |
| No later step is shown busy | Only one current row, always the last made; milestones never spin ahead | Unit: at most one `busy`/`waiting` row; component (a)/(e) |
| `--docker none` → Docker shows Off | `off` → row state `off`, badge "Off" | Component (c): `Docker` `off` "--docker none" with no `start`, reported while "Setting local permissions" is open → a Docker row with "Off", and "Setting local permissions" stays current |
| Skipped shows "Skipped" and the wizard moves to the next reported step | `skipped` closed state; the next `start` makes the current row | Component (b): Connect your code `waiting` → `skipped` "GitHub did not answer" → `Starting the runner and checking everything` `start` |
| Order matches the installer's (safety choice after pairing, then sign-ins) | The list is the report order of the current run | Component (d): reports in the `linux.sh` order (Pairing with … → Choosing your code folder → Setting local permissions → Installing GitHub's sign-in tool → Installing the PDF renderer → Sign in to your AI → Connect your code) render in that order |
| Older installer: nothing busy that was not reported | Only `MAKES_ROW` statuses make rows; milestones never spin ahead; rule 4 | Component/unit (e): old-style `start`/`ok` reports, and state `paired` with no step rows → no busy milestone |
| Tests cover waiting, skipped, off and order | — | `installer-progress.test.ts` (pure) and the new cases in `add-workstation.test.tsx` |

### Tests to write

- `apps/web/src/test/installer-progress.test.ts`, unit tests of `installerView`:
  - The current run is cut at the last `installer` start for the same OS (a re-run), and is not cut by the inner `linux` start in a `windows` session.
  - Sub-reports make no rows (`Paired`, `Connected`, `Docker` ok).
  - `Docker` off makes a row without a `start`.
  - Earlier open rows become done.
  - `waiting` → `waiting`, and `needs_you` → `waiting`.
  - A waiting row followed by any later step entry, or by a later doctor/check line, reads `busy`.
  - `limitSeconds` is carried onto the waiting row.
  - skipped, off, fail and warn map straight across.
  - State `done` → no current row.
  - The checks milestone is pending after pairing, current once doctor/check lines arrive, and done when a row starts after them or on success.
  - There is at most one current row in every case.
- `apps/web/src/test/add-workstation.test.tsx`: cases (a) to (e) above. Set `status` before opening the wizard so the first poll returns it.
  - Keep the existing cases green: `stage-paired` "Paired as Desk", and `stage-checks`/`stage-done` `data-done` after success.
  - The "Now" line's second line: with `limitSeconds: 30` → "(at most 30 seconds)"; without it → no limit text. The line never names a skip key.
- Shared and server: none (GWP-796 added them).
- Regression: `office-setup.test.tsx`, `desktop-progress.test.ts` (the desktop path still records `linux-feature`), and the existing wizard tests.
- E2E: no spec changes are needed (all ids and texts are kept). A new E2E case for waiting/skipped/off is the tester's call.

## Review after GWP-796 landed

Each assumption was checked against the landed code: `common.sh`, `linux.sh`, `macos.sh` and `windows.ps1` (unchanged), `packages/shared/src/api/installer.ts`, `apps/server/src/commands/installer.ts`, and their tests.

1. **States: holds.** `start`/`ok`/`fail` are kept, and exactly `waiting`, `skipped` and `off` are added. Also new: `limitSeconds`, which the design now uses.
2. **Same step name: holds.** `waiting`, `skipped`, `off`, `ok` and `fail` go on `CURRENT_STEP` (or `installer` if there is none, which is meta and ignored). The intended exceptions are `Docker` `off` (its own row) and `Preparing your projects` `skipped` (the same name as its step).
3. **Waiting detail: holds only in part (revised).** `detail` is only *what* it waits for. The limit is in `limitSeconds` (absent for the sign-ins with a current runner), and the skip key is never reported. Also, a wait that ends well is not reported. Changes:
   - The "Now" line builds its second line from `detail` and `limitSeconds`, and names no key.
   - Rule 4: a waiting row reads busy once a later report arrives.
4. **Docker off: holds.** Linux reports `Docker` `off` with no `start`, inside "Setting local permissions". Mac also reports "Checking Docker" `off`, so a Mac run shows two Off rows (noted under Risks).
5. **Order: holds in substance (revised fixture).** The safety choice is the step "Setting local permissions". It comes after "Pairing with …" and "Choosing your code folder", and before "Sign in to your AI" and "Connect your code". The `installer`/`summary` markers are unchanged. Only test (d)'s fixture uses the real order.
6. **Windows: holds.** `windows.ps1` was not changed.

Also: the shared and server tests this design asked for were already added by GWP-796, so the builder does not write them again.

## Out of scope

- A countdown or a skip button in the browser: the skip key is in the terminal.
- A list of skipped steps in the success message.
- The desktop app's own setup screens.
- The cloud, VPS and codespace paths.
