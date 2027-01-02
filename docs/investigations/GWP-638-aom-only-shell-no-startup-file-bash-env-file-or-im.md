# GWP-638: the aom-only shell runs no startup file, BASH_ENV/ENV file or imported function

Design for a security bug in `apps/runner` (bug, security, high, blocks the 2.0 UAT deploy). It is the follow-up the GWP-623 design named in its section 6.1, applied to the other shell shim.

## 1. The question

The aom-only shim (`apps/runner/src/sandbox/harness-sandbox.ts`, `aomOnlyPrologue` inside `shellShimScript`) is the `bash` and `sh` of every chat and of every role without a shell tool in the harness box. It lets through only `aom …` and the runner's trusted scripts. After the check it runs the real shell with the caller's **original** arguments (`set -- "${aom_orig[@]}"`, line 420). That leaves these gaps:

- `bash -lc 'aom …'` starts a login shell. That shell reads `/etc/profile`, `~/.bash_profile`, `~/.bash_login` or `~/.profile`, and `~/.bash_logout` when it exits. The box home is writable by the role's file tool, so a file the role wrote there runs unchecked.
- `BASH_ENV` (and `ENV`) are read by the shim's own interpreter and by the real shell.
- Exported functions (`BASH_FUNC_name%%`) are imported by the shim and by the real shell. An `aom` function replaces the real command. Worse, a function named after a builtin hijacks the shim itself (see 3.1).
- The box **launcher** that starts the CLI (`wrapInHarnessSandbox`) is a bash or sh that can read `~/.bashrc` and `BASH_ENV` before anything else runs.

What change closes all of these on every harness that uses the shim, without changing what the shim allows and without locking anyone out of `aom`?

## 2. Assumptions about unlanded dependencies

GWP-623 is at stage *test* on branch `guildwise/gwp-623-card-77-devops-guard-shell-a-login-shell` (build commit `5ae3c622a`). This design was checked against that commit, not only against its design report:

| # | Assumption | If it is wrong |
|---|---|---|
| A1 | `stripShellStartupEnv(env: Record<string, string>): void` is exported from `apps/runner/src/box/guard-shell.ts`. It mutates `env` in place and deletes `BASH_ENV`, `ENV`, `SHELLOPTS`, `BASHOPTS` and every key that starts with `BASH_FUNC_`, so both the `%%` and the `()` encodings are covered. `SHELL_STARTUP_ENV` is exported next to it. | If it moves or becomes pure (returns a new object), change only the import path and the call form (`env = stripShellStartupEnv(env)`). Never add a second copy. |
| A2 | In `wrapInHarnessSandbox`, GWP-623 adds `const guardedFlags = i.guardShell ? ['--noprofile', '--norc', '-p'] : []` right after the launcher path. | This card generalises that line (5.3). If it lands in another form, merge the conditions; the result must be the same. |
| A3 | In `wrapLaunch`, GWP-623 calls `stripShellStartupEnv(env)` only inside the `if (l.sandbox.guardShell)` block, and `harness-sandbox.ts` itself does not import `guard-shell.ts`. | The aom-only call (5.2) is a separate `if (aomOnly)`. If GWP-623 made the strip unconditional, drop ours but keep the test. An unconditional strip would break the tester's `BASH_ENV` bridges (GWP-102), so that would have to be raised on GWP-623. |
| A4 | GWP-623 does not touch `aomOnlyPrologue`, `shellShimScript` or `aom-only-shell.test.ts`. Its report (3.6) puts them explicitly out of scope. | Rebase onto whatever it changed. The text of the prologue in 5.1 is the target. |
| A5 | GWP-623 merges to `development` before this build starts. The card is blocked on it, and the builder works the group in order. | The builder must not start. Building on the GWP-623 branch is allowed by the card, but then the import must still be GWP-623's helper. |

## 3. Findings

### 3.1 Experiments (bash 5.3.9, this workstation)

