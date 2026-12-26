# GWP-245 (2.0 A11): terminal installer for machines with no screen

Design report. Base commit `1ce375658` (origin `development`).

## 1. The question

Bring the one-line installer (`curl -fsSL …/install/<token>/install.sh | bash`) up to the level of the 2.0 desktop app
for a computer with no screen (Ubuntu server over SSH):

- it runs the same checks as the app (A2) and offers each fix,
- it asks the single safety question (A6) instead of the typed sentence and the twelve-item screen,
- it pairs from the link, with no code to copy,
- it signs in to the AI and to GitHub with a code or link approved in any browser,
- it prints one plain line per step, and the web page follows along live.

The only questions on a fresh server are the safety level and the two sign-in approvals.

## 2. Dependencies: none of them is merged (read this first)

The planning note says "A2, A6, A9 are merged". **That is wrong.** The card has no dependencies recorded, so
`allDependenciesMerged` is trivially true. The real cards:

| Card | 2.0 id | State on 2026-12-16 | What A11 takes from it |
| --- | --- | --- | --- |
| GWP-233 | A2 Preflight checks as data | spec, draft | the check list (ids, order, words), `doctor --json`, fix ids |
| GWP-250 | A6 One safety choice | spec, draft | the Balanced / Strict question and the preset → policy mapping |
| GWP-247 | A9 Git host sign-in with no keys | investigate, queued | the `gh` CLI the runner brings, the device sign-in, the "where the team may work" limit |
| GWP-232 | A1 design set | finalize, waiting | `docs/design/v2/` (the same files are in the project vault today) |

Nothing in the base has the A2 or A6 code: there is no `needs_you` state, no `doctor --json`, and no "Balanced".
`guildwise-runner doctor` prints `ok|warn|FAIL  name: detail` text (`apps/runner/src/cli.ts:668`).
I have recorded `aom block --on dependency` for GWP-233, GWP-250 and GWP-247, so only this design runs until they merge.

Because A11 is designed before its dependencies, section 5 fixes the **contracts A11 needs** from each of them. Those
cards' designers should honour them, or tell this card if they cannot. The BA should forward section 5 to them.

## 3. What the installer does today (findings)

Files: `apps/server/src/installer/render.ts` (header + templates), `templates/common.sh` (1611 lines), `linux.sh`,
`macos.sh`, `windows.ps1` (runs `install-linux-wsl.sh` inside WSL), `apps/server/src/commands/installer.ts`,
`apps/server/src/routes/installer.ts`, `packages/shared/src/api/installer.ts`, the web wizard
`apps/web/src/components/workstations/AddWorkstationWizard.tsx` (it polls `GET /api/workstations/installers/:id`
every 1.5 s).

- **Pairing is already link-based.** `installerScript()` mints a fresh one-time code into the script header
  (`PAIRING_CODE=…`) at fetch time (`mintCode`), and `pair_runner` runs `runner pair --code "$PAIRING_CODE"`. The user
  never types a code. Two gaps remain:
  1. An **expired or unknown link** returns a JSON 404. `curl -fsSL` then prints `curl: (22) … 404` and bash runs
     nothing, so the user gets no plain sentence.
  2. A **used link** is still served (a re-run repairs a paired machine) with `PAIRING_CODE=USED-CODE`. On a machine that
     was never paired, the script installs packages, Node, the runner and the dedicated user, and only then dies at
     pairing. That leaves the machine half-installed. The same happens when the 30-minute code expires during a slow
     install: the code expiry is the session expiry, not the fetch time.
- **Questions asked on a fresh Ubuntu server today:**
  - the sudo password (a system prompt, see §6.9);
  - in `guildwise-runner setup`: the dedicated-user confirm (skipped, because the installer passes `--runner-user`),
    "let a person fetch from the clones", the Standard block (the typed `I accept the Standard profile`), the
    twelve-item screen (`runScreen`), the Docker typed phrases when a host Docker is found, and "keep unsigned
    updates";
  - the Claude choice `1/2/s`, then the interactive `claude` TUI with `/exit` (or `setup-token` plus a paste on macOS);
  - the approvals page pairing code (`open_approvals_page`), which cannot work on a server with no local browser.
- **Output:** `[n/16] Step` and then `[ok] …`, `[!] …` and many `note` lines per step. Colour is used only when stdout
  is a TTY and `NO_COLOR` is unset, but the colour carries no meaning by itself (the `[ok]`/`[!]`/`[x]` tokens do).
