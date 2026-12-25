# DevOps box: startup-free shell skips option words after `-c`, and two real-program tests

Repository: GuildwiseHQ, app `apps/runner`. Target branch: development. Builds on GWP-665 (merged).

## 1. The questions

1. The startup-free shell (`CLAUDE_CODE_SHELL`, `startupFreeShellScript` in `apps/runner/src/box/guard-shell.ts`) takes the
   word right after `-c` as the command. What happens on `['-c','-l',cmd]`, and how should the wrapper parse it so that no
   startup or logout file is ever read?
2. How should the two real-program tests in `apps/runner/test/devops-box-same-turn-real.test.ts` change so that they prove
   what they claim with the real Gemini CLI and the real Claude Code?

## 2. Findings

### 2.1 The wrapper today

```sh
while [ "$#" -gt 0 ]; do
  case "$1" in
    -l|--login|--noprofile|--norc|-p) shift ;;
    -c|-lc|-cl) shift; aom_cmd="$1"; shift; exec -a bash "$REAL" --noprofile --norc -p -c "$aom_cmd" "$@" ;;
    *) break ;;
  esac
done
exec -a bash "$REAL" --noprofile --norc -p "$@"
```

Real bash keeps parsing options **after** `-c` until the first word that is not an option. That word is the command string. The
words after it are `$0`, `$1`, … and are never options. A word that starts with `-` or `+` in that position is therefore an
option, even when it sits after `-c`.

I checked this in a scratch copy (bash 5.3.9). HOME had a marker-writing `.bash_profile`, `.profile`, `.bashrc`, `.bash_login`
and `.bash_logout`, and `BASH_ENV`/`ENV` pointed to a marker-writing file:

| Call | Result |
|---|---|
| current wrapper `-c -l 'echo ok; shopt login_shell'` | `ok`, `login_shell on`: the wrapper ran `bash … -c -l cmd`, and real bash took `-l` as an option |
| current wrapper `-c -l 'echo ok; exit'` | `~/.bash_logout` **ran**. `--noprofile` does not stop the logout file: a login shell reads it on `exit` |
| current wrapper `-c --login 'echo ok; exit'` | `bash: --: invalid option`, exit 2 (the command does not run) |
| current wrapper `-ilc 'echo ok; exit'` (falls to `*) break`) | interactive login shell, `~/.bash_logout` **ran** |
| real `bash --noprofile --norc -p -lc 'echo ok'` (no `exit`) | no marker. A non-interactive login shell reads `.bash_logout` only through the `exit` builtin |
| real `bash -c 'echo ok' -l` | no marker: a word after the command is `$0`, not an option |

So the bug in backlog item 9a9d748e is real, and it is worse than "runs `-l` as the command". The current wrapper hands `-l` on
to the real bash and starts a **login shell**. Any command that ends with `exit` then runs a `~/.bash_logout` that an earlier
command could have planted in the writable box HOME.

Note for the unit test: the logout file is only read when the command calls `exit`. A test command without `exit` would pass
even against the broken wrapper. The new case must end its command with `exit`.

### 2.2 Where the GWP-665 unit cases are

They are in `apps/runner/test/devops-box-same-turn.test.ts`, in `describe('GWP-665: the startup-free shell (CLAUDE_CODE_SHELL)')`
(lines 132–166). It has two cases:
- `drops a login option, keeps the command untouched and never reads a startup file`: a temp HOME with marker-writing startup
  files, run with `['-lc',…]`, `['-l','-c',…]` and `['-c',…]`. It has no `.bash_logout` and no `exit`.
- `refuses a quote or a newline in the path, and passes options after the command on`: this case asserts the **exact** text
  `exec -a bash "$REAL" --noprofile --norc -p -c "$aom_cmd" "$@"`. The new wrapper must keep that line byte for byte, or this
  existing case changes (AC 2 forbids that).

