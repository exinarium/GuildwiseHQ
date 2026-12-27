# Mac installer: a Mac without Docker Desktop gets stuck at "Checking Docker"

## Question

On macOS, the step "Checking Docker" (`wait_for_docker_desktop` in
`apps/server/src/installer/templates/macos.sh`) loops on "Docker Desktop is needed ... press Enter to check again" until
Docker Desktop answers. The only ways out are Ctrl-C or knowing `--docker none`. The owner now wants one clear question
instead: install Docker Desktop now, or go on without Docker (Enter = go on without Docker). The installer must also say
how to add Docker later. This replaces the owner's decision of 2026-11-21 that the Mac installer waits for Docker Desktop.

## Findings

### Where things happen today

| What | Where |
|---|---|
| The wait loop | `macos.sh` `wait_for_docker_desktop` (lines 83-96), called by `main` at step "Checking Docker" (line 195) |
| The owner comment to replace | `macos.sh` lines 75-78 |
| `wait_enter` (reads `/dev/tty`, tests replace it) | `macos.sh` line 80 |
| `interactive`, `ask_yn`, `ask_typed_yes`, `say`/`note`/`good`/`warn`/`step_ok`/`step_warn` | `common.sh` lines 84-155 |
| `OPT_DOCKER` (from `--docker` or `GUILDWISE_DOCKER`), validation (`--docker host` needs `--accept-root-equivalent`) | `common.sh` lines 165, 246, 312-316 |
| `desktop_docker_answers` (`_ping` on `~/.docker/run/docker.sock`) | `common.sh` line 1580 |
| `detect_docker` (Mac: `desktop` only when `/Applications/Docker.app` exists **and** it answers, else `none`) | `common.sh` line 1553 |
| `set_local_permissions`: runs `guildwise-runner setup` with `--docker <OPT_DOCKER>` (only when set) and `--docker-found <DOCKER_FOUND>` | `common.sh` lines 1724-1779 |
| `apply_root_choices`: reads `policy.json`'s `docker` and runs the root part (`guildwise-admin docker none/host ...`) | `common.sh` lines 1643-1684 |
| `policy_value docker` (prints `none` when the policy has no `docker`, fails when there is no policy) | `common.sh` line 1523 |
| `summary` (shared by Linux and macOS; the "ready" branch lists `WARNINGS` under "A few things to look at later") | `common.sh` lines 2043-2094 |

### The "running Docker" path (warning + typed acceptance) is not in the installer step

The warning and the typed acceptance the card says must stay unchanged are in the runner, not in `macos.sh`:
`apps/runner/src/setup/setup.ts` lines 389-411 (`MAC_DOCKER_WARNING`, then type `root-equivalent`; declining gives
`none`). On a fresh interactive Mac install, `dockerDefault` (`apps/runner/src/setup/choices.ts` line 224) picks `host`
only when the installer passed `--docker-found desktop`. "Checking Docker" only decides **whether we wait**. Once
`wait_for_docker_desktop` returns with Docker Desktop answering, the rest (detect -> `--docker-found desktop` -> warning ->
typed acceptance) is unchanged. So acceptance criteria 5 and 6 hold as long as the new code returns in the same state as
today's "Docker Desktop is running" exits.

### What "no Docker" gives today

- `--docker none`: the installer passes `--docker none` to setup; policy `docker: none`; `apply_root_choices` takes the
  `*` branch (`guildwise-admin docker none` for a dedicated user) and prints "Docker for the runner: none".
- No keyboard, no Docker Desktop (owner 2026-11-21): `OPT_DOCKER` stays empty, a `step_warn` is shown and the install goes
  on. Setup gets `--docker-found none`. On darwin `dockerOptionsFor` offers only `['none']` and `dockerDefault` gives
  `none` (covered by `apps/runner/test/setup.test.ts` line 42). Same policy and same root step as `--docker none` on a
  fresh install.

### How Docker can be added later (checked in the runner CLI)

- Running the installer again **without flags** does not add Docker: on a re-run `dockerDefault` keeps the sealed choice
  (`current.setupDone` -> `current.docker`, `choices.ts` line 229), and the guided setup the installer uses does not show
  the Docker item. The existing non-interactive hint "install it ... and run the installer again" is therefore
  incomplete.