- **Checks:** `run_doctor` parses the doctor text and reports each line as step `doctor:<name>`. The server splits
  `doctor:` steps into `InstallerStatus.doctor`, and the wizard lists them.
- **Sign-in building blocks exist in the runner:**
  - `integrations/session.ts` `LoginSession` (a 10-minute limit, at most 3 pastes, raw output never leaves it);
  - `integrations/github.ts` `parseGhDevice` / `GitHubIntegration.begin` (`gh auth login --web`, which parses the
    `XXXX-XXXX` code and `https://github.com/login/device`);
  - `integrations/claude-code.ts` `parseSetupToken` / `parseClaudeAuthLogin` (a URL on claude.com / claude.ai /
    anthropic.com, then "Paste code here").
  
  Today they are driven from the web Integrations page through the running service. No CLI drives them in a terminal.
- **Claude has no RFC 8628 device grant.** The Claude sign-in (`claude setup-token` / `claude auth login`) shows a URL.
  The user signs in in any browser, and the page shows a code that is **pasted back** into the terminal. That is the only
  route that keeps the sign-in off the Guildwise server (G2), so for the AI the "code to approve" is "a link to open
  and a code to paste back" (§6.6). GitHub (`gh`) is a true device grant: it shows a code, the user approves it on
  github.com/login/device, and nothing is typed back.
- **The setup screen does not exist yet.** `/start` and `/start/computer` belong to A3 (GWP-235, draft) and A4
  (GWP-252, draft). Build-card order puts "A6, then A11" **before** A4, so A11 cannot hang off the A4 screen. The
  wizard today offers `My computer`, `A VPS (SSH)` (an existing server-driven SSH install, `AddVpsForm`) and
  `GitHub Codespaces`.
- **The prototype** (`GW2-prototype.html` line 568) puts three options under "My agents should work on another
  machine":
  - "Another computer of mine";
  - "A server that is always on", with the subtitle *Give its address; Guildwise installs itself over a secure
    connection* (that is the existing VPS/SSH form, not this card);
  - "I prefer a terminal", with the subtitle *The one-line installer still exists and does the same checks.*

## 4. Options compared

**Where the flow logic lives.**
- (a) Keep everything in bash and grow `common.sh` further. Hard to unit-test, and it duplicates A2/A6 logic in shell,
  which breaks owner decision 1 ("both run the same checks and fixes").
- (b) Move everything into the runner. That fails because the runner (the dedicated user, no sudo) cannot do the root
  fixes, and it does not exist before download and verification.
- **(c) Recommended: a split at the existing seam.** Bash keeps the bootstrap it already owns: system, sudo once,
  baseline, Node, download and **signature verification**, the dedicated user, placing the runner, pairing, and the
  service. Every decision and check after that comes from the runner (TypeScript, shared with the app):
  - `doctor --lines` for the checks;
  - `setup --guided` for the A6 question;
  - `connect ai|github --terminal` for the sign-ins.
  
  Bash only dispatches fixes that need root to `guildwise-admin fix <id>` (root-owned, verified, allowlisted).

**Live web page.** The 1.5 s polling of the installer session already updates the page without a reload. A push
channel is not needed. Keep polling, and add a structured `checks` list.

**The "always-on server" choice.** Either wait for A3/A4 and put the choice only on `/start/computer` (that blocks A11
behind two large draft cards, against the build order), or build a reusable panel now in the existing wizard and let A4
mount the same panel. **Recommended: the reusable panel** (§6.8).

## 5. Contracts A11 needs from A2, A6 and A9

These are interface requirements. If a dependency names things differently, A11 adapts to the names, but it needs the
behaviour.

**A2 (GWP-233), checks as data**
1. One ordered check catalogue in `packages/shared` (ids, titles, the plain sentence per state), so the runner, the
   server and the web page share it.
   - Proposed ids, after spec C3 plus the A2 additions: `computer`, `separation`, `private_space`, `safety`,
     `passkey`, `connected`, `ai_signin`, `git_host`, `disk` (and `virtualization` on Windows).
   - A11 never hard-codes this list. It imports it.
