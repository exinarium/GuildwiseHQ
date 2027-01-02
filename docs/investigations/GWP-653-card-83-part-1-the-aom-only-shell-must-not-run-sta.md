# GWP-653: the aom-only shell runs no startup file, BASH_ENV/ENV file or imported function (card 83, part 1)

Design for a security bug in `apps/runner`. The fix was already designed in GWP-638 and built in commit `0c1030bfc` (on top of GWP-623, `b001537dc`). This report checks that build against this card's acceptance criteria, names what is still missing, and designs the small remaining change.

## 1. The question

The aom-only shim (`aomOnlyPrologue` inside `shellShimScript`, `apps/runner/src/sandbox/harness-sandbox.ts`) must start the checked command with `--noprofile --norc -p`, never with `-l`, and without `BASH_ENV`, `ENV` or `BASH_FUNC_*`. Login and interactive call forms (`-l`, `-lc`, `--login`, `-il`) must still be accepted. Each case needs a real-bash test that proves the planted code does not run and `aom` does. How much of this is already in the code, and what is left?

## 2. Findings

### 2.1 What is already built (GWP-638, verified in the code at the base commit)

| Card requirement | State | Where |
|---|---|---|
| The real shell is started with `--noprofile --norc -p`, from the checked values only, never the caller's arguments | Done | `harness-sandbox.ts:430-433` (`set -- --noprofile --norc -p -c "$aom_cmd"` and the trusted-script form) |
| `-l` / `--login` / `-lc` / `-cl` accepted and dropped | Done | `harness-sandbox.ts:423-424` |
| `BASH_ENV`, `ENV` removed; `SHELLOPTS`, `BASHOPTS` and every `BASH_FUNC_*` passed to the nested bwrap as `--unsetenv` | Done | `harness-sandbox.ts:436-440`, eval line `:367-368` |
| `BASH_FUNC_` names with the `%%` suffix (and the old `()` form, and a name with a quote and a space) | Done and tested | `aom-only-shell.test.ts:320-349` asserts `--unsetenv BASH_FUNC_aom%%` etc. in the recorded bwrap argv. The planner's gap (b) is closed. |
| The shim's own interpreter is privileged (`#!<bash> -p`), so a function named `exec`/`shift`/`eval` cannot take over the check | Done and tested | `harness-sandbox.ts:371`, test `:360-368`, the hostile env in `:237-250` |
| The box launcher of an aom-only session is the real bash with `--noprofile --norc -p` | Done and tested | `wrapInHarnessSandbox` `:483-497`, `launcherIsBash` `:502-506`; real-bwrap test `:570-640` |
| The CLI env of an aom-only session is stripped by GWP-623's `stripShellStartupEnv` (one helper, no copy) | Done and tested | `harness-session.ts:193`, Codex `shell_environment_policy` in `codex.ts`; `aom-only-env-strip.test.ts` |

I ran `aom-only-shell.test.ts` and `aom-only-env-strip.test.ts` at the base commit: 69 passed, 6 skipped. The skipped ones are the real-bwrap describes, which cannot start inside this design sandbox. They run on devbox and in CI where `bwrap` works.

### 2.2 Which runtimes use the aom-only shim

These go through `launchInHarnessSandbox` → `wrapLaunch` → `shellShimScript(…, aomOnly)`: Codex (role without `shell`, and chats, `codex.ts:1938`), the Claude Code chat (`claude-code.ts:2752`), and the opencode and Gemini CLI CEO read box (`opencode.ts:835`, `gemini.ts:1461`).

The card also lists the DevOps box launch and the macOS launch. **They do not use the aom-only shim, by design**:

- macOS: `launchMacScopedBox` refuses `aomOnlyShell` (`box/macos-launch.ts:234`). `macos-scoped-profile.test.ts:256` covers this.
- DevOps box (`harness-devops-box.ts`, `devops-launch.ts`): it uses the GWP-623 guard shell and never takes an aom-only shell (`harness-devops-box.ts:206`, `harness-devops-box.test.ts:183`).

So the shim fix "holds on Linux and macOS" in this sense: on Linux the shim enforces it, and on macOS an aom-only session cannot start at all. This card changes neither of those launchers (and `src/box` belongs to GWP-654).

### 2.3 Gap 1: `-il -c` and other combined login/interactive flags are refused

The parser accepts only `-l`, `--login`, `--noprofile`, `--norc` as separate words, and `-c`, `-lc`, `-cl` as the command flag. `-i`, `-il`, `-li`, `-ilc`, `-ic` and `-i -c` fall into `-*) aom_refuse`. The card says these forms must still be accepted (requirement 3, AC5 "-il", test plan "bash -il -c"). Today they fail closed (exit 126), so this is not a hole. It is a missing call form, and the AC needs it.