| # | Experiment | Result |
|---|---|---|
| E1 | `env 'BASH_FUNC_exec%%=() { echo HIJACKED-EXEC; }' 'BASH_FUNC_shift%%=…' bash -c 'shift; exec echo real-exec'` | Prints `HIJACKED-SHIFT` and `HIJACKED-EXEC`. **An imported function overrides the `exec` and `shift` builtins.** The shim runs with a plain `#!/usr/bin/bash` shebang and uses `shift`, `exec`, `eval`, `local`, `echo` and `[`, so a single exported variable can take over the shim itself and bypass the check entirely. Today only the CLI's environment protects against that. |
| E2 | Same env plus `BASH_ENV=…`, `SHELLOPTS=xtrace`, `BASH_FUNC_aom()=…`, run with `bash -p -c 'shift; type aom; echo $-; env …; exec echo real-exec'` | Nothing hijacked, `aom` not defined, no xtrace, `real-exec` printed: `-p` closes it for that shell. **But** `BASH_ENV`, every `BASH_FUNC_*` and `SHELLOPTS` (rewritten to `…:privileged`) are still in the environment of its children. `-p` protects one shell, not the processes it starts. |
| E3 | The old encoding `BASH_FUNC_aom()` | Not imported by bash 5.3, but it is still passed on, so older bashes on other hosts may import it. The helper strips it (A1). |