2. `guildwise-runner doctor --json` returns `{ checks: Array<{ id, title, detail, state: 'ok'|'running'|'needs_you'|'failed'|'waiting', fix?: { id, runAs: 'runner'|'admin'|'manual', command?: string } }> }`.
   A check that does not apply on this route (the `passkey` on a headless server) comes back as `waiting` or
   `needs_you` with its own sentence and **does not count as failed**. A11 needs a `required: boolean` (or an
   equivalent rule) to decide "connected" vs "failed".
3. `--only <id>` (re-run one check after its fix).
4. Fix implementations live in one shared registry. If A2 ships only fix **ids**, A11 adds the registry itself:
   - `apps/runner/src/preflight/fixes.ts` for runner-user fixes (`guildwise-runner fix <id>`);
   - `guildwise-admin fix <id>` for root fixes, an allowlist of ids mapped to fixed argv, never free text.
   
   A4's app then calls the same commands (owner decision 1). Concrete Ubuntu 24.04 example:
   `kernel.apparmor_restrict_unprivileged_userns=1` stops bubblewrap. The `separation` check fails, and the fix is an
   AppArmor profile for the root-owned bwrap, applied through `guildwise-admin fix userns-bwrap`.

**A6 (GWP-250), one safety choice**
1. A pure function or constant for the question: the title "Choose how careful to be", the two choices with their
   board words (fr-06: "Balanced — Most people choose this" / "Strict"), and **no default** (spec C8: neither is
   preselected). A11 renders it as a numbered terminal question.
2. `presetChoices(choices, 'balanced'|'strict')` produces exactly today's Standard / Strict `Choices`. That includes
   `acceptStandard` with the **GWP-30 per-repository allowance**: the repositories the server offers at install time go
   into `dependencyInstallRepos`. `applyChoices` then writes the sealed policy. The terminal and the app call the same
   function, so the files are identical by construction.
3. Only a person at the keyboard can choose Balanced. That is today's rule for Standard (no flag, no env var, no server
   field). With no TTY the policy stays Strict, as now.

**A9 (GWP-247), git host sign-in with no keys**
1. The installer brings `gh` into the runner's private space, pinned and checksum-checked. A11 calls A9's install step
   from bash. It does not add its own.
2. The device sign-in entry point is `GitHubIntegration.begin('github.com','device')` or A9's replacement for it.
3. The "where the team may work" limit has a default (spec G2c: "only repositories Guildwise creates") that A11 applies
   without asking. A11 prints one line saying where to change it.

## 6. Design

### 6.1 Step list and output (one plain line per step)

The new `linux.sh` / `macos.sh` `main()` has these steps. The words come from boards fr-04 to fr-08 and the spec §4
vocabulary ("computer", "Guildwise", "private space", "Balanced/Strict").

| # | Step line (start word) | Today's function(s) | Reported step id |
| --- | --- | --- | --- |
| 1 | Check this computer | `detect_system` (+ memory and free disk in the detail, like fr-04 "16 GB memory, 212 GB free") | `computer` |
| 2 | Administrator rights (asked once) | `handle_legacy`, `choose_runner_user`, `authorize_once` | `admin` |
| 3 | Install what agents need | `install_baseline`, `install_node`, the A9 `gh` install, Claude Code | `baseline` |
| 4 | Download Guildwise | `stage_runner_release` (digest + minisign **unchanged**) | `download` |
| 5 | Build the agents' private space | `setup_runner_user`, `place_runner_release`, `install_pdf_renderer`, `add_repo_folders` | `private_space` |
| 6 | Connect to {organization} | `pair_runner` | `connected` |
| 7 | (one line per check) | `run_checks`, new (§6.3) | `check:<id>` |
| 8 | Choose how careful to be | `set_local_permissions` → `setup --guided` (§6.4) | `safety` |
| 9 | Start Guildwise | `install_service`, `wait_until_connected` | `service` |
| 10 | Sign in to your AI | `connect ai --terminal` (§6.6) | `ai_signin` |
| 11 | Connect your code | `connect github --terminal` (§6.6) | `git_host` |
| 12 | Getting your projects ready | `wait_for_projects` (unchanged) | `projects` |
| end | "{computer} is connected" + "Next: …" | `summary` | `summary` |

**Line format.** The start word is printed without a newline, and the outcome is appended when the step ends:
`Download Guildwise … done (1.12.2, signature checked)`. The outcome words are `done`, `fixed`, `skipped`, `waiting`
and `failed: <one sentence>`.