- `guildwise-runner setup` on its own only writes `policy.json` and **prints** the root steps for `guildwise-admin`
  (`apps/runner/src/setup/command.ts` line 54). Without the installer's `--docker-found`/`--docker-socket` hints it offers
  only `none` on a Mac (`dockerOptionsFor`, `choices.ts` line 210). This is not usable for a plain user.
- What works end to end: start Docker Desktop, then run the installer again with
  `--docker host --accept-root-equivalent`. `wait_for_docker_desktop` finds Docker answering. `detect_docker` gives
  `DOCKER_SOCKET=~/.docker/run/docker.sock`. Setup gets `--docker host --accept-root-equivalent --docker-socket ...`, sees
  a change from `none` and prints `MAC_DOCKER_WARNING` (setup.ts line 389). `apply_root_choices` then runs
  `guildwise-admin docker host --desktop-socket ...`. This is the scripted form the help page already documents
  (workstations-and-installer.md line 277). The install link expires after 30 minutes, so the person copies a new macOS
  command on the Add a workstation page. A fresh link from the same account keeps the same workstation (`pair_runner`,
  `common.sh` lines 1113-1125). The command shape is `curl -fsSL '<url>' | bash` (`render.ts` line 228), so the flags go
  after `| bash -s --`.

### Tests today

`apps/server/test/helpers/installer-sh.ts` (`runSh`, `shHome`) renders the real installer (`renderBash`, `os: 'macos'`),
keeps everything before `main "$@"` and runs a bash snippet with stubbed functions and programs. Existing Mac tests are in
`apps/server/test/installer-release.test.ts` lines 711-739:

- "waits for Docker Desktop ... until _ping answers" stubs `interactive` and `wait_enter`. It **will break** with the new
  question and must be rewritten (see Tests).
- "--docker none skips the wait; without a keyboard it never loops (host stops with the link)" must keep passing as it is.

`installer-app-mode.test.ts` `mainWithFailingDoctor` stubs every step function of `main`. A new function called from
macOS `main` should be added to that list so the test stays hermetic.

## Options

### A. How to ask

1. **`ask_yn "Install Docker Desktop now?" n`**: reuses the helper, Enter = no. But "no" has to be spelled out as "go
   on without Docker", and `ask_yn` reads `/dev/tty` directly. Tests cannot feed an answer (no tty under vitest), so the
   Enter default and the "1" path cannot be tested through the real code.
2. **A numbered two-choice prompt through a one-line keyboard reader** (`read_answer`, defined in `macos.sh` next to
   `wait_enter`, same pattern): `1) Install Docker Desktop now   2) Go on without Docker   [2]:`. Both choices are named
   on screen. Tests replace `read_answer` and `wait_enter` with versions that read stdin (`runSh` has `stdin`). The real
   decision logic (Enter, `1`, `2`, garbage, EOF) is then exercised. This matches the runner's own `1) ... 2) ...` choices.

**Choose 2.**

### B. What "go on without Docker" sets

1. **Set `OPT_DOCKER=none`**: the literal reading of "exactly as `--docker none`". Risk: on a **re-run** of a Mac
   already set up with Docker Desktop (`host`), where Docker Desktop is just not started, pressing Enter (the default)
   makes setup ask to type `change-docker`. Enter declines, setup throws, and the install dies at step 17 of 19 with
   "guildwise-runner setup did not finish". The default answer then leads into a failure, which is the kind of trap this
   card removes.