From the GWP-623 report (3.1, same bash, checked there; I could not plant dotfiles in this shift's sandbox, which refuses writes to `.bashrc`-named files):

- S1: `-l`/`-lc`/`--login` reads the profile chain.
- S2/S3: a login shell, or an argv[0] that starts with `-`, runs `~/.bash_logout` even with `--noprofile`.
- S4/S8: `BASH_ENV` is read by `bash -c` and by a bash script's interpreter, and `--norc` does not stop it.
- S5: `bash -c` with a socket stdin (how Node starts children) and no `SHLVL` reads `~/.bashrc`.
- S9: functions.
- `-p` closes S4, S8 and S9. `--noprofile --norc` closes S1 and S5. Dropping `-l` and refusing a leading `-` in argv[0] closes S2 and S3.

### 3.2 Where a bash starts in an aom-only box

| | Where | Today | Open |
|---|---|---|---|
| P1 | The shim's own interpreter: `#!<realShellPath()>` (PATH shim) or `#!/run/aom-real-bash` (`replaceShell`) | plain shebang | S8 (`BASH_ENV` runs before line 1), E1 (functions hijack the check itself) |
| P2 | The real shell after the check: `bwrap … -- '<realShell>' "$@"` with `"$@"` = the original args | `-l` forwarded, no flags, env as received | S1, S2, S4, S5, S9. argv[0] is the path bwrap execs (never `-…`), so S3 is not open, but it is asserted anyway |
| P3 | The trusted-script path (`bash <trusted>/x`, how a `#!/usr/bin/env bash` helper and `#!/bin/sh` on hosts where sh is bash reach the shim) | same exec with the original args | S4, S9 for the trusted script's interpreter |
| P4 | **The box launcher** in `wrapInHarnessSandbox`: `REAL_SHELL_IN_BOX -c '<socat>; exec "$@"' sh <cli> …` with `replaceShell` (Codex, the opencode/Gemini read box), or `/bin/sh -c …` (Claude Code chat via `spawnScoped`) | no flags, env = the CLI env | With `replaceShell`, S5: the runner gives the CLI a piped stdin (Codex reads its prompt from it), the CLI env is an allowlist with no `SHLVL`, and the box home is the agent's **persistent** private home. A `~/.bashrc` that the role's file tool wrote then runs **in the launcher, before the CLI, with the CLI's unmasked view**: the login files in `hiddenFromShell` are visible there. Also S4 and S9. With `/bin/sh`: dash, or bash as sh (`act_like_sh`), reads no startup file when non-interactive, but bash-as-sh still imports functions (`socat`, `sleep`). |

### 3.3 Which launch paths use the aom-only shim

Every one goes through `launchInHarnessSandbox` → `wrapLaunch` → `shellShimScript(…, aomOnly)` + `wrapInHarnessSandbox`:

| Runtime / path | Where `aomOnlyShell` is set | `replaceShell` | Launcher today |
|---|---|---|---|
| Codex harness session or chat, role without `shell` (incl. the CEO through `startCeo` → `runHarness`) | `codex.ts:1903` in `runHarnessIn` | yes | `REAL_SHELL_IN_BOX` |
| Claude Code chat in the box (read-only mention) | `claude-code.ts:2752` in `spawnScoped` (from `startChatSession` `:3096`) | no (PATH shim + `SHELL`) | `/bin/sh` |
| opencode CEO read box | `opencode.ts:835` | yes | `REAL_SHELL_IN_BOX` |
| Gemini CLI CEO read box | `gemini.ts:1461` | yes | `REAL_SHELL_IN_BOX` |

Paths the card lists that **do not use the aom-only shim** and therefore need no change here:

- `CodexAdapter.boxCli`, `OpencodeAdapter`/`GeminiAdapter` `guardShellEnv` and `boxCli`: these are the DevOps box, which runs the guard shell (GWP-623). `harness-devops-box.ts:200` refuses an aom-only shell there, and `harnessBwrapArgs` throws on a guard shell combined with a shim.
- `CodexAdapter.startProfiled` and `startChatProfiled`: Codex's own sandbox with a permission profile, with no harness box and no shim. Roles without a shell are refused outside the harness (`codexRoleProblem`, `assertRole`). Nothing to fix.
- `ClaudeCodeAdapter.startBoxedSession` (DevOps, PreToolUse hook), `startCeoReadBox` and `startOwnerTurn`: they call `launchInHarnessSandbox` without `aomOnlyShell`.
- `ceoReadBoxMissing` (opencode/Gemini): an availability check only. The new fail-closed rule (5.2: aom-only needs a real bash) surfaces as a launch error. Adding it to `ceoReadBoxMissing` is optional.
- macOS: `launchMacScopedBox` (`box/macos-launch.ts:234`) refuses `aomOnlyShell`/`replaceShell`, and the Codex and Gemini/opencode read box paths refuse Seatbelt. `macos-launch.ts`/`macos-profile.ts` import only types and `harnessMounts`/`systemRoBinds` from `harness-sandbox.ts`. A new optional input field does not affect them.

### 3.4 Codex passes the shell env twice

`CodexAdapter.shellEnv(input)` goes into the codex process env **and** into the argv as `-c shell_environment_policy={inherit="none", set={…}}` (`buildCodexHarnessCommand`, `codex.ts:559`). Codex sets those variables on every command it starts. A strip of the launch env (`wrapLaunch`) therefore does not reach that copy. For an aom-only Codex session the `set` table must be stripped too (5.4).

### 3.5 Who legitimately sets `BASH_ENV`

Only the tester (`sandbox/test-services.ts:236`, GWP-102: `BASH_ENV=<bin>/aom-bridges.sh`, `SHLVL=1`), and only when the tester has a shell tool. A tester is never aom-only, and chats get no test services (`harnessTestServices`). So **stripping only when the session is aom-only** keeps the tester's bridges. An unconditional strip in `shellEnv()` or `wrapLaunch` would break them.

### 3.6 A CLI can add environment at run time

The launch-level strip covers what the runner hands the CLI. It cannot cover variables the CLI adds later, for example from a `.env` file it loads, or from its own config. Those reach the shim directly. So the shim itself must (a) run privileged and (b) take the dangerous variables out of the real shell's environment, not rely on the launch strip alone (E2).

## 4. Options

| | Option | Verdict |
|---|---|---|
| A | Forward the original args, add `--noprofile --norc` | Not enough: `-l` still forwarded (S2), `BASH_ENV` (S4/S8) and functions (S9, E1) stay open, and the launcher is untouched. |
| B | Mask the startup files in the box home (bind `/dev/null` over known names) | Rejected, as in GWP-623: it filters names, misses env and functions, and the home layout differs per runtime. |
| C | Rebuild the real shell's env (`env -i` + an allowlist) | Rejected: it duplicates the runner's allowlist in shell code and breaks the CLI-provided variables `aom` needs (`AOM_IPC_SOCKET`, `AOM_SHIFT_TOKEN`, proxy vars). |
| **D (chosen)** | GWP-623's option E applied to the aom-only shim: privileged shim shebang; after the check the real shell gets **only** `--noprofile --norc -p -c "<checked text>"` (or `--noprofile --norc -p <trusted script> <args>`), never `-l`; `BASH_ENV`/`ENV`/`SHELLOPTS`/`BASHOPTS`/`BASH_FUNC_*` removed from the real shell's env by the nested bwrap; the aom-only launcher is the real bash with `--noprofile --norc -p`; the CLI env (and Codex's `shell_environment_policy`) stripped by `stripShellStartupEnv` when the session is aom-only. | Closes P1–P4. The check (`aom_valid`, the trusted list) is byte-for-byte unchanged, about 35 lines of product code, and it reuses the helper. |

## 5. Design (option D)

### 5.1 `sandbox/harness-sandbox.ts`: the shim

**a) Shebang.** In `shellShimScript`, when `aomOnly` is set:

```ts
return `#!${interpreter}${aomOnly ? ' -p' : ''}
${aomOnly ? aomOnlyPrologue(aomOnly.trustedScripts) : ''}masks=""
…
```

Use one word only: Linux passes the rest of the shebang line as **one** argument, so `--noprofile --norc -p` would arrive as one bad option. In script mode bash reads no profile or rc file anyway, and `-p` stops `BASH_ENV`, `ENV`, function import and `SHELLOPTS`/`BASHOPTS`. The shebang also drops the caller's argv[0]: the kernel starts `<interpreter> -p <shim path> <args>`, so a caller that execs the shim with argv[0] `-bash` cannot make it a login shell. The non-aom-only shim (`/bin/sh` or a plain bash interpreter, the hidden-file shim) is **not** changed: it has a full shell by design, and the tester's `BASH_ENV` must keep working there.

**b) `aomOnlyPrologue`.** The parser loop and `aom_valid` stay exactly as they are. The accepted forms (`-c`, `-lc`, `-cl`, `-l -c`, `--login -c`, `--noprofile`/`--norc` before them, `<trusted script> [args]`) and the refusals (126, `this agent may run only the aom command in the shell`) do not change. What changes is the tail: the args are rebuilt from what was checked, never replayed.

```sh
# (aom_refuse, aom_valid: unchanged)
aom_cmd=""; aom_mode=""
while [ "$#" -gt 0 ]; do                       # unchanged
  case "$1" in
    -l|--login|--noprofile|--norc) shift ;;
    -c|-lc|-cl) shift; [ "$#" -ge 1 ] || aom_refuse; aom_mode=c; aom_cmd="$1"; shift; break ;;
    -*) aom_refuse ;;
    *) aom_mode=file; break ;;
  esac