- The meaning is in the words. Colour is optional and only on a TTY without `NO_COLOR`.
- There is no cursor movement or redraw, and no full-screen UI.
- A step that has to show something mid-way (a question, a sign-in code) first ends its line with a newline. It then
  prints its 1–3 prompt lines, indented four spaces, and prints the outcome as `<Step> … done`.
- `note` and `good` lines are removed from the default output, and `--verbose` brings them back. Warnings are collected
  into one "To look at later" list in the summary, as now.
- `STEP_TOTAL` and `[n/16]` go away: a counter that changes per route adds nothing.

Implementation: `step` prints `"$1 … "` (with `printf '%s … '`) and sets `CURRENT_STEP`. `step_done`, `step_fixed`,
`step_failed` and `step_waiting` end the line and call `report`. `die` keeps its contract (exit 1, a "run the same
command again" line, help footer). It just ends the open line first.

### 6.2 Pairing from the link; expired or used link (server + script)

1. `routes/installer.ts` `GET /install/:token/:file`: when `installerScript()` returns null (unknown or expired token)
   for a `.sh` file, answer **200** `text/x-shellscript` with a fixed script (`renderLinkFailed('bash', origin)` in
   `render.ts`). Do the same for `.ps1` with `renderLinkFailed('powershell', origin)`. The script prints:

   ```text
   This install link has expired or was already used.
   Make a new one: <origin>/workstations → Add a workstation (or the setup page), then run the new command.
   ```
   
   It then exits 1. It contains no token, no name and no state, so it is safe to serve to anyone. Keep the rate limit.
   Keep `?download=1` the same.
2. **Used link on an unpaired machine.** Before any change (before `authorize_once`), the new `link_preflight` checks
   `PAIRING_CODE=USED-CODE` and that no runner is installed here. "Installed here" means `${H_DATA_DIR}/config.json`
   exists, or the dedicated unit `/etc/systemd/system/guildwise-runner*.service` (macOS: the LaunchDaemon plist)
   exists. If both are true, the script stops with the same two lines and reports `connected` `fail`. Nothing has been
   installed at that point. A re-run on a paired machine still repairs, as today.
3. **Code expiry during a slow install.** `mintCode` sets the code's `expires_at` to `max(session.expires_at, now + INSTALLER_TTL_MS)`
   at fetch time, so a script fetched at minute 29 still has 30 minutes to pair. The script link itself still dies at
   the session expiry.
4. The header comment changes to "Contains a one-time link to connect this computer". `PAIRING_CODE` stays as the
   variable, because the runner CLI still takes `--code`. No code is printed, and none is asked for.
5. The "relink refused → create a NEW workstation?" typed yes stays as it is. It happens only on a machine that already
   belongs to another account (a rare case, noted in the card thread).

### 6.3 Checks and fixes (A2), the same list as the app

- After pairing, `run_checks` calls `runner doctor --lines`, a new A11 output mode of the A2 doctor. It prints one
  tab-separated record per check in catalogue order: `state<TAB>id<TAB>fixRunAs<TAB>fixId<TAB>sentence`. Bash reads it
  with `IFS=$'\t' read -r` and does no JSON parsing in shell.
- For each record:
  - `ok`: print the check line `<title> … done`, report `check:<id>` `ok`. No input.
  - `failed` or `needs_you` with a fix:
    1. Print `<title> … failed: <sentence>`.
    2. Ask `ask_yn "Fix it now?" y`. These are the A2 fix offers, default yes. Without a TTY or with `--yes` they are
       answered yes.
    3. Dispatch on `fixRunAs`:
       - `runner` → `runner fix <fixId>`;
       - `admin` → `run_admin fix <fixId>` (inside the single sudo authorization);
       - `manual` → print `Run: <command>` and wait for Enter (`Press Enter when done`). Without a TTY, report
         `needs_you` and go on.
    4. Re-run `runner doctor --lines --only <id>`. If it now passes, print `<title> … fixed` and report `fixed`.
       Otherwise print `failed` and report it.
  - `waiting` / not required on this route (the `passkey` on a headless server): print `<title> … waiting: <sentence>`
    and report `waiting`. It does not fail the install.
- Checks that are only true later (`safety`, `connected`, `ai_signin`, `git_host`) are reported again by their own
  steps (8–11). The web list therefore moves them from waiting to passed in place.
- `run_doctor`'s old text parsing stays for **old runners** only (a runner without `doctor --lines`, detected like
  `ready_supported`). Old reports keep the `doctor:` prefix and the old `doctor` list on the page.