2. **Leave `OPT_DOCKER` empty and go on**, exactly like the owner-approved no-keyboard path. On a Mac being set up
   (the card's case) the result is the same as `--docker none`: setup sees `--docker-found none`, offers and defaults to
   `none` only, policy `docker: none`, and `apply_root_choices` runs the same `none` branch. On a re-run of a machine
   that already has Docker, its sealed choice is kept and nothing dies.

**Choose 2.** The runner's Docker setting ends as `none` on every Mac where Docker was never chosen, which is the case
the card describes. No new runner setting is introduced. A machine that already chose Docker is never silently switched
off.

### C. `--docker host` given at the keyboard, Docker Desktop missing

The person asked for Docker by flag. Offering "go on without Docker" would contradict that flag, and the Card Brief says
to keep `--docker host` as it is. **Keep today's wait loop for `OPT_DOCKER=host` only.** That person knows the options
(they typed one), so it is not the hidden-option trap. The no-keyboard `--docker host` path stays a `die` with the link.

### D. Where the "add Docker later" text goes

The summary is shared with Linux, so adding a Mac branch inside it is awkward. **Add a macOS function
`docker_later_hint`, called in `main` right after `set_local_permissions`.** When `policy_value docker` is `none`, it
emits one `warn`. `warn` prints it under "Setting local permissions" and the summary's "A few things to look at later"
lists it again. This is the existing pattern for every step warning. It covers `--docker none`, the new "go on without
Docker" and the no-keyboard path alike. It prints nothing when the policy has Docker or there is no policy (setup was
skipped), and nothing for `app_install` (the desktop app has its own screens; out of scope).

## Design (for the builder)

### 1. `apps/server/src/installer/templates/macos.sh`

Replace the comment at lines 75-78 with the new behaviour, for example:

```bash
# Docker on a Mac (owner 2026-12-27, replaces 2026-11-21): Docker Desktop is used when it answers. Without it the
# installer asks once: install Docker Desktop now (shows the link, checks again on Enter, then asks again) or go on
# without Docker (Enter); going on leaves the Docker choice to setup, which gives a Mac without Docker Desktop none.
# --docker none skips the question; --docker host waits for Docker Desktop. Without a keyboard: --docker host stops with
# the link; otherwise the runner gets no Docker (an unattended run never asks). Not yet tested on hardware.
```

Keep `wait_enter`. Add a reader next to it and the choice function (bash 3.2: `read -r -p` is fine; no `-i`, no
namerefs, no `${x,,}`):

```bash
# Reads one answer at the keyboard into ANSWER; fails without one.
read_answer() { ANSWER=""; read -r -p "$1" ANSWER </dev/tty; }

# docker_desktop_choice: 0 = install Docker Desktop now; 1 = go on without Docker (Enter, 2, or no answer at all).
docker_desktop_choice() {
  while :; do
    read_answer "    1) Install Docker Desktop now   2) Go on without Docker   [2]: " || return 1
    case "${ANSWER}" in
      1) return 0 ;;
      ''|2) return 1 ;;
      *) say "    Type 1 or 2 (Enter goes on without Docker)." ;;
    esac
  done
}
```

New `wait_for_docker_desktop`. The first three exits are unchanged character for character:

```bash
wait_for_docker_desktop() {
  [ "${OPT_DOCKER}" = none ] && { note "Docker skipped (--docker none)."; return 0; }
  desktop_docker_answers && { good "Docker Desktop is running"; return 0; }
  if ! interactive; then
    [ "${OPT_DOCKER}" = host ] && die "Docker Desktop is needed: ..." "Or run the installer with --docker none."   # unchanged
    step_warn "No Docker Desktop: the runner gets no Docker (...)"                                               # unchanged
    return 0
  fi
  if [ "${OPT_DOCKER}" = host ]; then        # Docker asked for by flag: wait for it, as before
    while ! desktop_docker_answers; do
      say "    Docker Desktop is needed: install it from ${DOCKER_DESKTOP_URL}, start it, then press Enter to check again."
      wait_enter || die "No keyboard to wait on." "Install Docker Desktop, then run the command again."
    done
    good "Docker Desktop is running"; return 0
  fi
  say "    Docker Desktop was not found. Docker lets agents run their work in isolated containers; you can add it later."
  while :; do
    if ! docker_desktop_choice; then
      step_ok "Going on without Docker (the end of the installer says how to add it later)"
      return 0
    fi
    say "    Install Docker Desktop from ${DOCKER_DESKTOP_URL} and start it, then press Enter to check again."
    wait_enter || true                       # no answer: check once more, then the question (Enter default) again
    desktop_docker_answers && { good "Docker Desktop is running"; return 0; }
    say "    Docker Desktop is not answering yet."
  done
}
```