Accepting them does not widen what runs: the command text still has to pass `aom_valid`, and the real shell is still rebuilt as `--noprofile --norc -p -c "<checked text>"`. `-i` is dropped like `-l`, so the real shell is never interactive and never reads `~/.bashrc`.

GWP-623's guard shell (DevOps box) refuses `-i -c` (`guard-shell.test.ts:216`). That is a different shim with a different rule and lives in `src/box`. This card does not align it.

### 2.4 Gap 2: the startup-file tests do not prove `~/.profile` or `~/.bash_login`

`plantStartupFiles` writes **all** startup files into one home. A login bash reads only the **first** of `~/.bash_profile`, `~/.bash_login`, `~/.profile` that exists. I checked this with the host bash (5.3) in a temp home:

| Home holds | Command | Ran |
|---|---|---|
| all five files | `bash -lc true` | only `.bash_profile` |
| `.profile` and `.bashrc` only | `bash -lc true` | `.profile` |
| `.profile` and `.bashrc` only | `bash -il -c true` | `.profile` |
| `ENV=<file>` | `bash -c true` | nothing (bash reads `ENV` only when it is interactive in POSIX mode) |
| `ENV=<file>` | `bash --posix -i -c true` | the `ENV` file |

So even a broken shim that forwarded `-l` would pass the existing tests for `~/.profile` and `~/.bash_login`, because `.bash_profile` hides them. AC2 ("the same test passes for `~/.bashrc` and `~/.profile`") needs **one file per home**. Each case also needs a **control run** with the plain host bash that shows the planted file *does* run in a matching form. Without that, a test can pass even when it proves nothing.

The same applies to `ENV`: a `bash -c` never reads it, so the existing "`ENV` marker absent" check proves nothing on its own. What can be proven is that `ENV` and `BASH_ENV` are gone from the environment that `aom` (and anything it starts) receives, plus a control that shows the file runs when bash is in a mode that reads it.

### 2.5 Gap 3: "an exported function shadowing a command is not imported" is shown only for the real shell

The existing tests use a fake bwrap that **ignores** `--unsetenv`. So they show that the `-p` shells do not import functions, and the recorded argv shows that the `--unsetenv` words are there. No test shows end to end (without real bwrap) that a non-privileged bash started by `aom` does not get the function either. The real-bwrap describe shows this, but it is skipped wherever bwrap cannot start. A fake bwrap that honours `--unsetenv` (as `env -u`) closes this cheaply and with a real bash.

## 3. Options for gap 1

| | Option | Verdict |
|---|---|---|
| A | Keep refusing `-i` and combined forms | Fails AC5 and the test plan. Rejected. |
| B | A generic glob: any `-[ilc]+` word, command mode if it contains `c` | Works, but it needs extglob or a careful order of `case` patterns (`-`, `--`, `-x…`). That is easy to get subtly wrong in a security check. Rejected. |
| **C (chosen)** | Enumerate the accepted words in the two existing `case` arms | Readable, reviewable, the same style as today. Every other option still hits `-*) aom_refuse`. |

## 4. Design

### 4.1 `apps/runner/src/sandbox/harness-sandbox.ts`, `aomOnlyPrologue`

Change only the two parser arms (lines 423-424). Everything else stays byte for byte the same: `aom_valid`, the `file)` branch, `set --`, the strip and the eval.

```sh
while [ "$#" -gt 0 ]; do
  case "$1" in
    -l|-i|-il|-li|--login|--noprofile|--norc) shift ;;
    -c|-lc|-cl|-ic|-ci|-ilc|-icl|-lic|-lci|-cil|-cli) shift; [ "$#" -ge 1 ] || aom_refuse; aom_mode=c; aom_cmd="$1"; shift; break ;;
    -*) aom_refuse ;;
    *) aom_mode=file; break ;;
  esac
done
```

- `-i` alone with no command still ends with `aom_mode=""` and is refused, so the existing `['-i']` refusal tests (`aom-only-shell.test.ts:134`, `:373`) stay green unchanged.
- Still refused: `-x`, `-e`, `-s`, `-v`, `-o …`, `-O …`, `-r`, `--rcfile`, `--init-file`, `--posix`, `--restricted`, `--debugger`, `-` and `--`, and any combination that adds a letter other than `i`, `l`, `c` (`-ix`, `-lsc`, `-ilxc`).
- Update the doc comment at `:390-393`: "`-l`/`--login`/`-i` (alone or combined with `-c`) are accepted and dropped". Also add the GWP-653 reference.

### 4.2 Tests: `apps/runner/test/guard-shell-startup.ts`

Add one exported helper and let `plantStartupFiles` use it (no copy of the file text):