### 6.4 The single safety question (A6), `setup --guided`

- `apps/runner/src/setup/command.ts`: a new `--guided` option. `options.ts` adds `guided: boolean` to `SetupOptions`.
- `setup.ts runSetup`:
  - When `opts.guided`, use `p = null` for **every** question (the same values as `--yes`: dedicated user from the flag,
    no extra readers, the screen not shown, safe Docker, unsigned-update origins kept as they are).
  - Ask the A6 question once on the terminal prompter if there is a TTY. Replace the current `askTrustProfile` +
    `runScreen` call (lines 249–258) with:

    ```ts
    if (opts.guided && deps.prompter) {
      const level = await askSafetyLevel(deps.prompter, say);       // A6: no default, re-asks until 1 or 2
      choices = presetChoices({ ...choices, codeFolders: code.folders }, level); // A6, incl. GWP-30 repos
    } else if (p) { /* unchanged classic path (A6 changes it there) */ }
    ```
  - The terminal question, built from the A6 words:

    ```text
    Choose how careful to be (one choice now; you can change the details later)
      1) Balanced  Most people choose this. <A6 sentence>
      2) Strict    <A6 sentence>
    Type 1 or 2:
    ```
    
    There is no `[default]`. An empty answer asks again. With no TTY the profile stays as it is (Strict on a fresh
    install), and the step line says `Choose how careful to be … skipped: no keyboard; Strict until you choose (guildwise-runner setup)`.
- The 12 settings stay reachable: after the answer, print one line, "See the 12 settings behind this choice:
  guildwise-runner setup". The classic `setup` with no `--guided` is unchanged apart from A6's own change, so it is the
  old way.
- The summary block of `runSetup` (20 lines) is printed only without `--guided`. In guided mode `runSetup` prints
  nothing but the question. The installer prints the step line.
- **Docker in guided mode.** On a fresh server Docker is `none` or `own`, so the rootless default applies and no typed
  phrase is reached.
  - When a host or shared Docker is found, guided mode keeps the safe default (rootless; the typed phrases need `p`, so
    they are not asked). It prints one line, "Docker: the private space's own (rootless). To use the installed Docker:
    guildwise-runner setup".
  - The installer flags `--docker host --accept-root-equivalent` still work, as now.
- `common.sh set_local_permissions`: when the runner supports `--guided` (detect it with `setup --help`, like
  `setup_supported`), run `runner setup --guided --runner-user … <flags>` with `</dev/tty` when interactive. Remove the
  two long `note` lines about "typing one sentence" and "one screen of choices". An old runner without `--guided` gets
  the old call, so the old way still works.
- **Identical sealed policy (AC3).** Both the app and the terminal call `presetChoices` + `applyChoices` + `writePolicy`.
  The test seals a policy with `--guided` + answer 1, and another through the A6 app path with "balanced", using the
  same offers (two repositories). It asserts that the two `policy.json` files are deep-equal, `dependencyInstallRepos`
  included. The same for Strict.

### 6.5 Approvals page on a headless server

`open_approvals_page` asks for a pairing code that only a browser **on this computer** can show, which is impossible
over SSH. In guided mode it asks nothing. It prints no line, and the passkey check in the list says what A2/A7 say
(approvals then come through the Desk passkey, decided on GWP-31). The classic path is unchanged.

### 6.6 AI and GitHub sign-in in the terminal

A new runner command, `guildwise-runner connect <ai|github> --terminal [--host github.com] [--timeout 600]`, in
`apps/runner/src/setup/connect-terminal.ts`, registered in `command.ts`. It runs as the runner's user (`as_runner`),
so the credentials land where the service reads them.

- It reuses the adapters' `LoginSpec` (`GitHubIntegration.begin('github.com','device')` / A9's equivalent, and for the
  AI `ClaudeCodeIntegration.begin('', 'oauth_token')`, the `claude setup-token` spec and its `finish`, which saves the
  token through `ClaudeCredentialStore`). It runs them in a **local** `LoginSession`, with no server round-trip. A
  small `TerminalLoginDriver` maps `ParseResult` to lines.