done
case "$aom_mode" in
  c) [ "$#" -eq 0 ] || aom_refuse; aom_valid "$aom_cmd" || aom_refuse
     set -- --noprofile --norc -p -c "$aom_cmd" ;;
  file) case "$1" in *..*) aom_refuse ;; <trusted globs>) ;; *) aom_refuse ;; esac
     set -- --noprofile --norc -p "$@" ;;
  *) aom_refuse ;;
esac
unset BASH_ENV ENV
aom_strip=(--unsetenv BASH_ENV --unsetenv ENV --unsetenv SHELLOPTS --unsetenv BASHOPTS)
while IFS= read -r -d '' aom_kv; do
  case "$aom_kv" in BASH_FUNC_*=*) aom_strip+=(--unsetenv "${aom_kv%%=*}") ;; esac
done < /proc/self/environ
```

(When `trustedScripts` is empty, the `file)` branch stays `aom_refuse`, as today.) Then:

- Remove `aom_orig=("$@")` and `set -- "${aom_orig[@]}"`.
- `-l`/`--login` is parsed and dropped. The real shell never gets it, so no profile chain runs and no `~/.bash_logout` runs on exit (S1, S2).
- `-c "$aom_cmd"`: exactly the checked text. In the file branch, `"$@"` is the trusted script and its own args (the loop stops at the first non-option, and everything before it was one of the four dropped flags). Bash stops reading options at the script name, so the script's args stay its args, as today.
- `--noprofile --norc -p` must come in this order, before `-c` or the script: bash takes long options first.
- `unset BASH_ENV ENV` keeps the exported shell variables (E2) from reaching anything. `SHELLOPTS`/`BASHOPTS` are read-only in bash and cannot be unset, so they go through `--unsetenv`, as do the `BASH_FUNC_*` names, which are not valid shell identifiers.
- `/proc/self/environ` is the shim's own initial environment (the redirect is opened by the shim process; the `while` runs in the current shell). If `/proc` were missing, the redirect fails, bash prints an error and the static list still applies. Failing open on this defence-in-depth part is acceptable, because the real shell is `-p` either way.

**c) The nested exec.** Only for aom-only, the eval line gets the array, **referenced** and not interpolated, so a hostile variable name cannot break the eval quoting:

```ts
const strip = aomOnly ? String.raw` \"\${aom_strip[@]}\"` : '';
const evalLine = String.raw`eval "exec '${bwrap}' --unshare-pid --unshare-ipc --unshare-uts --die-with-parent --bind / / --proc /proc --dev /dev $masks ${unsets}${strip} -- '${realShell}' \"\$@\""`;
```

argv[0] of the real shell is the path bwrap execs (`/run/aom-real-bash` or `/usr/bin/bash`). It never starts with `-`. No `exec -a` is added.

**d) Doc comments.** Update the comments on `shellShimScript`/`aomOnlyPrologue`: after the check the real shell is a non-login, non-interactive bash with `--noprofile --norc -p`, the shim runs privileged, and neither reads a startup file, a `BASH_ENV`/`ENV` file or an imported function.

### 5.2 `adapters/harness-session.ts`: `wrapLaunch`

```ts
import { GUARDED_MARKER, stripShellStartupEnv } from '../box/guard-shell.ts'; // GWP-623's import line
…
if (aomOnly && !/bash$/.test(realShellPath()))
  throw new Error('the aom-only shell needs bash on this computer'); // fail closed