```ts
/** Writes one startup file into `home`; if it runs it leaves `ran-<name>` in `markerDir` and breaks PATH. */
export function plantStartupFile(home: string, markerDir: string, name: string, before = ''): void {
  writeFileSync(join(home, name), `${before}touch ${join(markerDir, `ran-${name}`)}\nexport PATH=/nowhere\n`);
}
export function plantStartupFiles(home: string, markerDir: string, before = ''): void {
  for (const name of STARTUP_FILES) plantStartupFile(home, markerDir, name, before);
}
```

The GWP-623 users of `plantStartupFiles` keep the same behaviour.

### 4.3 Tests: `apps/runner/test/aom-only-shell.test.ts`

All tests use the real host bash and no mock of it. Extend; do not rewrite existing `it`s.

**T1. More forms.** Extend `FORMS` (`:166`) with `['-il', '-c']`, `['-li', '-c']`, `['-ilc']`, `['-i', '-c']`, `['-i', '-l', '-c']`, `['--login', '-i', '-c']`. The three existing `it.each(FORMS)` tests then also cover, for each new form: aom runs with exact output and exit code 7, the four refusals return 126 with the exact text, and the recorder sees exactly `--noprofile --norc -p -c <text>`. Extend the `not.toMatch` at `:301` to `/ARG\[(-l|--login|-lc|-cl|-i|-il|-li|-ilc|-ic)\]/`.

**T2. One startup file per home, with a control** (new describe "GWP-653: each startup file alone"). In `beforeAll`, for each of `.bash_profile`, `.bash_login`, `.profile`, `.bashrc`, make `home-<name>` with **only** that file (`plantStartupFile`). Env: `{ PATH: bin:/usr/bin:/bin, HOME: home-<name> }` and no `SHLVL`.

- Control first, with the plain host bash (`realShellPath()`): for the three profile files `[real, '-lc', 'true']`; for `.bashrc`, `[real, '-i', '-c', 'true']` (stdin `'ignore'`; an interactive bash without a tty may print a job-control warning, so ignore stderr). Expect `ran-<name>` **present**. This proves the planted file would run.
- Then, for each form in `FORMS` (now including `-il -c`): clear the markers and run `shim [...form, 'aom card show']`. Expect exact output `AOM-ARG[card]\nAOM-ARG[show]\n`, code 0, and **no** marker.
- Refused with each startup file present, with and without `-l`: `shim ['-c', 'ls']`, `['-lc', 'ls']`, `['-il', '-c', 'ls']` give 126, the exact refusal text and no marker.

**T3. `BASH_ENV` and `ENV`, each on its own, with a control.** A stub `aom2` (or a second bin dir) that prints `AOM-ARG[...]`, then `BASH_ENV[$BASH_ENV]` and `ENV[$ENV]`.

- `BASH_ENV=<marker file>` only. Control: `[real, '-c', 'true']` leaves the marker. Shim, each form: the aom output has `BASH_ENV[]`, and no marker.
- `ENV=<marker file>` only. Control: `[real, '--posix', '-i', '-c', 'true']` leaves the marker (checked on this host). Shim, each form: `ENV[]`, and no marker.

**T4. An exported function shadowing a command, end to end** (gap 3).

- A fake bwrap that honours `--unsetenv`. It is the only place where a test bash runs without `-p` by design, so start it privileged:
  ```sh
  #!/bin/bash -p
  a=()
  while [ "$1" != -- ]; do [ "$1" = --unsetenv ] && { a+=(-u "$2"); shift; }; shift; done
  shift
  exec env "${a[@]}" "$@"
  ```
  (GNU `env -u` takes any name without `=`, so `BASH_FUNC_x%%` works. Check this once in the test with `env -u 'BASH_FUNC_x%%' true`.)
- A shim built with it, and an `aom` stub that is a **plain, non-privileged bash** (`#!/usr/bin/env bash`, resolved to the host bash through PATH) that uses `printf` and runs `ls >/dev/null`.
- Env: `'BASH_FUNC_printf%%': '() { touch <m>/ran-func-printf; }'`, `'BASH_FUNC_ls%%': '() { touch <m>/ran-func-ls; }'`, `'BASH_FUNC_aom%%': '() { touch <m>/ran-func-aom; }'`.
- Control: `[real, '-c', 'aom x']` with the same env (PATH holds the stub) leaves `ran-func-aom`, and the stub run directly leaves `ran-func-printf`. This proves bash imports them.
- Shim, each form, `aom x`: the stub's normal output, and no `ran-func-*`. That proves the functions never reached even a non-`-p` bash below the shim.

**T5. More refusals** (add to `:370-382`): `['-ix', '-c', 'aom']`, `['-ilx', '-c', 'aom']`, `['-lsc', 'aom']`, `['--posix', '-c', 'aom']`, `['--init-file', '/etc/passwd', '-c', 'aom']`, `['-', 'aom']`, `['-il']`. Each gives 126, no marker.

