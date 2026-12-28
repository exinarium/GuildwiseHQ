# GWP-796: Installer (Linux, Mac): safety choice right after pairing; every wait says what, how long and which key skips it

Part 1 of owner card 197 (UAT round 1). Part 2, the browser, is GWP-797, which depends on this card: it uses the
progress states defined here.

## 1. The question

1. Can "Choose how careful to be" (the safety question of `guildwise-runner setup --guided`) come right after pairing,
   before "Sign in to your AI" and "Connect your code", with the chosen level saved and in force during both sign-ins?
2. Where does the 10-minute GitHub wait come from? How do we give every wait a stated limit and a skip key, and stop the
   GitHub wait after about 30 s when no device code comes?
3. Which progress states does the installer send, so the browser (GWP-797) can show the real step, including Off and
   Skipped?

## 2. Findings

### 2.1 Where the safety question is today

- The shell does not ask it. `set_local_permissions` (common.sh ~L1724) runs `runner setup --runner-user … [--guided]`.
  With a keyboard and a runner that has `--guided`, `runSetup` (apps/runner/src/setup/setup.ts L266-306) asks
  `askSafetyLevel` (title `SAFETY_WORDS.title` = "Choose how careful to be", packages/shared/src/safety.ts) and seals
  the result with `presetChoices` + `applyChoices` + `writePolicy`. Then `apply_root_choices` does the root part (Docker).
- Order in `main()` today (linux.sh L365-372, macos.sh L239-246):
  Pairing → Installing GitHub's sign-in tool → Installing the PDF renderer → Choosing your code folder →
  Sign in to your AI → Connect your code → **Setting local permissions** → Starting the runner.

### 2.2 Can setup run right after pairing? Yes, with one condition (the code folders)

What `runSetup` reads, and whether it exists right after pairing:

| Input | Source | Present after pairing? |
|---|---|---|
| Organizations, involvement offers, repos (`readAllOffers(dirs)`) | the pairing folders written by `runner pair` | yes |
| Current policy (`readPolicy`) | policy.json | yes (or none on a fresh computer) |
| Docker hints (`--docker-found`, socket) | `detect_docker` in the shell | yes |
| **Code folders for the Balanced preset** (`codeFoldersOf`, trust.ts L179) | `repoRoots` in each pairing's config.json, written by `runner repos add` in **`add_repo_folders`** | **only after "Choosing your code folder"** |
| AI sign-in, GitHub sign-in | not read at all | n/a |

Nothing in setup needs a sign-in, and neither sign-in (`runner connect ai|github --terminal`) reads the policy (the
start-up refusal is only in `start`). So the order works.

The one condition is the code folders: Balanced gives DevOps the code folders. If setup runs before `add_repo_folders`,
`codeFoldersOf` finds no `repoRoots` and falls back to the clones folder (`clonesDir`: `~/src` for the dedicated user,
which matches; but `~/guildwise-runner/src` for `--runner-user current`, which does **not** match the `~/src` (or the
chosen folders) the runner then watches). Balanced would then be sealed with the wrong folders. So "Choosing your code
folder" must stay before the safety question.

That does not break criterion 1 in practice: `add_repo_folders` **asks nothing** for the dedicated user (the default)
and nothing in simple mode (the default for `--runner-user current`): it only creates `~/src`. It asks a question only
in expert mode (`--choose-folders`, `GUILDWISE_CHOOSE_FOLDERS=1` or the Settings expert switch). In expert mode the
folder question comes first and the safety question second. This is written on the card (comment) as the card's rule 2
asks, with the reason, before it is built.