- "Go on without Docker" does **not** set `OPT_DOCKER` (option B2). Leave a one-line comment saying why: a re-run keeps
  a Docker choice already made, and a fresh Mac gets `none` from setup.
- Every exit of the loop is reachable with Enter alone, and EOF on the tty also ends as "go on without Docker". There is
  no `die` and no endless loop.
- The "installed but not answering" case goes through the same question: `desktop_docker_answers` is the only test, as
  today.

Add the hint function and call it in `main` after `set_local_permissions`:

```bash
# The runner has no Docker: say how to add it later (listed again in the summary).
docker_later_hint() {
  app_install && return 0
  [ "$(policy_value docker 2>/dev/null)" = none ] || return 0
  warn "No Docker for the runner. To add it later: install Docker Desktop from ${DOCKER_DESKTOP_URL} and start it, then copy a new macOS command on ${SERVER_URL}/workstations (Add a workstation) and run it with  | bash -s -- --docker host --accept-root-equivalent  in place of  | bash  at its end. This computer stays the same workstation."
}
...
  step "Setting local permissions"; set_local_permissions; docker_later_hint
```

`STEP_TOTAL` stays 19 (no new step). Keep the wording plain; small changes are fine, but keep the command and the link
exact.

### 2. Help text

- `apps/web/src/help/articles/workstations-and-installer.md` line 277: replace "...and waits for you to install it from
  https://www.docker.com/products/docker-desktop/ if it is missing." with the new behaviour: without Docker Desktop the
  installer asks once (install now: shows the link and checks again; or go on without Docker, the Enter default;
  `--docker none` skips the question). Then add **how to add Docker later on a Mac installed without it**: install and
  start Docker Desktop, copy a new macOS command on the Add a workstation page and run it with
  `| bash -s -- --docker host --accept-root-equivalent` in place of `| bash`; the computer keeps its workstation, and
  setup shows the folder-sharing warning. If a test checks the help anchors or text (`installer-help.test.ts`,
  `apps/web` help tests), run them.
- `docs/RUNNER.md` line 962, last-but-one sentence ("Without Docker on a Mac the installer stops ..."): same update
  (documentation only).
- `apps/web/src/help/pageHelp.ts` has no Docker text and does not change.

### 3. Data model / API

None. No new flag, no new environment variable, no new runner setting, no server or runner code change. Windows and
Linux templates are untouched (`common.sh` is untouched too; everything new lives in `macos.sh`).

## Tests (unit, vitest, `apps/server/test`)

Put them in the existing `describe('macOS: Docker Desktop and the Command Line Tools ...')` block in
`installer-release.test.ts`, or in a new `installer-mac-docker.test.ts` using `runSh(setup, script, { os: 'macos', ... })`.
Stubs for the keyboard: `interactive() { return 0; }`,
`read_answer() { ANSWER=""; printf '%s' "$1"; read -r ANSWER; }` and `wait_enter() { read -r _; }`, with answers given
through `stdin`. `desktop_docker_answers` is a counter stub, as in the existing test.

1. **Question and Enter default (AC 1, 2)**: Docker never answers, stdin `"\n"`. Expect the sentence (`isolated
   containers`, `add it later`), both choices (`Install Docker Desktop now`, `Go on without Docker`), `Going on without
   Docker`, exit 0, and `OPT_DOCKER` still empty (echo it after the call). Same with stdin `"2\n"`. Same with **empty
   stdin (EOF)**: it must go on, not hang and not die.
2. **Result = Docker none (AC 3)**: after step 1 in the same script, run `set_local_permissions` with the
   `STUB_SETUP` stubs of `installer-easy-setup.test.ts` (`detect_docker` stubbed to `none`, `runner` logging). Expect the
   `runner setup` line to contain `--docker-found none` and no `--docker host|rootless|shared`. That setup then gives a
   Mac `none` is already covered by `apps/runner/test/setup.test.ts` line 42 (`init({}, policy(), 'darwin').docker`
   is `none`). Also call `docker_later_hint` with `policy_value() { echo none; }` and `app_install() { return 1; }`:
   expect the `--docker host --accept-root-equivalent` text and the Docker Desktop link. With
   `policy_value() { echo host; }` expect no hint.