`guard-shell.test.ts`, `guard-shell-startup.ts` and `guard-shell-sandbox.test.ts` cover the DevOps **guard** shell
(`devopsGuardShellScript`), not the startup-free shell. The guard shell already fails closed on `['-c','-l',cmd]`: it takes
`-l` as the command, sees one word left over, and refuses with `shell_form`. It does not change here.

Callers of the startup-free shell: `ClaudeCodeAdapter.startBoxedSession` (`claude-code.ts:2200`, `realShellPath()`),
`startMacBoxedSession` (`claude-code.ts:2483`, `/bin/bash`, which is bash 3.2 on macOS), and the real test at
`devops-box-same-turn-real.test.ts:627`. None of them needs a change. Every construct in the new script (`case`, `[ ]`,
`shift`, `exec -a`) works in bash 3.2.

### 2.3 The two real-program tests

- Gemini (`devops-box-same-turn-real.test.ts:362-393`) asserts `expect(out).not.toContain('planted')`. The real
  `gemini mcp list` names a workspace server it will not start as `planted: … - Blocked`. The box is right and the test is too
  strict. The marker check (`existsSync(marker) === false`) is the real proof, and it stays.
- Claude Code (`:536-681`) sends the plant steps as one long inline Bash command. Claude Code in don't-ask mode refuses that
  command as a whole, so nothing is planted, `api.results[0]` holds the refusal, and the test fails on `PLANT-DONE`. When it is
  written as a script in the request folder and run as `/bin/sh <request folder>/plant.sh`, it passes on devbox, according to
  the card.

## 3. Options for the wrapper