…
const input: HarnessSandboxInput = {
  …,
  ...(aomOnly ? { aomOnlyShell: true } : {}),
};
const env = { ...l.cmd.env, ...proxyEnv(BRIDGE_PORT) };
if (shimDir) env.SHELL = join(shimDir, 'bash');
// GWP-638: the CLI of an aom-only session, and every shell it starts, gets no variable that makes bash run a startup file or
// an imported function
if (aomOnly) stripShellStartupEnv(env);
if (l.sandbox.guardShell) { … GWP-623, unchanged … }
```

- The bash check is needed because with `replaceShell` the shim interpreter is `REAL_SHELL_IN_BOX`, whose name ends in `bash` even when `realShellPath()` fell back to `/bin/sh`. `shellShimScript`'s own check would therefore not catch a host without bash. Without the PATH shim the existing check already throws, so this changes nothing there.
- Optional small refactor that makes the env testable without a proxy: move the env lines into `export function harnessCliEnv(l: HarnessLaunch, aomOnly: boolean, shimDir?: string): Record<string, string>` and call it from `wrapLaunch`. The per-runtime tests in 5.6 can then assert on a captured `HarnessLaunch` with no listening socket. Recommended.

### 5.3 `sandbox/harness-sandbox.ts`: the launcher

New optional field on `HarnessSandboxInput`:

```ts
/**
 * GWP-638: the session's shell is the aom-only shim. The launcher is then the real bash started --noprofile --norc -p (no
 * startup file, no BASH_ENV/ENV file, no imported function before the CLI starts).
 */
aomOnlyShell?: boolean;
```

In `wrapInHarnessSandbox`, generalise GWP-623's line:

```ts
const launcher = i.guardShell
  ? GUARD_REAL_SHELL_IN_BOX
  : i.shellOverride
    ? REAL_SHELL_IN_BOX
    : i.aomOnlyShell
      ? realShellPath() // the box's own bash: without shellOverride only PATH holds the shim
      : '/bin/sh';
