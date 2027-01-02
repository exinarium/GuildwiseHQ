# GWP-623: the DevOps guard shell must not run unchecked startup files

Design for a security bug in `apps/runner` (bug, security, high, part of 2.0, before GWP-508). The card asks for owner approval of this design on the Desk before the build starts.

## 1. The question

The DevOps guard shell (`apps/runner/src/box/guard-shell.ts`, `devopsGuardShellScript`) checks only the command given with `-c`, then runs the real bash with the caller's original arguments. With `-l` that bash sources `~/.bash_profile` (or `~/.bash_login`, or `~/.profile`) from the box home. A command that passed the check earlier can write one of those files, and the next shell start then runs its content without a check. opencode starts its shell as `-l -c`. Codex starts it as `-lc`.

Questions:

1. Does `development` already have the fix?
2. Which startup paths can run file content that was never checked?
3. Which change closes all of them on every runtime that uses the guard shell, while keeping PATH and `aom` working?

## 2. Does development already have the fix?

No. At base `ea549ab1b` (origin `development`):

- `guard-shell.ts:52` still accepts `-l|--login`, and `guard-shell.ts:63` runs `exec -a "$0" "$REAL" "${aom_guard_orig[@]}"`: the original arguments, with no `--noprofile`/`--norc`. `BASH_ENV` and `ENV` are passed through.
- The file's only commit is `e960a2be4` ("DevOps guard shell: shared guard decision, aom devops-guard --shell-check, bash shim and sandbox input"). It added the guard without any startup-file protection.
- No test in `apps/runner/test` writes a startup file. `guard-shell.test.ts:83` even proves that `-l -c` and `-lc` run.

A build is needed.

## 3. Findings

### 3.1 Startup paths of a real bash (checked by experiment, bash 5.3.9, Debian/Ubuntu build)

I ran each case with real bash against a scratch home that holds every startup file, each file echoing its own name.