- GitHub (true device grant), example:

  ```text
  Connect your code … open https://github.com/login/device on any phone or computer and enter WDJB-MJHT
  Connect your code … waiting for your approval
  Connect your code … done (signed in as sam-k; the team works only in repositories Guildwise creates; change it in Settings > Code hosting)
  ```
- AI (Claude has no device grant; a link plus a paste-back code, see §3), example:

  ```text
  Sign in to your AI … open this link on any phone or computer and sign in to Claude:
      https://claude.ai/oauth/authorize?…
  Paste the code the page shows:
  Sign in to your AI … done (Claude, signed in for this computer)
  ```

  The paste is read from `/dev/tty` with echo off. It goes to the `claude` process's stdin only, and is registered with
  `registerSecret` for redaction.
- **Waiting, failed and retry.**
  - The `LoginSession` limit is 10 minutes (`--timeout`). On timeout, denial (`gh` exits non-zero, or Claude
    "OAuth error") or a failed paste: `… failed: <the adapter's sentence>` and `ask_yn "Try again?" y`. Up to 3 tries.
  - After that, or with no TTY: `… waiting: sign in later with guildwise-runner connect ai --terminal`. The install
    still finishes "connected", and the summary lists what is left.
  - Exit codes: 0 signed in, 2 failed or denied, 3 timeout, 4 no TTY.
- **Already signed in.** If the AI or GitHub is already signed in (`claude_signed_in` / `gh auth status`), print
  `… done (already signed in)` and ask nothing.
- **API key.** The `1/2/s` choice goes. The default is the subscription sign-in. `--ai api-key` (or
  `GUILDWISE_AI=api-key`) selects the existing `runner auth api-key` paste instead, which keeps the old route without a
  question by default.
- **Nothing secret reaches the server.**
  - Reports carry only `{step:'ai_signin'|'git_host', status, detail}`. The detail is one sentence such as "waiting for
    approval", "signed in" or "failed: denied".
  - The URL, the user code, the pasted code and the token are **never** reported. The progress endpoint's `detail` is
    free text, so add a guard test that the bash `report` for these steps never passes the code or URL variable.
- **macOS dedicated user.** The `setup-token` route already exists there (no keychain), and the same command covers it.

### 6.7 Progress model (shared types and server)

`packages/shared/src/api/installer.ts`:

```ts
export const CheckStateSchema = z.enum(['waiting', 'running', 'ok', 'fixed', 'needs_you', 'failed']);
// InstallerProgressRequestSchema gains (optional, old scripts keep working):
check: z.object({ id: z.string().regex(/^[a-z_]{1,40}$/), state: CheckStateSchema }).optional(),
// InstallerStatusSchema gains:
checks: z.array(z.object({ id: z.string(), state: CheckStateSchema, detail: z.string(), at: IsoTime.nullable() })),
```

- `bash report` gets an optional 4th argument: `report <step> <status> <detail> [checkId:state]`. When it is present
  the JSON body carries `check`.
- `commands/installer.ts recordInstallerProgress` stores `check` inside the step entry (the same JSONB array,
  `MAX_STEPS` unchanged).
- `installerStatus` builds `checks` from the **shared A2 catalogue order**. Every catalogue id gets an entry. Unreported
  ids are `waiting` with `at: null`, which gives the drawn empty state before the script starts. The value is the last
  report per id.
- `paired` also becomes true on `check.id==='connected' && state in (ok,fixed)`.
- The `InstallerState` gains nothing. `doctor` stays for old scripts.
- The server stores step and check status only. No sign-in, code or URL goes into it (G2).

### 6.8 Web: the same list, live, and the "always-on server" choice

- New `apps/web/src/components/setup/ComputerChecklist.tsx` (the shared list). It takes `checks` and renders one row
  per check with the A2 title and sentence and a state shown **in words and an icon**, never colour alone:
  - waiting: "Waiting" (also the empty state before the command runs);
  - running: "Checking…";
  - ok: "Done";
  - fixed: "Fixed";
  - needs_you: "Needs you" + sentence;
  - failed: "Failed" + sentence.
  
  Above it go the fr-04 header words "Setting up {computer}" and "This page follows along; you can close it." (with
  "the Guildwise app" replaced by "the installer" for this route). A4 mounts the same component for the app.
- `AddWorkstationWizard.tsx` `Progress` renders `ComputerChecklist` when `status.checks` has any reported entry, and the
  old `doctor` list otherwise (old runner). The 1.5 s `useInstallerStatus` polling stays, which updates live without a
  reload.