3. **Install, then re-check, question again (AC 4, 5)**: stdin `"1\n\n1\n\n"`, `desktop_docker_answers` true from the
   4th call. Expect the download link printed, `Docker Desktop is not answering yet`, the two choices shown twice, then
   `Docker Desktop is running`, exit 0. A second case, stdin `"1\n\n\n"` with Docker never answering: the link, one
   re-check, then Enter at the second question goes on without Docker.
4. **Docker already running (AC 6)**: `desktop_docker_answers() { return 0; }`. Expect `Docker Desktop is running`, no
   `Go on without Docker`, and nothing read (stdin empty). The warning and the typed acceptance after it are the runner's
   and stay covered by its own tests.
5. **`--docker none` and no keyboard unchanged (AC 7, 8)**: keep the existing test "--docker none skips the wait; without
   a keyboard it never loops" as it is. Add assertions that neither run prints `Go on without Docker`. Add `--docker host
   --accept-root-equivalent` at the keyboard with Docker answering on the 2nd check: the old wait message, no question.
6. **Rewrite** the existing "waits for Docker Desktop: shows the link, rechecks on Enter until _ping answers" test. It
   becomes case 3 (it now needs an answer `1` at the question).
7. Add `docker_later_hint` to the stubbed step list in `installer-app-mode.test.ts` `mainWithFailingDoctor`.

Run `pnpm --filter <server package> test` (or `npx vitest run test/installer-*.test.ts` in `apps/server`), and the
`apps/web` help tests if the article has text tests. No E2E spec changes are needed.

## Acceptance criteria -> design

| Acceptance criterion | Design | Test |
|---|---|---|
| One question, both choices, one sentence (not installed / not answering) | `wait_for_docker_desktop` + `docker_desktop_choice`; `desktop_docker_answers` covers both cases | 1 |
| Enter chooses "go on without Docker" | `''|2) return 1`; EOF also returns 1 | 1 |
| "Go on" finishes, connects, Docker setting none | returns 0 with `OPT_DOCKER` empty -> setup `--docker-found none` -> `none` (as with `--docker none` / no keyboard); connection steps unchanged | 2 (+ runner `setup.test.ts`) |
| "Install" shows the link, re-checks, asks again with the same default | the loop after choice 1 | 3 |
| Docker answers after "install" -> existing running-Docker path | returns via `good "Docker Desktop is running"`, same state as today | 3 |
| Docker already running unchanged | second line of the function unchanged | 4 |
| `--docker none` never shows the question | first line unchanged | 5 |
| No keyboard unchanged | the `! interactive` block unchanged | 5 (existing test) |
| End summary says how to add Docker later | `docker_later_hint` -> `warn` -> summary "A few things to look at later" | 2 |
| Help page says how to add Docker later on a Mac | `workstations-and-installer.md` line 277 (+ `docs/RUNNER.md`) | review |
| Automated tests for 1, 2, 3, 5 | tests 1-6 above | |

## Risks

- **Re-run on a Mac that already has Docker Desktop (`host`) while Docker Desktop is not started**, with "go on": the
  sealed `host` choice is kept (option B2). `apply_root_choices` then runs `guildwise-admin docker host --desktop-socket`
  as today's no-keyboard re-run does. No new risk, but it is untested on hardware, like the rest of the Mac path.
- **The summary lists the no-keyboard path's old warning and the new hint together.** The old warning says "run the
  installer again", and only the new hint names the flags. Leave the old text as it is: AC 8 says unchanged. Both point
  the same way.
- **Bash 3.2**: only `read -r -p`, `case` and `while :` are used. Do not use `read -i`, `${var,,}`, `declare -n` or
  `mapfile`.
- **A test that hangs** if a stub is missing: always stub `read_answer` and `wait_enter` in Mac Docker tests. The real
  ones read `/dev/tty`, which fails fast under vitest; that ends as "go on", not a hang.
- **Wording of the add-later command**: the flags must go after `bash -s --`. Plain `| bash --docker ...` would make bash
  read `--docker` as its own option.