const cleanFlags = i.guardShell || i.aomOnlyShell ? ['--noprofile', '--norc', '-p'] : [];
… args: [...harnessBwrapArgs(i), '--', launcher, ...cleanFlags, '-c', script, 'sh', cmd.bin, ...cmd.args]
```

- Codex and the opencode/Gemini read box: `REAL_SHELL_IN_BOX --noprofile --norc -p -c …`.
- Claude Code chat: `/usr/bin/bash --noprofile --norc -p -c …`, with the real bash path. Without `replaceShell` the box's `/usr/bin/bash` is the host's real bash; only `PATH`/`SHELL` point at the shim.
- Not aom-only and no guard shell: unchanged (`/bin/sh` or `REAL_SHELL_IN_BOX`, no flags). `guard-shell-sandbox.test.ts:121` stays green.
- `-p` on the launcher does not remove variables from its children (E2), so it changes nothing for the CLI it execs. The env strip (5.2) is what removes them.
- `harnessBwrapArgs` ignores the new field: no mount changes.

### 5.4 `adapters/codex.ts`: `runHarnessIn`

One `aomOnly` value drives both the launch flag and the strip of the `shell_environment_policy` copy (3.4):

```ts
import { stripShellStartupEnv } from '../box/guard-shell.ts';
…
// Q68: no shell tool, or a chat: the box's shell runs `aom ...` and nothing else, whatever Codex's own rules say
const aomOnly = !o.perms.allowedTools.includes('shell') || o.chat;
const cmdFor = (port: number): CodexCommand => {
  const shellEnv = { ...this.shellEnv(input), ...proxyEnv(port) };
  // GWP-638: Codex sets these on every command it starts (shell_environment_policy), past the launch's own strip
  if (aomOnly) stripShellStartupEnv(shellEnv);
  const c = buildCodexHarnessCommand({ …, shellEnv, … }, this.cfg, this.parentEnv());
  …
};
…
...(aomOnly ? { aomOnlyShell: true as const } : {}),
```

`shellEnv()` itself, `boxCli` (DevOps, GWP-623's guard covers it), `startProfiled` and `startChatProfiled` (no shim) are not changed.

### 5.5 Not changed

- `aom_valid`, the parser loop, the trusted-glob rule, the refusal text and the exit code 126 (requirement 6, constraint "do not widen").
- The hidden-file-only shim (not aom-only), the tester's `BASH_ENV`, `guard-shell.ts` (beyond importing its helper), `harness-devops-box.ts`, the macOS launchers, and the Claude Code, opencode and Gemini adapter sources (they reach the fix through `wrapLaunch`).

### 5.6 Tests (all unit level, real `/bin/bash`, no mocks of bash; the real-bwrap ones `skipIf(!bwrapOk)` as today)

**`apps/runner/test/aom-only-shell.test.ts`, describe "the aom-only shim, run with the host bash"**: extend, do not rewrite.

- Fixture (`beforeAll`): a `plant(dir)` helper writes, into a temp `home`, `.bash_profile`, `.bash_login`, `.profile`, `.bashrc` and `.bash_logout`, each `touch <dir>/ran-<name>`, plus `bashenv.sh` and `env.sh` doing the same. GWP-623's `test/guard-shell-startup.ts` does this for the guard shell. Reuse its file list, or move a `plantStartupFiles` helper there and import it in both, rather than copying.
- The stub `aom` becomes `#!/bin/sh\nprintf "AOM-ARG[%s]\\n" "$@"\n[ "$1" = exit7 ] && exit 7\nexit 0\n`. Existing outputs are unchanged, and the exit-code pass-through becomes testable.
- `hostile` env = `{ PATH, HOME: home, BASH_ENV: bashenv.sh, ENV: env.sh, SSH_CLIENT: '1', SHELLOPTS: 'xtrace', 'BASH_FUNC_aom%%': '() { touch <dir>/ran-func-aom; }', 'BASH_FUNC_aom()': '() { touch <dir>/ran-func-aom-old; }', 'BASH_FUNC_exec%%': '() { touch <dir>/ran-func-exec; }', 'BASH_FUNC_shift%%': '() { touch <dir>/ran-func-shift; }', 'BASH_FUNC_eval%%': '() { touch <dir>/ran-func-eval; }' }`. There is no `SHLVL`, and `spawnSync`'s piped stdin is a socketpair, so the S5 `~/.bashrc` path is exercised every time. `SHELLOPTS=xtrace` would add `+ …` lines to the combined output of any bash that honours it, so exact output equality also proves P1 and P2 ignore it.
- FORMS = `[['-c'], ['-lc'], ['-cl'], ['-l', '-c'], ['--login', '-c']]`.

1. **AC1–AC4 (no marker, aom runs):** for each form, `run(...form, 'aom card show --id=7')` with `hostile`: code 0, output exactly `AOM-ARG[card]\nAOM-ARG[show]\nAOM-ARG[--id=7]\n`, and no `ran-*` file in the dir. `run(...form, 'aom exit7')`: code 7. The stub ran, not the function: its output is there, and `ran-func-aom` is absent.
2. **AC5 (refusals unchanged):** for each form × `['ls', 'cat /etc/hostname', 'curl http://x', 'git status']` with `hostile`: code 126, output contains `only the aom command`, no `ran-*`. Because of the `exec`/`shift`/`eval` functions, this also proves the shim's check itself was not hijacked (E1).
3. **AC6 (argv of the real shell):** a second shim built with `realShell` = a recorder (`#!/bin/sh\nprintf 'ARGV0[%s]\\n' "$0"; printf 'ARG[%s]\\n' "$@"`) and the same fake bwrap. For each form, `ARGV0` is the recorder's absolute path (`not.toMatch(/^-/)`), and the args are exactly `--noprofile`, `--norc`, `-p`, `-c`, `aom card show --id=7`, with no `-l`/`--login`. For the trusted form `run(<trusted>/helper.sh, 'a1')`: `--noprofile`, `--norc`, `-p`, `<helper>`, `a1`.
4. **Env given to the real shell:** a recording fake bwrap (`#!/bin/sh`, writes its argv one per line to a file, then execs after `--` as today). With `hostile`, the argv holds `--unsetenv` for `BASH_ENV`, `ENV`, `SHELLOPTS`, `BASHOPTS`, `BASH_FUNC_aom%%`, `BASH_FUNC_aom()`, `BASH_FUNC_exec%%`, `BASH_FUNC_shift%%` and `BASH_FUNC_eval%%`. A name with a quote or a space (`'BASH_FUNC_a b\'c%%'`) is passed as one argv word and still refuses nothing and breaks nothing.
5. **AC8 (trusted scripts):** `run(<trusted>/helper.sh)` with `hostile`: output `TRUSTED-HELPER-RAN`, no `ran-*`. Add a bash helper `trusted/env-bash.sh` (`#!/usr/bin/env bash\necho "BASH-HELPER $-"`): through the shim its output contains `p` in `$-`, and no marker.
6. **Shim text:** with `aomOnly`, the script starts `#!<interp> -p\n` and does not contain `aom_orig`. Without `aomOnly` (`harness-sandbox.test.ts:300`), the first line has no ` -p`.
7. Every existing `it` in this describe stays as it is and green (`-lc` and `-l -c` still run `aom`, every refusal is unchanged).