- The expired state reuses `InstallFailure expired` with the §6.2 words.
- The always-on server choice in the wizard's `WHERE` list:
  - The `vps` tile becomes **"A server that is always on"**, sub "Agents keep working while your laptop is closed."
    (prototype words, without "give its address").
  - Choosing it creates a **Linux** installer session at once and shows the one-line command (`CommandBox`) and the
    live list.
  - A secondary link under it, "Or give its address and let Guildwise install it over SSH", opens the existing
    `AddVpsForm` (the old way, unchanged).
  - "My computer" keeps the OS picker. A new line under the tiles, "I prefer a terminal — The one-line installer still
    exists and does the same checks.", opens the same panel with the OS picker.
- Export the panel as `TerminalInstallPanel` (session + command + list), so A3/A4 can put it under fr-03's "My agents
  should work on another machine" without new code.
- `apps/web/src/components/setup/SetupChecklist.tsx` (the old "Get started" checklist, which A3 replaces) is **not**
  changed by A11. The card's lead pointed at it, but it is not the installer list.

### 6.9 What is still asked, and why (for AC1)

On a fresh Ubuntu server with a normal sudo user, the user sees:

- (1) the **sudo password**: the operating system's prompt, once (`authorize_once`), the terminal counterpart of fr-04
  "Asked once". A11 cannot remove it, and it is not a Guildwise question;
- (2) **Choose how careful to be**;
- (3) the **AI sign-in** link and paste-back code;
- (4) the **GitHub** code to approve.

Fix offers appear only for failed checks and default to yes. With passwordless sudo, (1) disappears.

### 6.10 Old way (AC9)

- The same URLs and token format. Old links issued before deploy are rendered with the new script at fetch time and
  still install.
- `--yes`, every `GUILDWISE_*` variable and every flag are kept.
- An old runner (no `--guided`, no `doctor --lines`, no `connect`) falls back to today's calls, detected by `--help`.
- `guildwise-runner setup` without `--guided`, `git-connect --ssh`, hiring one agent, and the VPS SSH form are
  unchanged.
- Windows: `renderPowerShell` and `WindowsParams` are **unchanged** (GWP-244 shares them). WSL runs `linux.sh`, so it
  gets the guided flow inside Ubuntu, and the PowerShell part is untouched.

## 7. Files to change

| Area | File | Change |
| --- | --- | --- |
| server | `apps/server/src/installer/render.ts` | `renderLinkFailed(kind, origin)`; header comment wording; nothing else (keep `WindowsParams`, `renderPowerShell`) |
| server | `apps/server/src/installer/templates/common.sh` | step/line helpers (§6.1), `link_preflight`, `run_checks` + fix dispatch, guided `set_local_permissions`, `connect_ai`/`connect_code` wrappers, quiet approvals page in guided mode, summary words, `report` 4th arg; old-runner fallbacks |
| server | `templates/linux.sh`, `templates/macos.sh` | new `main()` step list (§6.1); `gh` install step from A9 |
| server | `apps/server/src/commands/installer.ts` | `mintCode` expiry `max(session, now+TTL)`; `check` stored; `installerStatus.checks` from the shared catalogue |
| server | `apps/server/src/routes/installer.ts` | expired/unknown link → 200 failed-link script |
| shared | `packages/shared/src/api/installer.ts` | `CheckStateSchema`, `check` on progress, `checks` on status |
| runner | `apps/runner/src/cli.ts` (doctor) | `--lines` and `--only` on the A2 doctor |
| runner | `apps/runner/src/setup/command.ts`, `options.ts`, `setup.ts` | `--guided`; A6 question; quiet summary; `connect` command registration |
| runner | `apps/runner/src/setup/connect-terminal.ts` (new) | `TerminalLoginDriver` over `LoginSession` for `ai` and `github` |
| runner | `apps/runner/src/preflight/fixes.ts` + admin `fix` verb | only if A2 does not ship fix execution (§5 A2.4) |
| web | `apps/web/src/components/setup/ComputerChecklist.tsx` (new), `workstations/AddWorkstationWizard.tsx` | shared list; always-on server tile; terminal panel |
| docs | `docs/USER-GUIDE.md` §9.1 "The installer", `docs/RUNNER.md` (setup `--guided`, `connect`, `doctor --lines`), `docs/guide/render-installer-choices.mjs` + `apps/server/scripts/render-installers.ts` must still run | user guide for the always-on server route |
| e2e | `e2e/tests/installer.spec.ts` (tester) | new spec for the simulated headless install; existing specs stay green |