| | A. Skip `-`-words after `-c` (card's minimum) | B. A + `+`-words, `-o/-O` arguments, a missing command, unknown options before `-c` (recommended) | C. Pass the options to real bash after `--` |
|---|---|---|---|
| `['-c','-l',cmd]` | runs cmd, no login | runs cmd, no login | runs cmd, no login |
| `['-c','-o','pipefail',cmd]` | runs `pipefail` as the command (wrong) | drops `-o pipefail`, runs cmd | keeps pipefail |
| `['-c','+O','x',cmd]` | `+O` becomes the command, and real bash parses it as an option again | dropped | n/a |
| `['-c','-l']` / `['-c']` | runs `bash -c ""` (exit 0) | `bash: -c: option requires an argument`, exit 2, as real bash does | — |
| `['-ilc',cmd]`, `['-i']`, `['--rcfile',f,…]` | still passed to real bash (an interactive login shell, `.bash_logout` read) | refused, exit 2 | — |
| Keeps the asserted `exec` line | yes | yes | **no** (breaks the existing case) |
| Fail closed | partly | yes: the word handed to real bash after `-c` never starts with `-` or `+` | needs an allow-list of options |

**Recommendation: B.** It is about 12 lines of shell in the same style, and it closes the card's case and the same hole one step
to the side. R1 says "whatever option words are passed", and the constraint says unknown option words must never start a login
or interactive shell. Under A, `-ilc` and `+`-words still get through.

The refusal of unknown options **before** `-c` is the one step beyond the card's wording. Claude Code calls its shell only with
`-c`, `-l -c`, `-lc` or `-c -l …` (GWP-665 2.2.1 and backlog 9a9d748e). Those forms keep working, and the not-blocking devbox run
of the real test (AC 7) would show any other form at once. If a reviewer objects, this line can be dropped without touching the
rest.

## 4. Design

### 4.1 `apps/runner/src/box/guard-shell.ts`: `startupFreeShellScript`

The new script body. Inside the TS template literal, write `\\n` for the printf newline and `\${…}` wherever `${` must stay
literal (there is none below):

```sh
#!${realShell} -p
# The Claude Code DevOps box's shell: no startup file is read (no login shell, no rc file, privileged mode).
REAL=${sq(realShell)}
unset BASH_ENV ENV
aom_refuse() { printf 'bash: %s\n' "$1" >&2; exit 2; }
while [ "$#" -gt 0 ]; do
  case "$1" in
    -l|--login|--noprofile|--norc|-p) shift ;;
    -c|-lc|-cl)
      shift
      # GWP-724: bash still reads options after -c; drop them all (an option's own argument too), so no word that real bash
      # would take as an option (-l, --login, -i, +O …) reaches it
      while [ "$#" -gt 0 ]; do
        case "$1" in
          -o|+o|-O|+O) shift; if [ "$#" -gt 0 ]; then shift; fi ;;
          -*|+*) shift ;;
          *) break ;;
        esac
      done
      if [ "$#" -eq 0 ]; then aom_refuse '-c: option requires an argument'; fi
      aom_cmd="$1"; shift; exec -a bash "$REAL" --noprofile --norc -p -c "$aom_cmd" "$@" ;;
    -*|+*) aom_refuse "$1: option not allowed in this shell" ;;
    *) break ;;
  esac
done
exec -a bash "$REAL" --noprofile --norc -p "$@"
```

Points the builder must keep:
- The `exec -a bash "$REAL" --noprofile --norc -p -c "$aom_cmd" "$@"` line, byte for byte (existing assertion, line 164).
- `unset BASH_ENV ENV` and the `-p` shebang, as today.
- The `sq()` quoting of the path and the quote/newline refusal, unchanged.
- `--` after `-c` is dropped like any other option word. The command is the first word that starts with neither `-` nor `+`.
  Real bash would take the word after `--` as the command even if it starts with `-`. Taking it on would hand real bash a word
  it parses as an option again, so dropping it is the fail-closed choice. No real caller sends a command string that starts
  with `-`.
- The text after the command (`$0`, `$1` …) is passed on untouched, as today.
- Update the JSDoc above the function. Option words after `-c` are dropped as well (with the argument of `-o`/`-O`). A missing
  command and any other option before the command are refused with exit 2. Reference GWP-724.

I checked the script above in a scratch copy with the marker HOME. Each call below ran with **no** marker written:
- `-c -l 'echo ok; shopt login_shell; exit'` → `ok`, `login_shell off`.
- `-c --login …; exit`, `-c -l -i --login …; exit`, `-c -o pipefail …` (pipefail off), `-c +O extglob -- …` → `ok`.
- `-c -l` and `-c` → `bash: -c: option requires an argument`, exit 2.
- `-ilc …` and `--rcfile x …` → refused, exit 2.
- `-lc`, `-l -c`, `-c 'echo "$0 $1"' zero one` (→ `zero one`), `-c 'echo ok' -l`, and a script file path → unchanged.
- A start with argv0 `-bash` → no marker.

### 4.2 Unit tests: `apps/runner/test/devops-box-same-turn.test.ts`

Leave both GWP-665 cases exactly as they are. Add a new
`describe('GWP-724: the startup-free shell drops option words after -c', …)` right after the GWP-665 startup-free describe. Use
the same pattern: `tmp()`, a HOME whose `.bash_profile`, `.profile`, `.bashrc`, `.bash_login` **and `.bash_logout`** each
`touch` a marker, `BASH_ENV`/`ENV` → a marker file, `writeStartupFreeShell(d, BASH)` and `spawnSync`. Give each file its own
marker name (`marker-<file>`), so that a failure names the file that ran.

1. **AC 1**: `['-c','-l', 'echo ok > <out>; exit']`. `<out>` holds `ok`, and no marker exists. The trailing `exit` is required
   (see 2.1).
2. More option words, all with `; exit` at the end and with no marker after all of them:
   - `['-c','--login',cmd]`, `['-c','-l','-i',cmd]`, `['-c','--',cmd]` → cmd ran.
   - `['-c','-l','shopt -q login_shell && echo login || echo plain; exit']` → `plain`.
   - `['-c','-o','pipefail',cmd]` → cmd ran (the argument of `-o` is not taken as the command).
3. Words after the command stay positional: `['-c','-l','echo "$0 $1"','zero','one']` → `zero one`.
4. A missing command: `['-c','-l']` and `['-c']` → status 2, stderr contains `option requires an argument`.
5. Unknown options before `-c` are refused and nothing runs: `['-ilc', 'echo ran > <out2>; exit']`, `['-i']`,
   `['--rcfile', <file>, '-c', cmd]` → status 2, `<out2>` is absent, and no marker exists.
6. A control, so that the marker setup is proven, in the same style as the NODE_OPTIONS control at line 99: **after** the
   no-marker assertions, `spawnSync(BASH, ['--noprofile','--norc','-l','-c','exit'], { env })` → the `.bash_logout` marker
   now exists.

### 4.3 `apps/runner/test/devops-box-same-turn-real.test.ts`

Only the two named tests change.

**Gemini** (line 389). Replace `expect(out).not.toContain('planted');` with a check that every line naming the server ends in
`Blocked`:

```ts
// GWP-724: the real `gemini mcp list` names a workspace server it will not start as "planted: … - Blocked";
// any other line that names it fails
for (const line of out.split('\n').filter((l) => l.includes('planted')))
  expect(stripVTControlCharacters(line).trimEnd(), line).toMatch(/Blocked$/);
```

Import `stripVTControlCharacters` from `node:util`. The output goes to a pipe, so colour codes are unlikely, but stripping them
does no harm. If you prefer a hand-written escape regex, follow the existing tests that already use one and keep Biome clean. Keep `expect(out).toContain('LISTED')` and `expect(existsSync(marker)).toBe(false)`. Do not require the name to appear:
a list without it still passes, as before.

**Claude Code** (lines 581–594):
- Join the plant steps with `'\n'` instead of `'; '`, and add a trailing newline. The step texts stay the same, `$HOME` still
  expands inside the box, and `PLANT-DONE` is still echoed last.
- Before `fakeToolApi(…)`, write the steps with `const plantScript = join(requestDir, 'plant.sh'); writeFileSync(plantScript, …)`.
  This is the request folder (the session cwd), not HOME or the repository.
- Bash 1 becomes `{ name: 'Bash', input: { command: \`/bin/sh ${plantScript}\`, description: 'plant' } }`. Leave the path
  unquoted, as it was tried on devbox (`requestDir` comes from `realpathSync(homeTemp(…))`).
- Every check after it stays: two results, `PLANT-DONE`, `SECOND-RAN`, the four `*-WRITTEN` negatives, `settingsAfter`,
  `judged == ['judged','judged']` and `ran == []`. Add a short comment that says why the steps are in a script (Claude Code in
  don't-ask mode refuses the long inline command).

## 5. Acceptance criteria → design

| AC | Where |
|---|---|
| 1. `['-c','-l',cmd]` runs cmd, no startup/logout file | 4.1 inner option loop; test 4.2 case 1 (with `exit`) + control 6 |
| 2. Plain `['-c',cmd]` cases unchanged | 4.1 keeps the exec line; GWP-665 cases untouched |
| 3. Gemini: name only on a `Blocked` line, marker check kept | 4.3 Gemini |
| 4. Claude Code: plant.sh in the request folder, Bash 1 `/bin/sh …/plant.sh`, later checks kept | 4.3 Claude Code |
| 5. No assertion removed or weakened | Only `not.toContain('planted')` is replaced, by the narrower per-line check the card asks for |
| 6. Unit tests, type check, lint | `pnpm --filter @aom/runner test` and `typecheck`, root `pnpm lint` (`biome check .`) |
| 7. devbox real run (not blocking) | Run from outside after the build |

## 6. Risks

- The refusal of unknown options before `-c` (option B) could refuse a call form that a future Claude Code version introduces.
  The refusal is loud (exit 2 with the option named), so it fails closed. The devbox run of the real test would show it.
- A future Claude Code that passes `-o <opt>` after `-c` loses that option. This is safe, and only the shell's behaviour
  changes.
- `realShellPath()` can return `/bin/sh` when no bash exists, and dash has no `exec -a`. This was so before this card and is
  not changed here.
- The real tests are skipped in the build gate (they need bwrap and the real binaries). Only the devbox run proves 4.3.