**Same file, real-bwrap describes (Codex box, GWP-625 read box)**: extend `box(true)`/`readBox(true)`.

8. Before the launch, plant the startup files in `dirs.home`, and give `cmd.env` the hostile variables above. Run `exec` through `/bin/bash -lc`, `/bin/bash -c`, `/bin/bash -cl`, `/bin/bash -l -c` and `/usr/bin/env bash -lc`. Every `aom …` runs, every `ls`/`cat`/`curl`/`git` is refused, and no `ran-*` file appears in `home`'s marker dir.
9. **Launcher (P4):** a launch whose `cmd` is `{ bin: <bin>/aom, args: ['launched'] }`, with `~/.bashrc` planted. Run `launched.command` exactly as built (bin + args; execa's default stdin is a pipe, which is a socketpair, so S5 applies). Expect `AOM[launched]` in the output and no `ran-.bashrc`. Do this with `replaceShell` (Codex, read box) and without it (the Claude Code chat shape).
10. **Trusted path in the box:** a box whose `aom` stub is `#!/usr/bin/env bash` (as `aom-env` is). Then every `aom …` reaches the shim in file mode through `env` → `/usr/bin/bash` (the shim). `aom ok` still prints, with the hostile env and planted files and no marker.
11. `launched.command.env` has none of `BASH_ENV`, `ENV`, `SHELLOPTS`, `BASHOPTS`, `BASH_FUNC_*`, and `PATH`/`HOME` are unchanged. The same launch **without** `aomOnlyShell` keeps `BASH_ENV` (the tester's bridges, regression guard for 3.5).

**`apps/runner/test/harness-sandbox.test.ts` (or `guard-shell-sandbox.test.ts`), pure:**

12. `wrapInHarnessSandbox` with `aomOnlyShell: true` + `shellOverride`: after `--` comes `[REAL_SHELL_IN_BOX, '--noprofile', '--norc', '-p', '-c']`. With `aomOnlyShell: true` alone: `[realShellPath(), '--noprofile', '--norc', '-p', '-c']`. With neither: `['/bin/sh', '-c']`. The guard case is GWP-623's test, unchanged.
13. `wrapLaunch` fails closed when the shim is aom-only and the host has no bash. Test this through `harnessCliEnv`/a small exported predicate, or skip it if bash is always present on the CI host, and say so in the handoff.

**AC7 per launch path (the CLI env).** Use `harnessCliEnv` (5.2) on the `HarnessLaunch` each adapter hands its `host.launch` stub, with `input.env` holding the hostile variables:

14. Codex (`codex-adapter.test.ts`, a harness chat or a role without `shell`): `harnessCliEnv(l, true)` has none of them. Also the `-c shell_environment_policy=…` argument in `l.cmd.args` names none of them. The same Codex launch for a role **with** `shell` still carries a `BASH_ENV` given in `input.env`.
15. Claude Code (`spawnScoped` chat with `aomOnlyShell`), opencode read box and Gemini read box: `l.aomOnlyShell === true` and `harnessCliEnv(l, true)` is clean.
16. **"The stripping is done by `stripShellStartupEnv`"**: in a small separate file (because `vi.mock` is hoisted per file), for example `test/aom-only-env-strip.test.ts`, write `vi.mock('../src/box/guard-shell.ts', async (orig) => { const m = await orig(); return { ...m, stripShellStartupEnv: vi.fn(m.stripShellStartupEnv) }; })`. Then assert it is called by `harnessCliEnv(l, true)` and by the Codex `cmdFor` path, and not called by `harnessCliEnv(l, false)`. Also add a source check that `BASH_FUNC_` occurs in `apps/runner/src` only in `box/guard-shell.ts` and in `harness-sandbox.ts` (the shim's shell text). That is the "no duplicate helper" guarantee.

**Regression (AC9):** the whole `apps/runner` unit suite and `pnpm -C apps/runner typecheck` (or the repo's typecheck script). In particular: `aom-only-shell`, `ceo-read-box-harness`, `ceo-read-box*`, `harness-sandbox`, `guard-shell*`, `codex-adapter`, `codex-harness-real` (if its binary is present), `gemini-adapter`, `opencode-adapter`, `macos-scoped-profile`, `claude-scoped-box`.

## 6. Acceptance criteria → design

| AC | Design | Test |
|---|---|---|
| Startup files in HOME, four forms, no marker | 5.1b (no `-l`, `--noprofile --norc`), 5.1a, 5.3 | 1, 8, 9 |
| BASH_ENV / ENV, no marker | 5.1a/b `-p`, `unset`, `--unsetenv`; 5.2 strip | 1, 4, 8 |
| Exported `aom` function, no marker, real aom runs | `-p` on shim and real shell, `--unsetenv BASH_FUNC_*`, launch strip | 1, 4, 8 |
| `aom …` still runs, output and exit code passed through | parser unchanged, `-c "$aom_cmd"` | 1, 7, 8 |
| `ls`, `cat`, `curl`, `git` refused as today | `aom_valid` unchanged | 2, 7, 8 |
| Real shell gets `--noprofile --norc -p`, no `-l`, argv[0] not `-…` | 5.1b/c | 3 |
| CLI env without the variables on Codex, Claude Code chat and the opencode/Gemini read box, through `stripShellStartupEnv` | 5.2, 5.4 | 11, 14, 15, 16 |
| Trusted scripts still run and run safely | 5.1b file branch | 5, 10 |
| Existing tests green, suite and typecheck pass | no change to accepted or refused forms; non-aom-only paths untouched | 7, regression list |

## 7. Risks

- **Locking chats out of `aom` (the main risk).** Mitigations: the parser is untouched; `set --` is rebuilt only from values the loop proved; tests 1, 7, 8 and 10 run `aom` in every form, in the host-bash harness and in the real box, through both the `-c` and the trusted path. A wrong order (`-p --noprofile`) makes bash fail with "invalid option", and test 3 catches it.
- **`-p` on the shebang** cannot take a second word (one shebang argument on Linux). Test 6 pins the exact first line.
- **Privileged mode in the real shell:** real uid = effective uid in the box, so nothing is reset. `$-` contains `p`, and `aom` does not care.
- **Claude Code chat launcher switches from `/bin/sh` to the real bash.** It is the same one-line script (`socat … & sleep 0.2; exec "$@"`), valid in both shells. Test 9 runs it for real.
- **Fail-closed on a host without bash:** an aom-only session refuses to start instead of starting unprotected. Every supported Linux host has bash, and macOS refuses aom-only already.
- **Merge with GWP-623:** same two lines in `wrapInHarnessSandbox` and `wrapLaunch` (A2, A3). Resolve by keeping both conditions.

## 8. Follow-up outside this card (backlog suggestion)

The non-aom-only `replaceShell` launcher (`REAL_SHELL_IN_BOX -c …` for every Codex harness session with a shell tool) has the same S5 exposure: it reads the persistent box home's `~/.bashrc` before Codex starts, with the CLI's view, and that view includes the Codex login file (`auth.json`) that `hiddenFromShell` hides from the agent's commands. A builder's shell can write that `~/.bashrc`. The fix is the same one-liner (start that launcher `--noprofile --norc -p` when the real shell is bash; `-p` keeps the tester's `BASH_ENV` in the CLI env, see E2). It is outside this card's scope (the aom-only shim), so it goes on the backlog.

## 9. Recommendation

Build option D: the privileged aom-only shim that rebuilds the real shell's args from the checked values (`--noprofile --norc -p`, no `-l`) and strips the startup variables from the real shell's env; the aom-only launcher as the real bash with `--noprofile --norc -p`; and GWP-623's `stripShellStartupEnv` on the aom-only CLI env (`wrapLaunch`) and on Codex's `shell_environment_policy`. Prove each AC with the real-bash tests in 5.6.