Other effects of moving setup earlier (all checked):
- `set_local_permissions` stops the dedicated service on a re-run (`stop_dedicated_service`); `install_service` starts it
  again. The runner now stays stopped a little longer (during the gh, PDF and sign-in steps). That is harmless, and it
  helps one thing: `runner pdf-renderer install` refuses while the runner runs ("the runner is running: it installs the
  verified browser itself"), so on a dedicated re-run the PDF step now really installs.
- `apply_root_choices` (rootless Docker download and set-up) moves earlier with it. It does not depend on later steps.
- The policy stays unsealed until the first start, exactly as today (installer-policy-seal "a keyless first install
  stays unsealed"): nothing starts the runner between setup and the sign-ins.
- The Mac `docker_later_hint` stays attached to `set_local_permissions` (it reads the policy).
- App mode (`--app`): setup runs with `--yes`, and `app_finish`/`FRESH_POLICY` do not care about the order.
- Windows runs linux.sh inside WSL, so the new order also applies there (the PowerShell part is unchanged).

### 2.3 Why the GitHub step waited 10 minutes

- `connect_code` runs `runner connect github --terminal`. `connectCommand` (apps/runner/src/cli.ts L1567) passes
  `--timeout` (default **600 s**) as `limitMs` to `runTerminalLogin` (apps/runner/src/setup/connect-terminal.ts), which
  passes it to `LoginSession` (integrations/session.ts, `SESSION_LIMIT_MS = 10 * 60_000`).
- That one limit covers the whole sign-in: waiting for `gh` to print the device code **and** waiting for the approval.
  When GitHub does not answer, `gh` prints nothing, no line is shown after "Connect your code … starting", and the
  session waits the full 10 minutes. Then `runTerminalLogin` asks "Try again?" (up to 3 tries), so it could be 30.
- There is no skip key anywhere. The step does not report a "waiting" state to the server, and the server has no such
  state (`InstallerStepStatusSchema` = start | ok | warn | fail | info | done | needs_you).

### 2.4 Every wait in the Linux and Mac installers

A **wait** here means the installer is idle until something outside it happens: a person in a browser, a sign-in, a
remote service's answer, or another program becoming ready. Work steps that download or install (apt, nvm, npm,
Homebrew, the runner download, the PDF renderer download) print what they do and are not waits. Questions that ask the
person something at the keyboard (y/N, 1/2, "type yes", the sudo password, the Claude TUI the person is sent into) are
not waits either: the person is in control and the screen says how to go on. This boundary is part of the design, so
reviewers and testers check the same list.

| # | Where | Waits for | Today | New |
|---|---|---|---|---|
| W1 | `connect_code` → runner | GitHub's device code | inside the 10 min, silent | **30 s**, S skips |
| W2 | `connect_code` → runner | your approval of the code in a browser | inside the 10 min | **5 min**, S skips |
| W3 | `sign_in_runner_user` → `runner connect ai` | the sign-in link from Claude | inside the 10 min | **60 s**, S skips |
| W4 | same | the code the page shows, pasted back | inside the 10 min | **10 min**, `s`+Enter at the paste prompt skips |
| W5 | `wait_until_connected` | the runner to connect to the server | 20 s, silent | 30 s, S skips |
| W6 | `wait_for_projects` (Linux) | the projects to be cloned and prepared | 15 min, limit shown, no key | 15 min, S skips |
| W7 | `open_approvals_page` | the approvals page to start (port file) | 10 s, silent | 10 s, S skips |
| W8 | `setup_runner_docker` | the runner user's session bus | 10 s, silent | 10 s, S skips |
| W9 | `stop_legacy_runner` | the old runner to stop | 10 s, silent | 10 s, S skips (see 2.5) |
| W10 | macOS `wait_for_docker_desktop`, `--docker host` | Docker Desktop to answer | Enter loop, no limit | 10 min, S skips |
| W11 | macOS `wait_for_docker_desktop`, choice 1 | Docker Desktop to answer | Enter loop, no limit | 10 min, S skips |
| W12 | macOS `install_xcode_clt` | the Command Line Tools installer | Enter loop, no limit | 30 min, S skips (see 2.5) |

### 2.5 Two waits where skipping cannot go on (needs a confirmation)

Criterion 5 says a skip or a time limit never ends the installation. Two waits guard something the installer cannot do
without:

- **W12, Xcode Command Line Tools (Mac).** Homebrew, git and Node need them. A skip or time limit can only stop the
  install with the existing message ("finish the Command Line Tools install, then run the command again").
  It is the first step on a Mac, before pairing.
- **W9, the old runner still running.** The installer never goes on while an old runner runs (two runners on one data
  folder). A skip ends the wait. The existing check then stops the install if the old runner still runs, as today.

The proposal: both show what, how long and the key like every other wait, and the stop afterwards is the existing
safety stop, not caused by the skip. This is raised as a non-blocking question on the card. If the BA wants W9 and W12
without a skip key, they can be changed to show only what and how long.

### 2.6 Progress reporting today

- `report <step> <status> [detail]` POSTs `/install/:token/progress` (common.sh L73). The server validates it with
  `InstallerProgressRequestSchema` and stores it with `appendInstallerStep` in `installer_sessions.steps`.
  `installerStatus` returns it, parsed again with `InstallerStatusSchema` (server route and web query).
- The rendered script always comes from the same server that stores and serves the progress, and the web is shipped
  with that server. New enum values cannot reach an older server or web. Old values stay valid, so stored reports of
  older installers still parse.
- App mode writes the same reports to the desktop app's progress file (`app_report`). The app
  (apps/desktop/src/core/installer.ts L99) treats any status that is not `ok`/`failed` as `running`. So new states
  must be mapped there (below).
- `step` reports `start`; `step_ok` reports `ok`; `step_warn` reports `warn`; `die` reports `fail`. Steps that skip
  themselves today (`GUILDWISE_SKIP_GITHUB=1`, `GUILDWISE_SKIP_CLAUDE=1`, `--docker none` on a Mac) only print a note or a
  warn and report nothing, or `warn`.

## 3. Options compared

**A. Where the order changes.**
- A1 (chosen): move the `set_local_permissions` step in `main()` of linux.sh and macos.sh to right after "Choosing your
  code folder", which moves to right after pairing. No runner change. The safety question is still asked by the runner,
  sealed by the same code.
- A2: a new `runner setup --safety-only` before the folders, and the rest of setup later. Rejected: two writes of the
  sealed policy, two code paths for the preset, a bigger change to a security-sensitive area. It also still needs the
  folders for Balanced.

**B. Where the GitHub 30 s limit and the skip key live.**
- B1 (chosen): in the runner (`connect-terminal.ts`), which sees the phases: no code yet, code shown, paste. Two timers
  (code, approval) and a skip watcher. The shell only maps exit codes.
- B2: in the shell, around the whole `runner connect` call. Rejected: the shell cannot tell "no code yet" from "waiting
  for approval", and a shell key-reader would fight the runner for the terminal during the AI paste.
- `LoginSession` (shared with the web sign-in) is **not** changed: connect-terminal cancels the session itself.

**C. The skip key.**
- C1 (chosen): **S** (either case) as one key press, no Enter. In bash: `read -r -s -n 1 -t 1 </dev/tty`, which keeps
  Ctrl+C as SIGINT. In the runner: raw mode on stdin; `\x03` (Ctrl+C) restores the terminal and exits 130. The shell
  treats exit 130 from `runner connect` as Ctrl+C and stops the install (exit 130), so Ctrl+C keeps its meaning.
- C2: "type s and press Enter" everywhere. Simpler, but the card's example says "Press S". It is used only at the AI
  paste prompt, where a line is being read anyway.

**D. Progress states.**
- D1 (chosen): extend the existing enum with `waiting`, `skipped`, `off`. Map the card's words onto the existing ones
  for the rest (started = `start`, done = `ok`, failed = `fail`). Add an optional `limitSeconds` to the report (only with
  `waiting`), so the browser can say "at most 5 minutes".
- D2: a new parallel `state` field. Rejected: two fields that say the same thing, and the wizard already lists `status`.

## 4. Recommendation and design

### 4.1 Step order (linux.sh and macos.sh `main()`)

```bash
  step "Pairing with ${APP_NAME}"; pair_runner
  step "Choosing your code folder"; add_repo_folders
  step "Setting local permissions"; set_local_permissions          # macOS: ; docker_later_hint
  step "Installing GitHub's sign-in tool"; install_gh
  step "Installing the PDF renderer"; install_pdf_renderer
  step "Sign in to your AI"; sign_in_to_claude
  step "Connect your code"; connect_code
  step "Starting the runner and checking everything"
```

- The step title "Setting local permissions" stays (the app maps it to its `policy` line; other UAT cards and tests use
  it). The question inside it is "Choose how careful to be", as today.
- `STEP_TOTAL` stays 18 (Linux) and 19 (macOS); the render test counts the steps.
- Keep the step lines exactly as they are, only moved. Other UAT round 1 cards also touch these lines, so merge
  conflicts are likely: keep their wording.

### 4.2 Shell: one wait helper (common.sh, next to `interactive`)

```bash
# ---- waits: what it waits for, the longest it waits, and the key that skips it ----------------------------------------
# A skip (S) and a time limit both end the wait and the installer goes on; the summary lists the step with how to finish it.
# Ctrl+C still stops the whole installation.
SKIPPED=()          # "Step: how to finish it later", printed by summary
WAIT_RESULT=""      # done | skipped | timeout

# human_secs 30 -> "30 seconds"; 300 -> "5 minutes"
human_secs() { … }

# read_skip_key: 0 when S was pressed within about one second. Without a keyboard it only waits the second.
# Tests replace it (like wait_enter and read_answer in macos.sh).
read_skip_key() {
  local k=""
  if interactive; then
    read -r -s -n 1 -t 1 k </dev/tty 2>/dev/null || true
    case "${k}" in s|S) return 0 ;; esac
    return 1
  fi
  sleep 1
  return 1
}

# wait_line <what> <seconds>: the one line every wait starts with, and the `waiting` report.
wait_line() {
  say "    Waiting for $1 (at most $(human_secs "$2")). Press S to skip."
  report "${CURRENT_STEP}" waiting "$1" "$2"
}

# step_skipped <why> <how to finish later>: a step (or part of one) that did not happen; the installer goes on.
step_skipped() {
  warn "Skipped ($1). Later: $2"
  SKIPPED+=("${CURRENT_STEP}: $2")
  report "${CURRENT_STEP}" skipped "$1"
}

# step_off <why>: a step the person switched off with a flag.
step_off() { note "Off: $1"; report "${CURRENT_STEP}" off "$1"; }

# wait_until <what> <seconds> <later> <check…>: runs the check about once a second until it passes (0), S is pressed
# (1, WAIT_RESULT=skipped) or the time runs out (1, WAIT_RESULT=timeout). Counts both loops and SECONDS, so a stubbed
# sleep cannot make it endless and a slow check cannot make it longer than the limit.
wait_until() {
  local what="$1" limit="$2" later="$3" n=0 end=$((SECONDS + $2))
  shift 3
  wait_line "${what}" "${limit}"
  while [ "${n}" -lt "${limit}" ] && [ "${SECONDS}" -lt "${end}" ]; do
    if "$@"; then WAIT_RESULT=done; return 0; fi
    if read_skip_key; then WAIT_RESULT=skipped; [ -n "${later}" ] && step_skipped "you pressed S" "${later}"; return 1; fi
    n=$((n + 1))
  done
  if "$@"; then WAIT_RESULT=done; return 0; fi
  WAIT_RESULT=timeout
  [ -n "${later}" ] && step_skipped "nothing came within $(human_secs "${limit}")" "${later}"
  return 1
}

# wait_program <what> <seconds> <later> <outfile> <command…>: runs a program that waits by itself (runner ready --wait)
# in the background, stops it on S or at the limit. Its output goes to <outfile>; its exit code is in WAIT_RC.
wait_program() { … same loop, with `kill -0 "${pid}"` as the check; on S or the limit `kill "${pid}"`; then
                 `wait "${pid}"` for WAIT_RC … }
```

`report` gets an optional 4th argument, `limitSeconds`. Add `,"limitSeconds":N` to the JSON only when it is a whole
number and the status is `waiting`. Keep `|| true`, so a report never stops the install. `app_report` maps the new
states for the desktop app: `waiting` → `running`, `skipped`/`off` → `ok` (the app knows only ok/failed/running).
Without this, an `off` Docker check would leave the app's tools line spinning.

`summary` (every branch except app mode): when `SKIPPED` is not empty, print

```
  Not finished yet; you can finish each one later:
    - Connect your code: guildwise-runner connect github --terminal (or Settings > Code hosting)
```

Print it right after the headline, before the warnings. Skips never change `FAILED`, the exit code or the
`summary done success` report (the server reads the detail `success` literally).

### 4.3 Each wait (shell)

- W5 `wait_until_connected`: `wait_until "the runner to connect to ${SERVER_URL}" 30 "" runner_connected`. Here
  `runner_connected` is the current `runner status | grep -q ', connected'`. On a skip or the time limit the existing
  warn line stays ("has not connected yet …"); it is not added to SKIPPED (the checks that follow say more).
- W6 `wait_for_projects`: `wait_program "your projects to be cloned and prepared" 900 "" <tmp> runner ready --wait 900`.
  On S: `PROJECTS_STATE=preparing` (exit 0, "carries on by itself", as for rc 4 today) and `report "Preparing your
  projects" skipped "you pressed S; it carries on by itself"`. Keep the existing line parsing of the output file.
- W7 `open_approvals_page`: `wait_until "the approvals page on this computer to start" 10 "" approvals_port_ready`.
  On a skip or the time limit, the existing note. The pairing-code question after it is a question (Enter skips), as now.
- W8 `setup_runner_docker`: `wait_until "the runner's user session to start" 10 "" as_runner test -S "/run/user/${uid}/bus"`,
  then the set-up tool as today.
- W9 `stop_legacy_runner`: `wait_until "the old runner to stop" 10 "" no_legacy_pids`, then the existing check (dies if it
  still runs, see 2.5).
- W10/W11 macOS Docker Desktop: replace the "press Enter to check again" loops with
  `wait_until "Docker Desktop to start" 600 "<docker_later_hint text>" desktop_docker_answers`. On a skip or the time
  limit: go on without Docker. Set `OPT_DOCKER=""` also for `--docker host`, because setup with `--docker host` and no
  answering socket would fail in `apply_root_choices`. Clear `OPT_ACCEPT_ROOT_EQ` with it. Keep the existing choice
  question "1) Install Docker Desktop now 2) Go on without Docker" (a question).
- W12 macOS Xcode CLT: `wait_until "the Command Line Tools installer to finish" 1800 "" xcode-select -p`; on a skip or
  the time limit, the existing `die` (see 2.5).
- Off: `--docker none` on a Mac (`wait_for_docker_desktop`) → `step_off "--docker none"` (replaces the note). Linux has
  no Docker step: in `apply_root_choices`, case `none`, add `report "Docker" off "<--docker none | chosen in setup>"`,
  and `report "Docker" ok "<mode>"` for the other modes. `GUILDWISE_SKIP_GITHUB=1` in `connect_code` and
  `GUILDWISE_SKIP_CLAUDE=1` in both sign-in functions → `step_off`/`report … off` instead of note/warn (keep the
  existing words on screen).

### 4.4 The two sign-ins (shell side)

New helper in common.sh, used by `connect_code` and by the `connect_supported` branch of `sign_in_runner_user`:

```bash
# The runner has the time limits and the skip key (connect --code-timeout).
connect_waits_supported() { local h; h="$(runner connect --help 2>/dev/null)" || true; case "${h}" in *"--code-timeout"*) return 0 ;; esac; return 1; }

# connect_step <ai|github> <what it waits for> <how to finish later>
connect_step() {
  local target="$1" what="$2" later="$3" rc=0
  report "${CURRENT_STEP}" waiting "${what}"
  if connect_waits_supported; then
    runner connect "${target}" --terminal </dev/tty || rc=$?
  else
    # an older runner release: no skip key; a short total limit instead of its 10 minutes
    say "    Waiting for ${what} (at most 3 minutes). This runner version has no skip key: it goes on by itself after that."
    runner connect "${target}" --terminal --timeout 180 </dev/tty || rc=$?
  fi
  case "${rc}" in
    0) step_ok "…done text as today…" ;;
    5) step_skipped "you pressed S" "${later}" ;;
    3) step_skipped "nothing came within the time limit" "${later}" ;;
    6) step_skipped "GitHub did not answer" "${later}" ;;
    130) say ""; exit 130 ;;                      # Ctrl+C in the runner's raw mode: stop the install, as before
    *) warn "Not done. Later: ${later}"; SKIPPED+=("${CURRENT_STEP}: ${later}"); report "${CURRENT_STEP}" fail "not signed in" ;;
  esac
}
```

- `later` for GitHub: `guildwise-runner connect github --terminal` (for a dedicated runner as today's hints do:
  `sudo -u ${RUNNER_NAME} -H ${RUNNER_HOME}/.local/bin/guildwise-runner connect github --terminal`), plus
  "or Settings > Code hosting in the app". For the AI: `… connect ai --terminal`, or the Workstations page.
- `what`: "GitHub's sign-in code, then your approval in a browser"; "you to sign in to your AI in a browser".
- A failed sign-in (denied, error) is reported `fail` but never stops the install. It is also listed in the summary.
- The no-keyboard branch stays (`interactive` false → step_warn today). Make it `step_skipped "no keyboard" "${later}"`.
- The menu question for `--runner-user current` (1/2/s, then the Claude TUI with /exit) stays as it is: it is a
  question, and `s` already skips. Only its "s" answer becomes `step_skipped`.

### 4.5 The runner: `connect <ai|github> --terminal`

**connect-terminal.ts**

```ts
/** Exit codes: 0 signed in, 2 failed or denied, 3 the approval took too long, 4 no keyboard, 5 skipped with S,
 *  6 no sign-in code came (GitHub did not answer). */
export const CONNECT_EXIT = { ok: 0, failed: 2, timeout: 3, noTty: 4, skipped: 5, noAnswer: 6 } as const;

/** How long the step waits for the link or device code, then for the approval or the pasted code. */
export const CODE_LIMIT_MS: Record<ConnectTarget, number> = { github: 30_000, ai: 60_000 };
export const APPROVAL_LIMIT_MS: Record<ConnectTarget, number> = { github: 5 * 60_000, ai: 10 * 60_000 };

export interface SkipWatch { readonly pressed: Promise<void>; stop(): void }

interface TerminalLoginDeps {
  …existing…
  /** How long to wait for the link or code (default CODE_LIMIT_MS[target]). */
  codeLimitMs?: number;
  /** How long to wait for the approval once the link is shown (default APPROVAL_LIMIT_MS[target]). Was the whole limit. */
  limitMs?: number;
  /** Starts watching for S; absent (tests, no keyboard): never pressed. */
  watchSkip?: () => SkipWatch;
  /** secret(question, signal): the paste prompt is closed when the time runs out or the step is skipped. */
  secret(question: string, signal?: AbortSignal): Promise<string>;
}
```

`oneTry` becomes a small race:
1. Print `Waiting for GitHub to give a sign-in code (at most 30 seconds). Press S to skip and connect your code later.`
   (AI: `Waiting for the sign-in link (at most 1 minute). Press S to skip and sign in later.`). Start the code timer and
   `watchSkip()`.
2. First prompt with a URL: clear the code timer and print the existing open-and-enter line. Then print
   `Waiting for your approval in the browser (at most 5 minutes). Press S to skip and connect your code later.`
   Start the approval timer.
3. `awaiting_code` (AI paste): stop the key watcher (the prompt reads the line). Ask
   `Paste the code the page shows, or type s and press Enter to skip (at most 10 minutes):` with an `AbortSignal`
   tied to the approval timer. Answer `s`/`S` → skipped. On a later re-ask, start the watcher again.
4. The code timer fires with no prompt: `session.cancel()` → `{ code: noAnswer, detail: 'GitHub did not answer within
   30 seconds' }` (AI: `the sign-in did not start within 1 minute`).
   The approval timer fires: `cancel()` → `{ code: timeout }`. S pressed: `cancel()` → `{ code: skipped }`.
   Always `await session.ended`, then stop the watcher and clear the timers.
5. Build the `LoginSession` with `limitMs = codeLimit + approvalLimit + 10_000`, only as an outer bound.

`runTerminalLogin`: ask "Try again?" only after `failed`. After `skipped`, `timeout` or `noAnswer`, print the line and
return at once. A time limit behaves like a skip, so it gets no retry question, which would be another open-ended wait.
Final lines:
- noAnswer: `Connect your code … GitHub did not answer within 30 seconds. Connect it later: guildwise-runner connect
  github --terminal, or in the app under Settings > Code hosting.`
- skipped / timeout: `Connect your code … skipped. Connect it later: …`

Never print or log the device code or the link anywhere but this terminal (as today).

**skip-key.ts (new, apps/runner/src/setup/)**: `terminalSkipWatch(input = process.stdin): SkipWatch`. It works only
when `input.isTTY`; otherwise `pressed` never resolves. It turns raw mode on and resumes the stream; `s`/`S` resolves
`pressed`; `\x03` restores raw mode off and calls `process.exit(130)`; anything else is ignored. `stop()` turns raw mode
off, removes the listener and pauses the stream, so the process can exit and readline can take over.

**prompt.ts**: `ask(question, mute, signal?)` passes `{ signal }` to `rl.question`; on abort it closes the interface and
resolves `''`. `Prompter.secret(question, signal?)`, optional, so `runSetup`'s callers are unchanged.

**cli.ts `connectCommand`**: new option `--code-timeout <seconds>` ("how long to wait for the sign-in link or code;
default 30 for github, 60 for ai"). `--timeout <seconds>` becomes "how long to wait for your approval once the link is
shown (default 300 for github, 600 for ai)". Pass `watchSkip: () => terminalSkipWatch()` when `process.stdin.isTTY`, and
`secret: (q, s) => terminalPrompter.secret(q, s)`. The `--code-timeout` text in `--help` is what the installer probes.

### 4.6 The progress contract (packages/shared/src/api/installer.ts)

```ts
/**
 * start: the step began; ok: done; warn: done with a warning; fail: failed (the install may go on); info: a note;
 * done: the summary; needs_you: the script stopped to ask the person at the PC;
 * waiting: the step waits for something outside the installer (detail: what, limitSeconds: the longest it waits);
 * skipped: the step did not happen (S pressed, a time limit, no keyboard, GitHub did not answer; detail: why);
 * off: the person switched the step off with a flag (e.g. --docker none).
 */
export const InstallerStepStatusSchema = z.enum([
  'start', 'ok', 'warn', 'fail', 'info', 'done', 'needs_you', 'waiting', 'skipped', 'off',
]);
```

- `InstallerProgressRequestSchema` and `InstallerStepSchema`: `limitSeconds: z.number().int().positive().max(86_400).optional()`.
- Server `appendInstallerStep`: store `limitSeconds` only with `status === 'waiting'` (same pattern as `reason` with
  `needs_you`). `InstallerStepEntry` gets the field; `toStep` copies it when it is a positive integer.
- Words for GWP-797: the card's started/waiting/done/skipped/failed/off are `start`/`waiting`/`ok` (or `warn`)/
  `skipped`/`fail`/`off`. The step that is "really at" is the last `start` or `waiting` without a later `ok`, `warn`,
  `skipped`, `fail` or `off` for the same step name. The sub-reports `Paired`, `Code folders`, `Docker`,
  `Connected` are not main steps.
- Nothing else in the report changes. No code, link or token goes in `detail` (only the fixed "what" sentences).

### 4.7 Files to change

| File | Change |
|---|---|
| apps/server/src/installer/templates/linux.sh | `main()` order (4.1) |
| apps/server/src/installer/templates/macos.sh | `main()` order; W10/W11/W12 through `wait_until`; `--docker none` → `step_off` |
| apps/server/src/installer/templates/common.sh | wait helpers, `report` 4th argument, `app_report` mapping, `connect_step`, W5-W9, Docker `off`/`ok` report, SKIP_* flags → off, `summary` "Not finished yet" list |
| apps/runner/src/setup/connect-terminal.ts | two timers, skip watch, exit codes 5/6, no retry after skip/time-out, wording |
| apps/runner/src/setup/skip-key.ts (new) | `terminalSkipWatch` |
| apps/runner/src/setup/prompt.ts | optional `AbortSignal` for `secret` |
| apps/runner/src/cli.ts | `connect --code-timeout`, new `--timeout` meaning, wiring |
| packages/shared/src/api/installer.ts | `waiting`, `skipped`, `off`; `limitSeconds` |
| apps/server/src/commands/installer.ts | store and return `limitSeconds` with `waiting` |
| docs/RUNNER.md | installer step order, the S key, the time limits, `connect --code-timeout`/`--timeout` |

`render.ts` needs no change (the templates are concatenated as they are).

### 4.8 Risks

- **Merge conflicts in the step list** with the other UAT round 1 installer cards and GWP-794/795 (PDF renderer). Move
  lines only; keep their words. Re-run the render test that counts `STEP_TOTAL`.
- **Raw mode and Ctrl+C.** While the runner watches for S, Ctrl+C reaches it as a byte, not a signal. `skip-key.ts`
  must turn it into exit 130, and the shell must exit on 130. Test both ends. Always turn raw mode off on every path
  (S, end, error, exit), or the person's terminal is left broken. Use `process.on('exit')` as the last guard.
- **sudo `use_pty`** (Ubuntu's default): `as_runner` may run the runner in sudo's own pty. Raw mode on stdin still works
  (sudo relays the keys). The exit code 130 passes through sudo. Check it once by hand on Ubuntu (manual test plan).
- **`read -n 1 -t 1` and pasted input**: a key typed during a wait other than S is swallowed. That is acceptable, and
  the line says which key works.
- **Older runner releases** (the server can offer an older runner than its templates): probe `--code-timeout`; fall
  back to `--timeout 180` with a stated limit and no key (4.4).
- **Docker skipped on a Mac with `--docker host`**: the install goes on without Docker. The summary's Docker hint says
  how to add it. This is a change from today's endless loop, on purpose (criterion 5).
- **Expert-mode order** (2.2) and **the two safety stops** (2.5): raised on the card for the BA.

## 5. Acceptance criteria → design

| Criterion | Where |
|---|---|
| After pairing the next question is "Choose how careful to be", before both sign-ins (Linux, Mac) | 4.1. With the default runner user and simple mode, "Choosing your code folder" asks nothing. Expert mode: the folder question first (2.2, on the card) |
| The level is saved before the first sign-in starts | 4.1: `set_local_permissions` (setup writes policy.json, then the root part) finishes before `sign_in_to_claude` |
| If the order cannot work, the card has the reason and an alternative first | 2.2 + card comment (code folders before the safety question) |
| Every wait prints what, the maximum and the skip key | 2.4 table; `wait_line` (shell) and the runner lines (4.5) |
| GitHub: no code in ~30 s → stops, says GitHub did not answer, how to connect later, goes on | `CODE_LIMIT_MS.github = 30_000`, exit 6, final line; `connect_step` case 6 → `step_skipped` and the next step |
| S at any wait → next step; summary lists skipped steps with how to finish | `wait_until`/`wait_program`/skip watch; `SKIPPED` + `summary` |
| A time limit behaves like a skip | `WAIT_RESULT=timeout` → `step_skipped`; runner exit 3/6, no retry question |
| Ctrl+C still aborts; the skip key is not Ctrl+C | bash `read -n1` keeps SIGINT; runner raw mode `\x03` → exit 130 → shell `exit 130` |
| Reports start / waiting / done / skipped / failed / off; `--docker none` is off | 4.6 enum; `step_off` (Mac Docker step), `report "Docker" off` (Linux), SKIP_* flags |
| Tests cover order, ~30 s limit, skip by key, skip by time-out, reported states | section 6 |

Exceptions: W9 and W12 (2.5) go on to the existing safety stop after a skip. This needs the BA's confirmation (asked on
the card).

## 6. Tests (the builder writes them; unit only)

Server (vitest, `runSh` from helpers/installer-sh.ts; override `report() { echo "report $*" >> "$STUB_LOG"; }`, as
installer-easy-setup does, because the curl stub does not log POSTs):

1. **Order** (new `installer-waits.test.ts`, or extend installer-render.test.ts): for `linux` and `macos`, stub every
   step function to log its name and run `main`. Assert `pair_runner < add_repo_folders < set_local_permissions <
   install_gh < install_pdf_renderer < sign_in_to_claude < connect_code < install_service`. In the same run, let the
   `set_local_permissions` stub write `$HOME/policy.json`, and let the `sign_in_to_claude` and `connect_code` stubs log
   whether it exists. Assert "policy present" for both (criterion 2).
2. **wait_until, skip by key**: `read_skip_key() { return 0; }` → returns 1, `WAIT_RESULT=skipped`, one `report …
   skipped`, SKIPPED has the line, the script goes on (echo after it prints).
3. **wait_until, time-out**: `read_skip_key() { return 1; }`, check always false, limit 3 → `WAIT_RESULT=timeout`,
   the check ran 4 times, `skipped` report. With `interactive() { return 1; }` and no stub (no TTY), it also ends
   (sleep is stubbed) → criterion "no TTY".
4. **Wait lines**: for each wait function (W5-W12 and `connect_step`), assert the printed line matches
   `/Waiting for .+ \(at most \d+ (seconds|minutes?)\)\. Press S to skip/` and the `waiting` report carries the seconds.
5. **connect_step exit codes**: a stub `runner` that prints the `--code-timeout` help and exits 0/5/3/6/2/130. Assert
   ok / skipped "you pressed S" / skipped "time limit" / skipped "GitHub did not answer" + the later command / fail
   with the install going on / exit 130. An old-runner stub without `--code-timeout` → `--timeout 180` and the stated
   limit line.
6. **Summary**: with SKIPPED set, every non-app branch prints "Not finished yet" and each line; `report summary done
   success` is unchanged; exit 0.
7. **Off**: macOS `wait_for_docker_desktop` with `--docker none` → `report Checking Docker off`. Linux
   `apply_root_choices` with policy `none` → `report Docker off`. `GUILDWISE_SKIP_GITHUB=1` → `off`. `app_report`
   maps waiting→running, skipped/off→ok.
8. **Projects**: `wait_program` with S → `PROJECTS_STATE=preparing`, exit 0.
9. **Progress route**: shared `installer-progress.test.ts` accepts `waiting`/`skipped`/`off` and `limitSeconds`,
   refuses `limitSeconds: 0` or 1.5. Server: `appendInstallerStep` keeps `limitSeconds` only with `waiting`, and
   `installerStatus` returns it (existing installer.test.ts pattern).

Runner (`connect-terminal.test.ts`, fake spawner as today, fake timers or ms limits):

10. GitHub, no prompt within `codeLimitMs` → exit 6, the line names "GitHub did not answer" and the later command, no
    "Try again?" asked, the process was killed.
11. S during the code wait (a fake `watchSkip` whose `pressed` resolves) → exit 5, no retry question.
12. Code shown, then S during the approval → exit 5. Code shown, no approval within `limitMs` → exit 3, no retry.
13. AI paste prompt: answer `s` → exit 5; the time limit during the paste aborts the prompt (signal) → exit 3.
14. The wait lines: the code wait line and the approval wait line have what, "(at most …)" and "Press S".
15. A denied approval still offers "Try again?" (the existing test stays green).
16. `skip-key.ts` with a fake TTY stream: `s` resolves; `\x03` calls the exit hook with 130 (inject `exit` for the
    test); `stop()` turns raw mode off.

Regression: the whole installer-*.test.ts set, apps/runner/test/installer-policy-seal.test.ts, connect-terminal
tests, the setup tests, and shared tests. E2E specs are not touched by this card. Testers keep the manual run: one
Linux and one Mac install with GitHub blocked. Confirm the order, the lines, S, Ctrl+C during a sign-in, the summary,
and that the terminal works normally afterwards.

## 7. Out of scope / follow-ups

- **Windows PowerShell** (`windows.ps1`): the office branch waits up to 15 minutes for the AI key ("This window waits
  for it.", L414-417) with no stated limit and no skip key, and waits 60 s for the port silently. The Linux part inside
  WSL gets this card's changes. A follow-up card is suggested on the backlog.
- The browser (Off/Skipped, "Your terminal is waiting for you: …"): GWP-797.