**T6. Real box (skipped where bwrap cannot start).** In the GWP-638 box test (`:550-557`), add `['/bin/bash', '-il -c']` and `['/bin/bash', '-ilc']` to the forms. `b.exec` (`:454-463`) puts the flag string unquoted into `exec ${via} ${flags} "$1"`, so the shell splits it into words, just as it does for `'-l -c'`.

### 4.4 Not changed

`aom_valid`, the trusted-script rule, the refusal text and exit code 126, the strip and the eval line, `wrapInHarnessSandbox`, `launcherIsBash`, `realShellPath`, `harness-session.ts`, the adapters, the guard shell (`src/box/guard-shell.ts`), the DevOps and macOS launchers. Nothing is loosened: the only new accepted words are the two letters `i` and `l` around `c`. They are dropped and never reach the real shell.

## 5. Acceptance criteria → design and tests

| AC | Design | Test |
|---|---|---|
| `~/.bash_profile` marker, `bash -lc 'aom …'`: marker absent, aom ran | GWP-638 (built), no `-l` reaches the real shell | T2 (one file per home, with a control); existing `:259` |
| Same for `~/.bashrc` and `~/.profile` | as above; `-i` dropped (4.1) | T2: `.profile` and `.bash_login` alone (the gap in 2.4); `.bashrc` with the `-i` control |
| `BASH_ENV`, and separately `ENV`: marker absent | GWP-638 `unset` and `--unsetenv` | T3 (each alone, `BASH_ENV[]`/`ENV[]` in aom's env, with a control) |
| Exported `BASH_FUNC_aom%%` / `BASH_FUNC_<cmd>%%` not imported, does not run | GWP-638 `-p` and `--unsetenv` | T4 (end to end through a non-`-p` bash, with a control); existing `:320` (argv) |
| Real shell gets `--noprofile --norc -p`, no `-l`, whatever was passed (`-l`, `-lc`, `--login`, `-il`) | 4.1 (accept `-i` and combined forms, rebuilt args unchanged) | T1 (recorder over every form) |
| Non-aom refused, with and without `-l`/`-lc` | `aom_valid` unchanged; `-*` still refuses everything else | T1, T2 refusals, T5 |
| aom works, incl. `bash -lc 'aom …'`; existing tests green | parser only grows | T1, T6, existing suites (section 7) |
| No other limit loosened | 4.4 | T5; existing refusal tests unchanged |

Requirement 4 ("aom keeps working on every runtime that uses it"): the runtimes in 2.2 all reach the shim through `wrapLaunch`, and none of them is changed. The per-runtime adapter tests and the real-bwrap tests stay the proof. DevOps box and macOS do not use the shim (2.2). The handoff should say so on the card.

## 6. Risks

- **A typo in the `case` list could lock out a form or let one through.** T1 runs every accepted form through the real shim and the recorder. T5 pins the near misses (`-ix`, `-lsc`, `-ilxc`).
- **`-i` controls are host-dependent.** An interactive bash without a tty prints "no job control" warnings, so check only the marker in the controls, never the output. If a CI host's bash does not read `.bashrc` under `-i -c` (it should: every bash ≥ 4 does), the control fails loudly instead of the test passing silently. That is the point of the control.
- **The fake bwrap in T4 runs `bash -p`.** `env` is `/usr/bin/env` (coreutils). On a non-GNU `env` without `-u` the T4 self-check fails, and the test should then `skip` with a reason, not pass.
- **Merge with GWP-654** (same group, `src/box`): no shared lines.

## 7. Test run for the builder

Unit only, each with `timeout`:
`pnpm -C apps/runner exec vitest run test/aom-only-shell.test.ts test/aom-only-env-strip.test.ts test/harness-sandbox.test.ts test/guard-shell-sandbox.test.ts test/guard-shell.test.ts test/devops-guard-shell.test.ts test/opencode-adapter.test.ts test/gemini-adapter.test.ts test/codex-adapter.test.ts test/claude-scoped-box.test.ts test/harness-devops-box.test.ts test/macos-scoped-profile.test.ts`, then the repo typecheck. The real-bwrap describes skip inside the build sandbox. Name them in the handoff so the tester runs them on devbox (T6 and the existing GWP-638 box tests).

## 8. Recommendation

The core fix is already built (GWP-638). Build only:

1. Accept `-i` and the combined `-i`/`-l`/`-c` words in the parser (4.1).
2. Add the `plantStartupFile` helper (4.2).
3. Add tests T1–T6. They make the startup-file, `ENV` and function proofs non-vacuous: one file per home, a control run for each case, and an end-to-end function check.

It is a small change (about 10 product lines and about 200 test lines).