The size is large (well over 200 lines, server + runner + shared + web + shell). The risk tier is already large.

## 8. Acceptance criteria → design

| AC | Covered by |
| --- | --- |
| 1 Fresh Ubuntu → connected, AI, GitHub; only safety + sign-ins asked | §6.1 step list, §6.4 guided `--yes` semantics, §6.5, §6.6, §6.9 |
| 2 Same check list (ids, order) from shared A2 code; fix offered, re-run, passed | §5 A2, §6.3, §6.7 catalogue order |
| 3 Typed sentence and 12 lines gone; A6 question same words, no default; identical sealed policy incl. GWP-30 | §6.4 (`presetChoices`, policy deep-equal test) |
| 4 Pairing from the link; expired/used → failed state + how to get a new link; nothing half-installed | §6.2 |
| 5 Device code / link for AI and GitHub; approve, deny, timeout + retry; nothing secret on the server | §6.6, §6.7 |
| 6 One plain line per step, s4 words, plain SSH | §6.1 |
| 7 Web page shows the same list, live, all states | §6.7, §6.8 |
| 8 Always-on server choice shows the command | §6.8 |
| 9 Old way still works | §6.10, old-runner fallbacks |
| 10 Docs | §7 docs row |

## 9. Tests (for the builder; E2E for the tester)

- `apps/server/test/installer-render.test.ts`, `installer-easy-setup.test.ts`, `installer-simple-mode.test.ts`:
  - no `I accept the Standard profile`, no "One screen of choices", no `[n/16]`;
  - `PAIRING_CODE` still carried;
  - `stage_runner_release` minisign and digest lines unchanged.
- New server tests:
  - the expired-link script (200, two lines, exit 1, no token in the body);
  - `link_preflight` with `USED-CODE` on an empty home stops before `authorize_once` (run the template under a fake
    PATH, as the existing installer tests do);
  - `mintCode` expiry;
  - `recordInstallerProgress` with `check`;
  - `installerStatus.checks` order and the empty state.
- Runner:
  - `setup --guided` asks exactly one question (a prompter mock counts the calls) and re-asks on empty input;
  - policy deep-equal against the A6 app path for both levels, with 2 offered repositories (GWP-30);
  - `doctor --lines` format;
  - `TerminalLoginDriver` approve, deny and timeout with recorded fixtures (`apps/runner/test/fixtures/integrations`);
  - a redaction test that the pasted code never reaches `report`/stdout.
- Web (`apps/web/src/test/add-workstation.test.tsx`):
  - `ComputerChecklist` renders waiting, running, ok, fixed, needs_you and failed, in words;
  - the always-on tile shows the Linux command;
  - the old `doctor` list renders for an old status.
- E2E (tester): drive the installer session from the wizard's always-on tile, post the progress a headless install
  would send (checks moving to passed, the sign-in steps), and assert the list updates live and ends connected.
- Manual UAT: a fresh Ubuntu 24.04 VM over SSH, the phone approves both sign-ins.

## 10. Risks and rare cases (thread notes, no backlog items)

- **A2/A6/A9 drift.** If they land with different shapes, adapt to them. §5 is the minimum. A11 must not fork their
  logic.
- **Ubuntu 24.04 AppArmor userns.** This is the most likely failed check on a fresh server (§5 A2.4). Its fix needs
  root, so it goes through `guildwise-admin`.
- **`claude setup-token` wording** is recorded, but `claude auth login` is UNVERIFIED (`claude-code.ts`). Use
  setup-token for the dedicated user, as macOS does today.
- **`gh auth login --web` with no browser** prints "Press Enter to open…". The recorded fixture covers it, so
  `pty:false` and no stdin.
- **Rare cases, noted in the thread, no backlog:** a relink to another account (typed yes stays); a host or shared
  Docker found on the server (guided mode keeps rootless and prints how to change it); no TTY at all (Strict, the
  sign-ins "waiting", the summary says what is left); passwordless sudo.
- **The prototype's "A server that is always on — give its address"** (a server-driven SSH install) stays the existing
  `AddVpsForm`, as a secondary link. The one-line command is the primary action, as the card says. This difference
  from the prototype is noted in the card thread.