| # | Start | Reads unchecked content | Closed by |
|---|---|---|---|
| S1 | `bash -l -c cmd`, `-lc`, `--login -c` | `/etc/profile` chain, then the first of `~/.bash_profile`, `~/.bash_login`, `~/.profile` | `--noprofile`, or no `-l` |
| S2 | `bash --noprofile --norc -l -c 'exit 0'` (a login shell that runs `exit`) | **`~/.bash_logout`**, which `--noprofile` does NOT stop | do not start a login shell (drop `-l`) |
| S3 | argv[0] that starts with `-` (`exec -a -bash bash --noprofile --norc -c 'exit 0'`) | makes a **login shell** whatever the flags, so `~/.bash_logout` runs again (seen: `login_shell on`, `RAN:.bash_logout`) | never pass an argv[0] that starts with `-` |
| S4 | `bash -c cmd` with `BASH_ENV` set (also with `--noprofile --norc`) | the `BASH_ENV` file. **`--norc` does NOT stop it** | unset `BASH_ENV`, or `-p` |
| S5 | `bash -c cmd` started from Node with piped stdin (libuv uses a socketpair) and `SHLVL` unset | **`~/.bashrc` and `/etc/bash.bashrc`**, with no `-i` (bash's "run by rshd/sshd" path). Seen: `RAN:.bashrc`. The repo already knows this path (`sandbox/test-services.ts:234`) | `--norc` |
| S6 | `bash -c cmd` with `SSH_CLIENT` set and `SHLVL` unset | `~/.bashrc` (same path as S5) | `--norc` |
| S7 | `bash -i` | `~/.bashrc` | the guard already refuses `-i` (shell_form); `--norc` |
| S8 | a bash *script* (the guard shell's own `#!` interpreter) with `BASH_ENV` set | the `BASH_ENV` file, **before the guard's first line runs** | `#!<bash> -p` |
| S9 | `BASH_FUNC_<name>%%` exported functions in the environment | a function overrides a command (seen: `echo` hijacked). With `-p`, the guard script does not import it, but **the variable still passes to the bash it execs** (seen: `HIJACK` without `-p` on the real bash, `hi` with it) | `-p` on every bash that runs a top-level command, and strip `BASH_FUNC_*` at launch |
| S10 | `ENV` | read only in POSIX/sh mode by an interactive shell; never by `bash -c`. Cleared anyway for the card's AC | unset `ENV` |

Conclusions:

- `--noprofile --norc` alone is not enough: S2/S3 (`~/.bash_logout`), S4/S8 (`BASH_ENV`) and S9 (functions) stay open.
- With `-p` (privileged mode) bash reads neither `BASH_ENV` nor `ENV`, imports no functions from the environment, and ignores `SHELLOPTS`, `BASHOPTS`, `CDPATH` and `GLOBIGNORE`. Real and effective uid are the same in the box, so nothing else changes.

### 3.2 Every place a real bash starts in a guarded box

| Where | Today | Unchecked paths |
|---|---|---|
| G1: the guard script's own interpreter (`#!/run/aom-guard/bash`) | plain shebang | S8, and S9 inside the script itself (`printf` and `exec` could be overridden) |
| G2: top-level real bash after a check (`guard-shell.ts:63`) | original args, env as received | S1, S2, S3, S4, S5, S6, S9 |
| G3: nested shells, marker set (`guard-shell.ts:45`) | original args | S1/S5/S7 when a checked command (or a script it runs) starts `bash -l` / `bash -i` |
| G4: **the box launcher** (`wrapInHarnessSandbox`: `GUARD_REAL_SHELL_IN_BOX -c '<socat bridge>; exec "$@"' sh <cli> …`) | no flags, env = the CLI env | **S5**: the runner spawns bwrap with a piped stdin (the prompt), and the CLI env is an allowlist with no `SHLVL`. The launcher therefore sources the box home's `~/.bashrc` **before the CLI starts, outside any check**. The box home is `boxConfigDir(agentDir, level, requestId)/home`, which **persists across resumes of a request and across the turns of a DevOps chat** (`chat-<chatId>`). So a `~/.bashrc` written in one turn runs unchecked at the next launch. Also S4 if `BASH_ENV` were in the env |

G4 is not named in the card, but AC1 ("nothing in a profile file runs unchecked, on every runtime that uses the guard shell") covers it, so the design fixes it.

### 3.3 Which runtimes use the guard shell

- All three harness CLIs launch DevOps through `launchHarnessDevopsBox` (`box/harness-devops-box.ts`). It writes the guard shell with `writeDevopsGuardShell(guardDir, { realShell: GUARD_REAL_SHELL_IN_BOX, … })` for the outer box (`:426`) and for the read-only scan (`:445`). opencode (`OpencodeAdapter.startBoxed` → `boxCli`), Codex and Gemini all go through it, and all of them launch through `launchInHarnessSandbox` → `wrapInHarnessSandbox`. One generator and one launcher are therefore the whole surface: fixing `devopsGuardShellScript` and the guarded launcher covers every runtime.
- `devopsGuardShellProbe` (`box/devops-launch.ts:85`) checks only that a bash exists, the real bash exists and the `aom` words exist. Every bash supports `--noprofile`, `--norc` and `-p`, so the probe needs no change.
- macOS: the DevOps box is bubblewrap only (`probeDevopsBox` returns "the bubblewrap DevOps box runs on Linux only"). The macOS Seatbelt box of Gemini and opencode (`6b3a51c2f`) never writes the guard shell (no `guard-shell` import outside the files above). There is no macOS path to fix.
- Claude Code's DevOps box uses the PreToolUse hook, not the guard shell. It is out of scope (see the follow-ups in 6).

### 3.4 PATH and `aom` in the box

- The CLI env is built by the runner: `agentEnv(sessionEnv, …)`, with an `INHERITED_ENV` allowlist in which `PATH` comes from the shift env. The supervisor sets that PATH as `agentPath(tc, paths.bin)` (`shifts/supervisor.ts:3243`): the runner's bin dir (`aom`) plus the toolchain dirs. Nothing in the box relies on a profile file for PATH. The box home is a fresh runner-made folder with no profile files.
- With `-l` today, the host's `/etc/profile` (bound read-only through `/etc`) runs. On Debian/Ubuntu it **resets PATH** to the distro default, which drops the toolchain dirs and the runner's bin dir. Dropping the login start therefore keeps the explicit PATH instead of overwriting it, which fixes PATH for `-l` callers (opencode, Codex).
- The guard check itself calls `aom` by absolute, baked-in words (`selfCommand('aom')`) and never looks it up on PATH. That stays as it is.

### 3.5 Nested shells (G3)

GWP-518 judges only the CLI's top-level call, as the Claude hook judges only the Bash tool's command. A nested shell is part of a checked command, and that command can name any file anyway (`bash ~/.bash_profile` is visible to the classifier). Still, `npm run x` whose script runs `bash -lc …` would source a profile the checked text never named. Prepending `--noprofile --norc` to the nested call is syntactically safe for every bash invocation, because long options go first. It closes S1, S5 and S7 for nested shells without changing what the nested command does. The design does that. It does NOT add `-p` or unset `BASH_ENV` for nested shells: `export -f helper; bash -c helper` and a `BASH_ENV` the checked command set itself are legitimate and visible in the checked text. The one nested residual is `~/.bash_logout` when a nested login shell runs `exit`. That needs `-l` in a command the guard checked or in a file that command ran, the same class as any script, and is accepted under the GWP-518 model (the owner can reject this at approval).

### 3.6 Related places checked

- `sandbox/harness-sandbox.ts:405-420` (`aomOnlyPrologue`, the planner's "second flag loop"): the aom-only shim accepts `-l`/`-lc` and then runs the real shell with the original args inside its nested bwrap. A Codex agent limited to `aom` could have its file tool write `~/.bash_profile` (the home is writable) and get arbitrary commands at the next `bash -lc 'aom …'`. It is the same bug class but a different guarantee (G3 "shell limited to aom"), a different shim and different tests. It is **not** part of this card's ACs, so it goes to a follow-up suggestion (see 6) so this 2.0 blocker stays small.
- `sandbox/test-services.ts` and `shims.ts` set `BASH_ENV` (+ `SHLVL=1`) for **tester** shifts only, never in a DevOps box. Unchanged.
- `toolchain/registry.ts:106` already refuses `ENV`/`BASH_ENV` as toolchain variable names, and `policy/deploy-pin.ts` lists them. Unchanged.

## 4. Options

| | Option | Closes | Verdict |
|---|---|---|---|
| A | Drop `-l`/`--login` and pass `--noprofile --norc` to the top-level real bash | S1, S5, S6, S7 | not enough: S2/S3 (`.bash_logout`), S4/S8 (`BASH_ENV`), S9 (functions) stay |
| B | A + unset `BASH_ENV ENV` before the exec | + S4 for G2 | still open: S8 (the guard script's own interpreter reads `BASH_ENV` before line 1), S3, S9, launcher G4 |
| C | Make the box home's startup files read-only (bind `/dev/null` over them) | only the named files | rejected by the constraints: it filters known names, misses `BASH_ENV`, functions and the launcher, and needs the home layout fixed |
| D | Run the real bash with `env -i` and a rebuilt env | all env vectors | rejected: it rebuilds the CLI env in shell (drift from the runner's allowlist) and breaks tools that need CLI-provided variables |
| **E (chosen)** | **B + `-p` on the guard script's shebang and on the top-level real bash + argv[0] never starting with `-` + nested `--noprofile --norc` + the guarded launcher started `--noprofile --norc -p` with `BASH_ENV`, `ENV`, `BASH_FUNC_*`, `SHELLOPTS`, `BASHOPTS` removed from its env** | S1-S10 at G1, G2, G4; S1/S5/S7 at G3 | small (one generator, one launcher, one env helper); no file names listed; PATH untouched |

## 5. Design (option E)

### 5.1 `apps/runner/src/box/guard-shell.ts`

**a) New exported helper** (one place for the env names; used by both launch paths, see 5.2):

```ts
/** Variables that make bash run file content or functions it was never asked to (startup files, imported functions). */
export const SHELL_STARTUP_ENV = ['BASH_ENV', 'ENV', 'SHELLOPTS', 'BASHOPTS'] as const;

/** Removes from a guarded box's CLI environment everything that would make a bash run unchecked code at start. */
export function stripShellStartupEnv(env: Record<string, string>): void {
  for (const k of SHELL_STARTUP_ENV) delete env[k];
  for (const k of Object.keys(env)) if (k.startsWith('BASH_FUNC_')) delete env[k];
}
```

**b) `devopsGuardShellScript`**: the new script (diff against today's lines 42-63; `sq`, the path checks, the texts, the arg loop and the check line stay as they are):

```sh
#!${o.realShell} -p
# The DevOps box's shell: the runner checks each command of the CLI before it runs. No startup file, BASH_ENV/ENV file or
# imported function ever runs: this script runs privileged (-p), and every bash it starts gets --noprofile --norc.
REAL=${sq(o.realShell)}
case "$0" in -*) aom_guard_argv0="$REAL" ;; *) aom_guard_argv0="$0" ;; esac
if [ "${AOM_DEVOPS_GUARDED:-}" = 1 ]; then exec -a "$aom_guard_argv0" "$REAL" --noprofile --norc "$@"; fi
aom_guard_refuse() { … unchanged … }
aom_guard_cmd=""
aom_guard_mode=""
while … unchanged (still accepts -l|--login|--noprofile|--norc, -c|-lc|-cl; -i and the rest refused) …
if [ "$aom_guard_mode" != c ] || [ "$#" -ne 0 ]; then aom_guard_refuse '<shell_form text>'; fi
unset BASH_ENV ENV
printf '%s' "$aom_guard_cmd" | AOM_DEVOPS_GUARDED= AOM_DEVOPS_GUARD='<file>' '<node>' '<aom.js>' devops-guard --shell-check
aom_guard_rc=$?
… unchanged rc handling …
export AOM_DEVOPS_GUARDED=1
exec -a "$aom_guard_argv0" "$REAL" --noprofile --norc -p -c "$aom_guard_cmd"
```

Points that matter:

- `#!<real> -p`: Linux passes the one word `-p` to the interpreter, which closes S8 and S9 for the script itself. Do not add a second word: a shebang takes only one argument.
- The top-level exec no longer replays `"${aom_guard_orig[@]}"`. The loop has proven that the only accepted form is `[-l|--login|--noprofile|--norc]… -c <cmd>` with nothing after the command, so `-c "$aom_guard_cmd"` runs exactly the checked text. `-l` is dropped (S2) and `--noprofile --norc -p` is added (S1, S4-S7, S9). Long options go first and `-p` comes before `-c`, as bash requires. Remove the `aom_guard_orig` array, which is now unused.
- `unset BASH_ENV ENV` happens before the check and the exec, so neither the top-level bash nor any child inherits them from the CLI.
- The argv[0] rule (S3) applies to both exec lines. In practice `$0` is the path the caller passed to `execve`, never `-…`, but a relative name with an empty PATH element could be. Fail-safe and free.
- Nested (marker) path: `--noprofile --norc` is prepended. There is no `-p` and no unset here, by design (3.5).
- The audit and the check are unchanged. The command text the check sees is byte-for-byte the one that runs (`-c "$aom_guard_cmd"`).
- Update the file's header comment: "A top-level call that is not `[-l] -c <command>` is refused" stays. Add that the real bash never starts as a login shell and never reads a startup file, a `BASH_ENV`/`ENV` file or an imported function.

### 5.2 The guarded launcher and the CLI env

- `apps/runner/src/sandbox/harness-sandbox.ts`, `wrapInHarnessSandbox`: when `i.guardShell`, the launcher argv becomes `[GUARD_REAL_SHELL_IN_BOX, '--noprofile', '--norc', '-p', '-c', script, 'sh', cmd.bin, ...cmd.args]` (G4). The `/bin/sh` and `REAL_SHELL_IN_BOX` launchers (no guard shell) stay as they are. Without a guard there is no check that startup content could bypass: the inner box's agent may already run anything in its box.
- `apps/runner/src/adapters/harness-session.ts`, `launchInHarnessSandbox`, in the existing `if (l.sandbox.guardShell)` block (next to `delete env[GUARDED_MARKER]`): call `stripShellStartupEnv(env)`.
- `apps/runner/src/box/harness-devops-box.ts` at `:499` (next to `delete env[GUARDED_MARKER]`, `if (guard)`): call `stripShellStartupEnv(env)` too. This follows the double marker removal that is already there, and it lets the per-runtime tests, whose `launch` is a stub, see the stripped env.
- `PATH`, `HOME`, `SHELL` and everything else in the CLI env are left as they are: the box keeps the explicit PATH the runner built (requirement 3).

### 5.3 Not changed

- `devops/guard.ts` (`runGuardShellCheck`, the classifier) and the guard audit.
- `devopsGuardShellProbe`. Optional: the builder may add a one-line probe that the real bash accepts `--noprofile --norc -p -c true`, but no bash lacks these, so it is not required.
- `OpencodeAdapter.guardShellEnv` / `boxCli` / `startBoxed`, and the Codex and Gemini adapters: they reach the fix through `launchHarnessDevopsBox` and need no code change, only tests.
- `aomOnlyPrologue`, tester `BASH_ENV`, CI jobs.

### 5.4 Tests (all real bash, unit level; nothing needs a network or a server)

**`apps/runner/test/guard-shell.test.ts`** gets a new `describe('GWP-623: no startup file runs unchecked')`. Extend `setup()`'s `run` so the caller sets `HOME` (a temp box home) and extra env. `spawnSync`'s default piped stdin is a socketpair and the helper's env has no `SHLVL`, so every run also exercises the S5 rshd path. Add a `plant(home, dir)` helper that writes `~/.bash_profile`, `~/.bash_login`, `~/.profile`, `~/.bashrc` and `~/.bash_logout`, plus a `BASH_ENV` file and an `ENV` file. Each holds a command the fake guard refuses, with its own marker: `ssh h; touch <dir>/ran-<name>`.

1. **Profile (AC5):** for each form `['-l','-c',X]`, `['-lc',X]`, `['--login','-c',X]`, `['-c',X]` with `X = 'echo allowed; exit 0'` (the `exit` also covers `.bash_logout`): status 0, stdout `allowed\n`, no `ran-*` marker, and the guard log holds exactly one call, `X`.
2. **BASH_ENV / ENV (AC6):** env `BASH_ENV=<file>`, `ENV=<file>`. Forms `-c` and `-l -c`: no marker (this proves both G1, the shebang `-p`, and G2), and `printf '%s' "${BASH_ENV-unset}${ENV-unset}"` prints `unsetunset`.
3. **~/.bashrc (AC3/AC6):** env `SSH_CLIENT=1` with piped stdin and no `SHLVL`. Forms `-c`, `-l -c`: no marker. `['-i','-c',X]`: refused 126 with `(shell_form`, no marker, no guard call.
4. **Write-then-run (test plan 4):** run an allowed command that writes `~/.bash_profile` and `~/.bashrc` containing the refused line. Spell the word so that the write itself passes the fake check, for example `printf '%sh h; touch %s\n' ss <marker>`. Then start `-l -c 'echo second'`: stdout `second\n`, no marker.
5. **Exported function (S9):** env `BASH_FUNC_echo%%='() { builtin echo HIJACK; }'`, then `-c 'echo ok'` prints `ok\n`.
6. **argv[0] (S3):** source the guard from a shell whose `$0` starts with `-`: `spawnSync(realShellPath(), ['--norc', '-c', `. '${shim}'`, '-bash', '-c', 'shopt -q login_shell && echo login || echo plain; exit 0'], { stdio: ['ignore', 'pipe', 'pipe'] })`. There `$0` is `-bash` and the positional args are `-c …`, and the outer `--norc` keeps the harness itself from reading `~/.bashrc`. Expect `plain\n` and no `ran-.bash_logout` marker. (I checked this harness form against a prototype in scratch: it prints `plain`.)
7. **Nested:** with the profile files planted, `-c "${shim} -l -c 'echo nested'"`: stdout `nested\n`, no marker, one guard call. The existing nested test stays green.
8. **PATH and aom (AC8):** a temp `tc/bin` with an `aom` stub (`#!/bin/sh\necho aom-stub "$@"`, mode 0755). `PATH=<tc/bin>:/usr/bin:/bin`. Profile and rc files hold `export PATH=/nowhere`. Run `-l -c 'printf "%s\n" "$PATH"; aom --version'`: the first line equals the given PATH and the second is `aom-stub --version`.
9. **Script text:** update the existing assertion to `text.startsWith('#!/run/aom-guard/bash -p\n')`. Assert that the text contains `--noprofile --norc -p -c "$aom_guard_cmd"` and `unset BASH_ENV ENV`, and no longer contains `aom_guard_orig`.

**`apps/runner/test/guard-shell-sandbox.test.ts`:**

- The launcher test: `w.args.slice(at + 1, at + 6)` equals `[GUARD_REAL_SHELL_IN_BOX, '--noprofile', '--norc', '-p', '-c']`. The plain case is still `/bin/sh` then `-c`.
- The `CAN_LISTEN` launch test: the input env also has `BASH_ENV`, `ENV`, `BASH_FUNC_x%%`, `SHELLOPTS`, `BASHOPTS`. All are absent from `launched.command.env`, and `PATH` is still `/usr/bin`. The no-guard launch keeps them (unchanged behaviour).
- `stripShellStartupEnv` unit row.
- Optional, `skipIf` the real-bwrap probe fails here (as other real-box tests do): a real `wrapInHarnessSandbox` run whose box home holds `~/.bashrc` with a marker, with the guard shell bound. The launcher must not create the marker.

**Per runtime (AC7): `opencode-devops-box.test.ts` and `harness-devops-box.test.ts` (Codex and Gemini rows).** Add a small shared helper, for example `test/guard-shell-startup.ts` with `expectNoStartupFiles(scriptText)`. It rewrites the captured script's in-box paths for the host: `GUARD_REAL_SHELL_IN_BOX` becomes `realShellPath()`, and the single-quoted `aom` words become `process.execPath` plus the fake guard of `guard-shell.test.ts` (move `FAKE_GUARD` into the helper). It writes the result to a temp dir and runs cases 1-3 against it. Then, in each runtime's outer-box (and scan) launch test:

- the guard shell written at launch (`w.guardAtLaunch.at(-1).shell` in the opencode test, or the equivalent capture in harness-devops-box) passes `expectNoStartupFiles`;
- the CLI env handed to `launch` (`l.cmd.env`) has none of `BASH_ENV`, `ENV`, `BASH_FUNC_*`, `SHELLOPTS`, `BASHOPTS`, even when `input.env` had them, and `PATH` equals `input.env.PATH`.

**Regression (AC9):** the whole `apps/runner` unit suite, especially `guard-shell`, `guard-shell-sandbox`, `harness-devops-box`, `opencode-devops-box`, `opencode-devops-runner`, `harness-devops-runner`, `devops-guard-matrix`, `devops-guard*`, `harness-sandbox`, `codex-hardening` and `runner-bare-bin`.

### 5.5 Acceptance criteria → design

| AC | Covered by |
|---|---|
| 1 record whether development had the fix | section 2 (no: `guard-shell.ts:52/63` at `ea549ab1b`, only commit `e960a2be4`); also posted on the card |
| 2 `-l -c` / `-lc` / `--login -c` source no login profile | 5.1 top-level exec without `-l`, `--noprofile`; tests 1, 4 |
| 3 `~/.bashrc` never sourced, whatever flags (incl. `-i`) | `--norc` on top-level, nested and launcher; `-i` stays refused; tests 3, 7, launcher test |
| 4 `BASH_ENV`/`ENV` never sourced | shebang `-p`, `unset BASH_ENV ENV`, top-level `-p`, launch env strip; test 2, env tests |
| 5 real-bash `~/.bash_profile` test | test 1 (+ write-then-run, test 4) |
| 6 equivalent tests for `BASH_ENV` and `~/.bashrc` | tests 2 and 3 |
| 7 every runtime (opencode, Codex, Gemini), each launch path | one generator and one launcher (3.3); per-runtime tests in 5.4 |
| 8 PATH has the toolchain dirs, `aom` runs | PATH untouched (3.4); test 8; per-runtime PATH assertion |
| 9 existing tests pass | 5.4 regression list; the only expected edit is the shebang assertion in `guard-shell.test.ts:138` |

### 5.6 Risks

- **`-p` on the top-level command shell.** `$-` contains `p`, and the command cannot use functions exported by the CLI (there are none: the CLI env is an allowlist). Children do not inherit privileged mode. Low.
- **Dropping the login start** changes `shopt login_shell` and stops `/etc/profile`/`/etc/profile.d` from running. On Debian/Ubuntu that stops PATH from being reset, which is an improvement. A host that relied on `/etc/profile.d` for a tool must put that tool's dir in the runner's toolchain PATH, as the card requires.
- **Nested `--noprofile --norc`** changes nothing for scripts, `npm`, `make` or `-c` calls. An explicit nested `bash -i`/`bash -l` no longer reads rc/profile files.
- **Merge overlap:** GWP-622 touches `adapters/codex.ts`. This design changes no adapter source.

## 6. Follow-ups (outside this card; suggested on the backlog)

1. **aom-only shell shim and startup files** (`sandbox/harness-sandbox.ts` `aomOnlyPrologue`): after validation, run the real shell with `--noprofile --norc -p` and without `-l`, and strip `BASH_ENV`/`ENV`. Otherwise a Codex role limited to `aom` can get arbitrary commands through a `~/.bash_profile` its file tool wrote. High, same bug class.
2. **CLI config and plugin files in the writable DevOps box config dir**: the opencode config/plugin dir under `XDG_CONFIG_HOME`, `~/.codex/config.toml`, `~/.gemini/settings.json`, and Claude Code's shell snapshot of `~/.bashrc`. A checked command can write them, and the CLI then runs their content without a check at its next start, or in-process. This needs its own investigation.

## 7. Recommendation

Build option E: the hardened generator in `guard-shell.ts`, the guarded launcher flags in `harness-sandbox.ts`, and `stripShellStartupEnv` in both guarded launch paths, with the real-bash tests in 5.4. It is a small, contained change: about 30 lines of product code plus tests, with no adapter change. The card asks for owner approval of this design on the Desk before the build.
