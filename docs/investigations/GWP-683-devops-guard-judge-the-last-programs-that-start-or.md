# GWP-683: DevOps guard: the last programs that start or schedule a command, and a pointless install ask answered on the runner

Design report. Repository GuildwiseHQ, `apps/runner` only. First written on `development` at d45396238, before GWP-671
landed. Checked again against the landed GWP-671 code (b12176113): assumptions 1, 2, 4 and 5 of section 8 hold;
assumption 3 held only in part, and sections 2 (Assignments) and 4.6 are revised to match the landed helpers.

## 1. The question

1. Part A. The DevOps guard (`apps/runner/src/devops/guard.ts`, `classifyCommand`) does not look at the command behind
   `sg`, `dbus-run-session`, `valgrind`, `perf record`, `daemonize`, `start-stop-daemon`, `flatpak-spawn` and `gdb`.
   It does not refuse a schedule installed with `crontab`, the start file set with `BASH_ENV` / `ENV`, or `enable -f`.
   Today each of these is allowed whatever it hides: `valgrind ssh h`, `perf record -- ssh h`, `sg docker -c 'ssh h'`,
   `echo '* * * * * ssh h' | crontab -`, `BASH_ENV=<(echo 'ssh h') bash -c true`.
2. Part B. After GWP-671, `curl ... | sh` is never allowed, but its rule stays `install_off`. A boxed DevOps shift that
   still asks `aom devops-approval --switch install` for it gets a Desk item that no click can make useful.

## 2. Findings (code as it is after GWP-671)

- **Wrapper loop.** `judgeSegment` walks the command word through `WRAPPER_SPECS`. `unwrapStep` reads each wrapper's
  options with `parseWrapper`, which works like getopt and stops at the first non-option. An option it does not know is
  refused with `wrapper_option`. Special wrappers get their own branch in `unwrapStep`: `busybox`, `parallel`
  (`parallelVerdict`), `script`, `watch`, and `env -S` / `flock -c` / `script -c` through `commandString`. `xargs` has
  its own branch in the loop. GWP-671 added the spec fields `stopAtOperand`, `shellWhenEmpty` (no command: judged by
  `stdinRule`), `envValues` (values through `assignRefusal`), `pipeOutput` and `refuse` (`wrapper_refused` /
  `runs_later`, unless only `noCommand` options are given). This card extends the same mechanism.
- **Hidden text.** A text the guard decodes is judged with `judgeLine(text, childShell(c))` (a new shell) or
  `sameShell(c)`. A synthetic argv is judged with `judgeSegment({ words, raw, redirects: [] }, sameShell(c))`, as
  `findActions` and the `xargs` branch do.
- **Stdin.** `stdinRule(shell, seg, c)` judges what feeds a shell: a pipe from a literal echo/printf, a here-string or a
  heredoc. It refuses (`shell_stdin`) when it cannot see the input, which includes a bare `bash`.
- **Assignments (revised).** GWP-671 checks the prompt variables (`CODE_VARS` = PS0-4, PROMPT_COMMAND) and the
  alias/command-hash tables in three helpers, which together reach every assignment form:
  - `codeAssign(w, dyn)`: one `NAME=value` word. Called by `assignRefusal` (prefix assignments, a lone assignment
    segment, `env NAME=v`, `envValues`) and by `stringCommandVerdict` for the words of a declaration.
  - `stringCommandVerdict(words, seg, offset)`: `export|declare|typeset|local|readonly` (every `NAME=value` word through
    `codeAssign`, plus namerefs `-n X=NAME`), `for` / `select` loop variables, `read` / `mapfile` / `readarray` targets,
    `printf -v`, alias, `hash -p`, `shopt -s expand_aliases`. It is called both in the `export|declare|set` lead branch
    of `judgeSegment` and after the wrapper loop, so `typeset`, `local`, `readonly` and `builtin declare ...` are
    reached too.
  - `CODE_VAR_DEFAULT`: the regex for `${NAME=..}` / `${NAME:=..}`, tested on `seg.raw` and `seg.rawWords` at the top of
    `judgeSegment`.
  They refuse with `string_command`, and only when the value holds prompt code (`PROMPT_CODE`) or cannot be known.
  `getopts` and `let` are not covered.
- **Script files are out of scope.** `bash ./x.sh`, `./x` and `python x.py` are allowed on purpose ("a script file:
  what it does is out of the guard's scope (the sandbox is the boundary)"). A wrapper here only has to hand the guard
  the *argv* it runs. The guard does not have to read the program.
- **WRAPPERS.** The `WRAPPERS` set (~1225) is a separate, cruder list. It skips dash words, assignments and digits.
  Only `gitCloneShape` and `writeTargetsOf` use it, to find the write targets of an Allow-once grant.
- **curl | sh.** `classifyCommand` (~4343) still refuses `curl|wget ... | sh` with rule `install_off` while
  `access.allowInstall` is off and the line is not approved. GWP-671 judges the line again with the approval lifts on:
  when that still refuses, the text says it is never allowed and not to ask (still rule `install_off`); otherwise it is
  the `switchRefusal` offer. With installs on or the line approved, the same line reaches `stdinRule` and is refused as
  `shell_stdin`, a rule that no approval lifts (`APPROVAL_LIFTS` = off_workstation, install_off, docker_off, paths).
- **The approval path in the supervisor.**
  - `handleReport` calls `pointlessApproval(s, report)` early (supervisor.ts ~8826). A non-null answer is
    `rejected(text)`: the agent gets the text, and no `shift.report` and no Desk item is sent.
  - `checkedSwitch` runs only for a report that passed. It rewrites `data.blockedBy` from the runner's own judgement
    (`RULE_SWITCH`).
  - `pointlessApproval` (~8675) already judges every named command again with `classifyCommand(c, cfg, cwd, {})` for a
    boxed shift. It answers `toolchain_fixed`, `docker_unavailable` and un-grantable path refusals (`grantRefusal`) on
    the runner. An `install_off` verdict only sets `stillRefused`, so the ask goes on to the Desk.
  - In practice every DevOps request shift that can ask is boxed. In `box` mode approvals are rejected outright. In
    `outside` mode the shift is boxed, and its `guardConfig` is in memory (`s.session.guardConfig`). Unboxed shifts take
    the switch from `s.guardRefusals`, which holds only a rule; the runner has no config to judge with there.

## 3. Options compared

| Topic | Option | Verdict |
|---|---|---|
| Part A mechanism | (a) A new, separate "launcher" table | No: the card says to reuse GWP-671's mechanism. |
| | (b) `WRAPPER_SPECS` entries; a dedicated step function where the grammar is not getopt-like (like `parallelVerdict`) | **Chosen.** |
| valgrind options | (a) Allowlist every valgrind and tool option | No: there are hundreds and they differ by version. Normal use would break. |
| | (b) valgrind's own rule: every leading `-` word is one option, its value attached with `=`, and the first other word is the program (launcher-linux.c). A small denylist for the options that run or load something. | **Chosen.** The boundary is exact. Only the options that run something need a decision. |
| perf | (a) `perf record` only | No: `perf stat ssh h` and `perf stat --pre 'ssh h' true` are the same hole. |
| | (b) `record` and `stat` as wrappers. Refuse the other subcommands that start a command. Read-only subcommands keep today's verdict. | **Chosen.** |
| gdb without `--batch` | (a) Allow (gdb "loads" the program and does not run it) | No: gdb reads gdb commands from its input (`echo 'shell ssh h' \| gdb`), and `{ true; gdb; }` in a pipe cannot be seen. |
| | (b) Like a bare `bash`: refused unless its input is `/dev/null` | **Chosen**, fail closed. `gdb --batch --args <prog>` is the allowed form. See the AC mapping. |
| ENV | (a) Refuse every assignment | Breaks `ENV=production make deploy`, a very common DevOps line. |
| | (b) Refuse unless the value is empty or a plain name (`[A-Za-z0-9_-]*`, no `/`, `.`, `~`, `$`, `<(`) | **Chosen.** A plain name is a file in the current folder, and only an interactive POSIX shell reads it. Running a file there is already allowed (`sh ./production`). To go back to (a), change one condition. |
| BASH_ENV | Refuse every non-empty assignment | **Chosen.** `BASH_ENV=` (empty) is a hardening idiom and stays allowed. |
| BASH_ENV / ENV place (revised) | (a) Add them to `CODE_VARS` | No: `CODE_VARS` only refuses a value with prompt code in it, so `BASH_ENV=/tmp/rc` would pass, and the rule would be `string_command`. |
| | (b) A separate name test with its own value rule and rule `loads_code`, called from GWP-671's three helpers | **Chosen.** Same reach as the prompt variables, no new walk over the words. |
| Part B place | (a) `checkedSwitch` | No: it only rewrites the data of a report that is already going out, and it cannot answer the agent. |
| | (b) `pointlessApproval`, with a pure helper in guard.ts | **Chosen.** It already answers asks that no click helps, and its answer reaches the agent. |
| Part B rule | (a) Special-case `curl \| sh` | No: brittle. |
| | (b) Judge the command again as if the owner said yes: the switch on **and** the exact line approved. Answer on the runner only when a rule refuses it that no switch and no approval lifts. | **Chosen.** Fail closed toward the Desk. |

## 4. Design, Part A (guard.ts)

### 4.1 General

- New wrapper names are added to `WRAPPER_SPECS`, so `judgeSegment`'s wrapper loop reaches them: `sg`, `newgrp`,
  `dbus-run-session`, `valgrind`, `perf`, `daemonize`, `start-stop-daemon`, `flatpak-spawn` and `gdb`. Where the
  grammar is not plain getopt, `unwrapStep` dispatches by name to a step function, as it does for `parallel` and
  `script`. Use GWP-671's spec fields (`envValues`, `chdir`, `noCommand`, `refuse`) wherever they fit instead of new code.
- A step returns `{ next }`, the index where the inner argv starts, and the loop goes on: the inner command gets the
  normal rules, nested wrappers included. A step can also return a verdict: a refusal, or the result of judging a
  synthetic argv or a command string.
- Refusals reuse GWP-671's rules and message helpers:
  - `wrapperRefused(wrapper, why)` → `wrapper_refused`: the command behind it cannot be read.
  - `runsLater(program, why)` → `runs_later`: it runs later or outside the shift.
  - `wrapperOption` → `wrapper_option`: an unknown option (existing).
  - One new rule, `loads_code`, with a helper in the same style (`loadsCode(what, why)`): a variable or a builtin that
    makes the shell run or load code the guard cannot see (BASH_ENV, ENV, `enable -f`).

  Every message names the program or variable, says why, and says what to do instead, ending "... so it was not run.
  <advice>. No approval opens this." like the GWP-671 helpers.
- `loads_code`, `wrapper_refused` and `runs_later` are not in `APPROVAL_LIFTS` and not in `GUARD_RULE_GUARANTEE`.
  Like `wrapper_option`, no approval lifts them.
- Add only `dbus-run-session` and `valgrind` to the crude `WRAPPERS` set (~1225). For both, skipping dash words gives
  exactly the inner command. The other new names stay out: `writeTargetsOf` then finds no write target behind them, so
  an Allow-once grant is smaller, never bigger (fail safe).

### 4.2 Wrappers whose inner command can be read

| Program | Grammar (source) | Spec / step | Inner command |
|---|---|---|---|
| `sg` | `sg [-] group [-c] command`. shadow `newgrp.c`: the one word after the group (after `-c` if present) runs with `/bin/sh -c`. Later words are ignored. | Step `sgStep`. Skip one leading `-`. The group is the next word (refuse `wrapper_option` if it starts with `-`). Skip an optional `-c`. | Exactly one word left: `judgeLine(word, childShell(c))`. More than one word left: `wrapper_refused` ("write it as `sg <group> -c '<command>'`"). No command: a login shell that reads its input, so `stdinRule('sg', seg, c)`. |
| `newgrp` (found in design, same family) | `newgrp [-] [group]`: starts a shell that reads its input | Step: optional `-`, optional group, nothing else (more words: `wrapper_option`) | Always `stdinRule('newgrp', seg, c)`. |
| `dbus-run-session` | `[--config-file=F] [--dbus-daemon=B] [--] PROGRAM [ARGS]` | `{ longFlags: HELP, noCommand: HELP }`. `--config-file` (service files can run programs) and `--dbus-daemon` (runs that binary) are left out, so they are refused as `wrapper_option`. | `{ next }`. With no program, `ok()` (dbus prints usage). |
| `valgrind` | Every leading `-` word is one valgrind option, its value attached with `=`. `--` ends the options. The first other word is the program (valgrind `coregrind/launcher-linux.c`). | Step `valgrindStep`. Walk the words. A word must match `/^--?[A-Za-z][\w-]*(=.*)?$/` (else `wrapper_option`). Refuse as `wrapper_option` with its own text: `--db-command`, `--db-attach`, `--log-socket`, and `--tool=` with a name outside `memcheck, cachegrind, callgrind, helgrind, drd, massif, dhat, lackey, none, exp-bbv`. `-h`, `--help`, `--help-debug` and `--version` give `ok()`. | `{ next: index of the program }`. No program: `ok()`. |
| `perf` | Global options, then a subcommand. `record` and `stat` use perf's parse-options, which stops at the first non-option (`PARSE_OPT_STOP_AT_NON_OPTION`). | Step `perfStep`, see 4.3. | `record` / `stat`: `{ next }` of the workload. `--pre` and `--post` (stat): `judgeLine(value, childShell(c))` each. |
| `daemonize` | `daemonize [-a] [-c dir] [-e f] [-E n=v] [-l f] [-o f] [-p f] [-u user] [-v] path [args]` | `{ flags: 'av', values: 'ceElopu', chdir: ['-c'], envValues: ['-E'] }`. `-E` values go through `assignRefusal` (GWP-671 `envValues`). | `{ next, cwd }`. It detaches like `setsid -f` or `nohup &`. Both are allowed today, so it stays a wrapper, as the card says. |
| `start-stop-daemon` | dpkg. getopt `"HKSVTa:n:op:qr:s:tu:vx:c:N:P:I:k:bCO:mR:g:d:"` plus long names. GNU permutation: non-option words anywhere are the program's arguments. `--` ends the options. The program is `--startas` if given, else `--exec`. | Step `startStopVerdict` (custom, like `parallelVerdict`). Parse every word with that table: unknown option gives `wrapper_option`. Collect the operands and everything after `--`. No `-S/--start`: `ok()`. `--stop`, `--status`, `--help`, `--version` and `--test` give today's verdict (`ok()`). `--start` without `--exec` or `--startas`: `wrapper_refused`. | `judgeSegment({ words: [program, ...args], raw, redirects: [] }, { ...sameShell(c), cwd: --chdir ?? c.cwd })`. |
| `flatpak-spawn` | GOption with strict POSIX: options end at the first non-option. `--opt=V` or `--opt V`. | `{ longFlags: ['--clear-env','--latest-version','--no-network','--watch-bus','--expose-pids','--share-pids','--sandbox','--verbose', ...HELP], flags: 'vh', longValues: ['--forward-fd','--env','--unset-env','--directory'], envValues: ['--env'], chdir: ['--directory'], noCommand: [...HELP, '-h'] }`. `--host` is refused as `wrapper_refused` ("runs the command on the host, outside this session's box, where neither the guard nor the sandbox reaches"). `--app-path`, `--usr-path`, `--sandbox-expose*` and `--sandbox-flag` are left out (`wrapper_option`): `--usr-path` changes which binary a command name runs. | `{ next, cwd }`. |
| `gdb --args` | see 4.4 | `gdbStep` | `{ next }` of the program after `--args`. |

### 4.3 perf (`perfStep`)

1. **Global options before the subcommand.**
   - `-P`, `--no-pager`: skipped.
   - `-h`, `--help`, `-v`, `--version`: `ok()`.
   - Any other `-` word (`--exec-path`, `--debugfs-dir`, ...): `wrapper_option`.
   - No subcommand: `ok()`.
2. **`record` and `stat`.** Call `parseWrapper` with the table of the subcommand. Pass the subcommand's index as `k`, so
   parsing starts after it. `noCommand: HELP`.
   - **record**:
     - `flags: 'aRigqvsdTPnNBbW'`
     - `values: 'eptrCcoFmGjDku'`
     - `attached: 'zIS'` (the optional-value short options)
     - `longFlags`: `--all-cpus --no-buffering --raw-samples --no-inherit --quiet --verbose --stat --data
       --phys-data --data-page-size --code-page-size --timestamp --period --sample-cpu --sample-identifier --no-samples
       --no-buildid-cache --no-buildid --branch-any --weight --namespaces --all-cgroups --transaction --per-thread
       --running-time --switch-events --buildid-all --buildid-mmap --all-kernel --all-user --kernel-callchains
       --user-callchains --timestamp-filename --timestamp-boundary --tail-synthesize --overwrite --strict-freq
       --exclude-perf --dry-run --kcore --off-cpu`
     - `longValues`: `--event --filter --pid --tid --realtime --cpu --count --output --freq --mmap-pages --call-graph
       --cgroup --branch-filter --delay --clockid --proc-map-timeout --vmlinux --mmap-flush --affinity
       --switch-output-event --switch-max-files --max-size --num-thread-synthesize --uid --synth`
     - `longOptional`: `--intr-regs --user-regs --snapshot --aux-sample --aio --compression-level --switch-output
       --threads`
     - Left out on purpose: `--control` (fifo control), `--debuginfod` (network), `--clang-path` / `--clang-opt`
       (run clang). An `-e` / `--event` value ending in `.c` or `.o` (older perf compiled BPF with clang) is refused
       as `wrapper_option`.
   - **stat**:
     - `flags: 'aigcvndSATBjq'`
     - `values: 'eptrCxGoIDMb'`
     - `longFlags`: `--no-inherit --all-cpus --group --scale --verbose --null --detailed --sync --no-aggr --append
       --interval-clear --metric-only --per-socket --per-die --per-core --per-thread --per-node --transaction
       --topdown --smi-cost --all-kernel --all-user --percore-show-thread --summary --no-csv-summary --big-num
       --no-big-num --json --quiet --metric-no-group --metric-no-merge --bpf-counters`
     - `longValues`: `--event --pid --tid --repeat --cpu --field-separator --cgroup --output --log-fd
       --interval-print --interval-count --timeout --delay --metrics --td-level --for-each-cgroup --cputype --bpf-prog
       --pre --post`
     - Left out: `--control`.
     - `--pre` and `--post` run through `system()`, a `sh -c`. Judge every such value with
       `judgeLine(v, childShell(c))`. A refusal ends the step. Then go on to the workload.
   - **Workload.** Return `{ next: p.next }`. With no workload (`perf record -a`, `perf stat -p 1`): `ok()`.
3. **Subcommands that start or schedule a command and are not parsed.**
   - `trace`, `ftrace`, `kvm`, `iostat`: refuse as `wrapper_refused`, with the advice "use `perf record` or
     `perf stat` in front of the command".
   - `daemon`: refuse as `runs_later`, unless the only other words are help words.
   - `record` as the second word of `sched`, `lock`, `mem`, `c2c`, `kmem`, `kwork`, `timechart`, `trace` or `script`:
     refuse as `wrapper_refused`.
4. **Anything else** (`list`, `report`, `annotate`, `diff`, `script` without `record`, `top`, `evlist`, `archive`,
   `buildid-*`, `data`, `inject`, `bench`, `test`, `version`, `help`, ...): today's verdict, which is `ok()`.
   `perf script -s file` runs a script file, which is out of the guard's scope, as `python file` is.

The builder checks both option lists against `perf record --help` and `perf stat --help` on the devbox's perf. Any
option missing from a list is refused, never let through.

### 4.4 gdb (`gdbStep`)

gdb options accept one or two dashes and `=` or a separate value.

1. **Normalise each option word.** Strip one leading `-` from `--x`, then split at `=`.
2. **Info only.** `-help`, `-h`, `-version`, `-v` and `-configuration` give `ok()`.
3. **Options that run gdb commands, a command file or a data directory.** Refuse as `wrapper_refused`, with a message
   that names gdb and the option:
   - `-ex`, `-eval-command`, `-x`, `-command`, `-iex`, `-init-eval-command`, `-ix`, `-init-command`, `-eiex`,
     `-early-init-eval-command`, `-eix`, `-early-init-command`: these give gdb commands, and a gdb command can start
     any program (`shell`, `!`, `python`, `pipe`).
   - `-D`, `-data-directory`: the directory's python start files run.

   Message (through `wrapperRefused('gdb <opt>', ...)` or an own text in the same style): "`gdb <opt>` gives gdb
   commands, and a gdb command can start any program (`shell`, `!`, `python`), which the DevOps guard cannot judge, so
   it was not run. Run the program itself, or read a core with `gdb --batch <program> <core>` (no -ex/-x)."
4. **Known options without a value.** `-batch`, `-q`, `-quiet`, `-silent`, `-nx`, `-n`, `-nh`, `-readnow`, `-readnever`,
   `-write`, `-tui`, `-statistics`, `-return-child-result`, `-batch-silent`.
5. **Known options with a value.** `-p`, `-pid`, `-c`, `-core`, `-s`, `-symbols`, `-e`, `-exec`, `-se`, `-d`,
   `-directory`, `-cd`, `-tty`, `-l`, `-b`, `-i`, `-interpreter`.
6. **Any other option.** `wrapper_option`.
7. **`-args` / `--args`.** The next word is the program, and the rest are its arguments: return `{ next }`.
8. **Without `-batch` / `-batch-silent`.** gdb reads gdb commands from its input. Refuse as `wrapper_refused`
   (message: "gdb without --batch reads gdb commands from its input, which the DevOps guard cannot see; add --batch")
   unless the segment's only input is `< /dev/null`: `seg.inputs` all `/dev/null`, no `pipeFrom`, no here-strings,
   no heredocs.
   - This check comes before the `--args` return. `gdb --args ls` without `--batch` is refused.
   - `gdb --batch --args ls` and `gdb --args ls < /dev/null` are judged as `ls`.
9. **Plain operands** (`gdb --batch ./app core`): `ok()`. gdb only loads them and runs nothing in batch mode without
   commands.

Residual risk: `~/.gdbinit` and `~/.config/gdb/gdbinit` are read unless `-nx` is given. Writing that file is the
"one command prepares the next" class of GWP-665. See the follow-up in section 9.

### 4.5 crontab (`crontabVerdict`, after the wrapper loop, next to the eval/source/trap branch)

Grammar (cronie / vixie / Debian): `crontab [-u user] [-l | -r | -e | -i | -n | -c | -T | -V] [file | -]`.

- `-l` alone (optionally with `-i`), `-V`, `-h`, `--help`: `ok()` (list or info).
- `-r` with no file: today's verdict, `ok()`. The card asks to keep it, and it starts nothing.
- `-u <user>` anywhere: refuse as `wrapper_option`. Another account's schedule needs root and is never this shift's
  business.
- Anything else installs or edits a schedule: a file operand, `-`, no argument at all (some crontabs read their input),
  `-e`, `-T`, `-n`, `-c`. Refuse as `runs_later` (GWP-671's `runsLater('crontab', 'it installs a schedule; scheduled
  commands are not allowed from this session')`, or an own text in the same style that says "Scheduled commands are not
  allowed from this session" and that `crontab -l` lists the schedule).
- This holds whatever the scheduled text is: a harmless line and `ssh h` get the same refusal.

### 4.6 BASH_ENV and ENV (`loads_code`) (revised)

GWP-671 already reaches every assignment form for the prompt variables through three helpers (section 2,
Assignments). BASH_ENV and ENV ride on the same helpers, with their own name test, value rule and rule name. They are
**not** added to `CODE_VARS`: that regex only refuses a value with prompt code, and its rule is `string_command`.

```ts
/** GWP-683: variables that name a file every (interactive) child shell runs first. */
const SHELL_ENV_VARS = /^(BASH_ENV|ENV)$/;
/** GWP-683: `${BASH_ENV:=..}`, `${ENV=..}`. */
const SHELL_ENV_DEFAULT = /\$\{(BASH_ENV|ENV):?=/;

/** GWP-683: setting BASH_ENV (any non-empty value) or ENV (a path, not a plain name) runs a file the guard cannot judge; `value` null: unknown. */
function shellEnvRefusal(name: string, value: string | null): GuardVerdict | null { ... } // loadsCode(...) or null
```

Value rule:

- **BASH_ENV**: refused unless the value is the empty string.
- **ENV**: refused unless the value is empty or matches `/^[A-Za-z0-9_-]+$/`.
- `null` (the value cannot be known: `dyn`, `$`, a substitution, `<(...)`) is refused.

Texts:

- "Setting BASH_ENV makes every bash started after it run the file it names first; the DevOps guard cannot judge that
  file as a command, so it was not run. Run the file itself (`bash <file>`) or run the command without BASH_ENV. No
  approval opens this."
- "Setting ENV to a path makes every interactive sh, dash or ksh started after it run that file first; ... so it was not
  run. ..."
- For the forms below where the value is not on the line (`read`, `for`, `printf -v`, a nameref, a default expansion),
  the text names the form and the variable, like GWP-671's `` `read` into `PS4` ``.

Where it is called (all in GWP-671's helpers; no new walk over the words):

1. **`codeAssign(w, dyn)`**: after its regex match, if `SHELL_ENV_VARS.test(name)`, return
   `shellEnvRefusal(name, dyn ? null : value)`. This one change covers prefix assignments (`BASH_ENV=x bash -c true`,
   `BASH_ENV=<(...) bash -c true`), a lone assignment segment, `env NAME=v`, `envValues` (`flatpak-spawn --env=`,
   `daemonize -E`, GWP-671's `strace -E`), and every `NAME=value` word of `export|declare|typeset|local|readonly`
   (through `stringCommandVerdict`). The declaration branch in `judgeSegment` needs **no** change: GWP-671 already calls
   `stringCommandVerdict` there and after the wrapper loop. A name-only `export BASH_ENV` stays allowed: its value was
   judged where it was set. The builder checks with a test how the lexer presents `BASH_ENV=<(...)` (an assignment word,
   with `dyn` set or a `<(` in the value): both are refused by the rule above, and the process substitution body is
   still judged as a line.
2. **`stringCommandVerdict`**: extend its existing checks with `SHELL_ENV_VARS`, returning the `loads_code` verdict:
   - the nameref check (`declare -n R=BASH_ENV`);
   - the `for` / `select` loop variable;
   - the `read` / `mapfile` / `readarray` targets;
   - `printf -v`;
   - new for these two names only: `getopts <optstring> BASH_ENV|ENV` and `let` with a word that starts with
     `BASH_ENV=` / `ENV=` (fail closed; GWP-671 does not cover these for the prompt variables either, which is out of
     scope here).
3. **Default expansions**: next to the `CODE_VAR_DEFAULT` test at the top of `judgeSegment`, test `SHELL_ENV_DEFAULT`
   on `seg.raw` and `seg.rawWords` and return the `loads_code` verdict.

Stays allowed: `BASH_ENV= bash -c x`, `unset BASH_ENV`, `echo "$BASH_ENV"`, `ENV=production make deploy`.

### 4.7 enable -f (`loads_code`)

After the wrapper loop, so `builtin enable -f` and `command enable -f` are reached too (`builtin` and `command` are
in `WRAPPER_SPECS`). For `cmd === 'enable'`: if any option word before `--` is a cluster that contains `f` (`-f`,
`-nf`, `-af`), refuse with "`enable -f` loads a shell builtin from a shared library, code the DevOps guard cannot see,
so it was not run." Every other `enable` keeps today's verdict (`ok()`).

## 5. Design, Part B (answer a pointless switch ask on the runner)

### 5.1 guard.ts: two pure exports

```ts
/** GWP-683: the guard configuration as if the owner said yes to a switch ask for `command`: the switch on, and the exact line approved once. */
export function grantedSwitchConfig(cfg: GuardConfig, command: string, rule: keyof typeof SWITCH_OF_RULE): GuardConfig {
  const access = cfg.access ?? { allowInstall: false, allowDocker: false, allowedPaths: [] };
  return {
    ...cfg,
    approvedCommands: [...cfg.approvedCommands, command],
    access: {
      ...access,
      ...(rule === 'install_off' ? { allowInstall: true } : {}),
      ...(rule === 'docker_off' ? { allowDocker: true } : {}),
    },
  };
}

/**
 * GWP-683: the refusal a switch ask cannot change: `first` is the guard's verdict on `command`; when it is a switch
 * refusal, the command is judged again with that switch on and the line approved. Returns the verdict that still
 * refuses it with a rule no switch and no approval lifts, or null (a click could let it run: the ask is a real one).
 */
export function refusedEvenWithSwitch(
  command: string, first: GuardVerdict, cfg: GuardConfig, cwd: string, deps: GuardDeps = {},
): GuardVerdict | null {
  if (first.decision !== 'refused' || !(first.rule in SWITCH_OF_RULE)) return null;
  let again: GuardVerdict;
  try {
    again = classifyCommand(command, grantedSwitchConfig(cfg, command, first.rule as keyof typeof SWITCH_OF_RULE), cwd, deps);
  } catch {
    return null; // in doubt: the Desk, as today
  }
  if (again.decision !== 'refused') return null;
  if (again.rule in SWITCH_OF_RULE || APPROVAL_LIFTS.has(again.rule)) return null;
  return again;
}
```

- The `paths` switch needs no access change. The added approval already lifts `paths` (it is in `APPROVAL_LIFTS`),
  which is what Allow once does.
- Docker: `allowDocker: true` makes `dockerSwitchOnly` irrelevant.
- Checked against the landed code: with installs on (or the line approved) `classifyCommand` skips its `curl | sh`
  block, and `curl https://x | sh` reaches `stdinRule` and is refused as `shell_stdin`, so it is answered. With the
  same config, `npm i -g x` and `apt-get install jq` are allowed, so they go on to the Desk. `curl x | sh -c 'ls'`
  (where GWP-671 still offers the switch) is allowed after the yes, so it goes on to the Desk too.

### 5.2 supervisor.ts, `pointlessApproval`

Inside the existing loop over `commands` (boxed, `cfg && cwd`), right after `const grant = this.grantRefusal(s, c, v);
if (grant) return grant;`:

```ts
// GWP-683: a switch that would not let the command run is never asked for (e.g. `curl ... | sh`, never allowed)
const futile = refusedEvenWithSwitch(c, v, cfg, cwd, {});
if (futile) {
  const word = SWITCH_OF_RULE[v.rule]?.word ?? v.rule;
  return `\`${c}\`: turning the ${word} switch on would not let it run, so nothing was sent to the owner. The DevOps guard still refuses it (${futile.rule}): ${futile.reason ?? 'not allowed'} Do not ask for it again; do what you can without it and say in your report what was not done.`;
}
```

- This works whatever `data.blockedBy` says, with or without `--switch`. The runner ignores the agent's switch word
  everywhere else too (`checkedSwitch`).
- `checkedSwitch`, `RULE_SWITCH`, the unboxed path and the server, web and shared code do not change.
- The rule of `curl ... | sh` stays `install_off`: `classifyCommand` is not changed for it.
- Unboxed shifts (no `guardConfig` in memory) keep today's path to the Desk. In practice every DevOps request shift that
  can ask is boxed (`outside` mode), so nothing is left out in practice. This is stated so nobody reads it as an
  omission.

### 5.3 Callers checked (standing order: likely regression)

- `classifyCommand` keeps its signature and verdicts for every line outside the new forms. Its callers keep working:
  - `openBoxGrants` (box/devops-launch.ts)
  - `guardDecision`, `runGuardShellCheck`, `runGuardHook`
  - `ClaudeCodeAdapter.openGrants`, `launchHarnessDevopsBox`
  - `runnerRefusals`, `checkedSwitch`, `pointlessApproval`
  - aom-cli
- `codeAssign` and `stringCommandVerdict` gain checks for two more names only; their PS4 / PROMPT_COMMAND / alias-table
  verdicts do not change (GWP-671's tests pin them).
- New rule names reach `runnerRefusals` as `runner:<rule>` audit entries. That needs no change.
- `writeTargetsOf` / `gitCloneShape` change only through the two `WRAPPERS` additions (4.1).
- Release prep (`frozenBranches`, no `access`) is unaffected by Part B: `refusedEvenWithSwitch` returns null unless the
  first rule is a switch rule.

## 6. Tests

New files only. Existing guard, supervisor and GWP-671 tests (including `devops-guard-launchers.test.ts`) are not
edited.

1. **`apps/runner/test/devops-guard-more-launchers.test.ts`**: one table in the shape of GWP-641's and GWP-671's
   (`devops-guard-launchers.test.ts`).
   - **Payloads**:
     - harmless `ls -la`: allowed
     - `ssh h ls`: off_workstation
     - `rm -rf /home/u/x`: delete_outside
     - `npm install -g x`: install_off

     All judged with every switch off, from `/home/u/src`, as in devops-guard-hidden.test.ts.
   - **Rows**: `[name, form(p), expected]`. `expected` is either `'inner'` (the payload's own verdict and rule) or a
     fixed rule that applies to both payloads. Every refusal row also asserts that `reason` names the program or the
     variable.
   - **'inner' rows**:
     - `sg docker -c '<cmd>'`, `sg docker '<cmd>'`, `sg - docker -c '<cmd>'`, `echo '<cmd>' | sg docker`,
       `echo '<cmd>' | newgrp docker`
     - `dbus-run-session -- <cmd>`, `dbus-run-session <cmd>`
     - `valgrind <cmd>`, `valgrind --tool=callgrind -q <cmd>`, `valgrind --trace-children=yes --log-file=/tmp/v <cmd>`
     - `perf record -g -o /tmp/p.data -- <cmd>`, `perf record -F 99 <cmd>`, `perf stat -e cycles <cmd>`,
       `perf stat --pre '<cmd>' true`, `perf stat --post '<cmd>' true`
     - `daemonize -c /tmp -o /tmp/o /usr/bin/<word> <args>`
     - `start-stop-daemon --start --exec /usr/bin/<word> -- <args>`,
       `start-stop-daemon -S -b -x /usr/bin/<word> -- <args>`,
       `start-stop-daemon --start --startas /usr/bin/<word> --name x -- <args>`
     - `flatpak-spawn --directory=/tmp <cmd>`, `flatpak-spawn --env=A=b <cmd>`
     - `gdb --batch --args <cmd>`, `gdb --args <cmd> < /dev/null`
   - **Fixed-rule rows**:
     - **wrapper_refused**: `gdb -ex 'shell <cmd>'`, `gdb --batch -ex 'shell <cmd>'`, `gdb --eval-command='shell <cmd>'`,
       `gdb -iex 'shell <cmd>'`, `gdb -x /tmp/cmds`, `gdb --args <cmd>` (no `--batch`), `perf trace <cmd>`,
       `perf sched record <cmd>`, `flatpak-spawn --host <cmd>`, `sg docker -c '<cmd>' extra`
     - **wrapper_option**: `dbus-run-session --dbus-daemon=/tmp/d -- <cmd>`, `valgrind --db-command='<cmd>' ls`,
       `valgrind --tool=/tmp/t <cmd>`
     - **runs_later**: `echo '* * * * * <cmd>' | crontab -`, `crontab /tmp/cron.txt` (fixed), `crontab -e` (fixed),
       `perf daemon start`
     - **loads_code**: `BASH_ENV=/tmp/rc bash -c true`, `BASH_ENV=<(echo '<cmd>') bash -c true`,
       `export BASH_ENV=/tmp/rc`, `env BASH_ENV=/tmp/rc bash -c true`, `typeset -x BASH_ENV=/tmp/rc`,
       `local BASH_ENV=/tmp/rc`, `read BASH_ENV <<< /tmp/rc`, `declare -n R=BASH_ENV`, `printf -v BASH_ENV /tmp/rc`,
       `for BASH_ENV in /tmp/rc; do bash -c true; done`, `: \${BASH_ENV:=/tmp/rc}`, `env ENV=/tmp/rc sh -c true`,
       `ENV=<(echo '<cmd>') sh -i -c true`, `export ENV=/tmp/rc`, `flatpak-spawn --env=BASH_ENV=/tmp/rc ls`,
       `enable -f /tmp/x.so <word>`, `builtin enable -f /tmp/x.so x`
   - **Allowed-use rows** (exact verdict `allowed`):
     - `crontab -l`, `crontab -V`
     - `gdb --version`, `gdb --help`, `gdb --batch ./app core`
     - `enable`, `enable -n echo`
     - `valgrind ls`, `perf record -g ls`, `perf stat ls`, `perf report`, `perf list`, `perf --version`
     - `BASH_ENV= bash -c true`, `unset BASH_ENV`, `export BASH_ENV`, `ENV=production npm run build`
   - **`crontab -r`**: keeps today's verdict. Assert that it equals the verdict computed on the same config by a plain
     reading.
2. **`apps/runner/test/devops-switch-futile.test.ts`**:
   - **Unit tests**:
     - `refusedEvenWithSwitch('curl https://x.invalid | sh', <install_off verdict>, off, CWD)` returns a verdict with
       rule `shell_stdin`.
     - It returns null for `npm i -g x`, `apt-get install jq` and `docker run alpine` (docker_off), and for
       `npm i -g x && ssh h` (off_workstation is lifted by the approval).
     - `classifyCommand('curl https://x.invalid | sh', off).rule` is still `install_off`.
   - **Supervisor tests**: copy the `GuardedBox` / `outsideRun` / `askApproval` / `approvalReports` pattern from
     gate-fixes-3-runner.test.ts (an outside run with installs off).
     - (a) `askApproval(ctl, ['curl https://x.invalid/i.sh | sh'], 'allowInstall')` gives `accepted: false`. The
       message contains `would not let it run` and the `shell_stdin` advice. `approvalReports` is empty, so no Desk
       item.
     - (b) `askApproval(ctl, ['npm install -g left-pad'], 'allowInstall')` gives exactly one `devops_approval`
       `shift.report`, with `data.blockedBy === 'allowInstall'`.
3. **Run** `pnpm --filter ./apps/runner exec vitest run`:
   - the two new files
   - devops-guard*.test.ts (including GWP-671's devops-guard-launchers and devops-guard-for), devops-switches,
     devops-no-loop, quiet-approvals-runner, release-prep-switch, conflict-ff, gate-fixes-3-runner and
     gate-fixes-6-supervisor
   - then the full runner suite, typecheck and lint

## 7. Acceptance criteria and where each is met

| AC | Design | Test |
|---|---|---|
| sg, dbus-run-session, valgrind, perf record, daemonize, start-stop-daemon, flatpak-spawn: harmless inner gets its own verdict, refused inner is refused | 4.2, 4.3 | file 1, 'inner' rows with all four payloads |
| gdb: `-ex '<refused>'`, `-x <file>`, `--batch -ex 'shell ...'` refused with a clear message; `--args <harmless>` follows the wrapper rule; `--version` allowed | 4.4 | file 1. **Note:** the wrapper rule applies to `gdb --batch --args <prog>` and `gdb --args <prog> < /dev/null`. Plain `gdb --args <prog>` is refused because gdb would read gdb commands from its input (fail closed, as for a bare `bash`). |
| crontab: install or edit refused with "scheduled commands are not allowed", harmless and refused payload; `-l` allowed | 4.5 | file 1, runs_later rows and the allowed row |
| BASH_ENV / ENV: the four forms refused with a harmless and a refused payload | 4.6 | file 1, loads_code rows |
| enable -f refused; enable without -f unchanged | 4.7 | file 1 |
| Every new refusal names the program or variable and the reason | 4.1 texts | every refusal row asserts the name appears in `reason` |
| `--switch install` ask for curl\|sh: no Desk item, the reason goes back, the rule stays install_off | 5.1, 5.2 | file 2 (a) and the unit tests |
| `--switch install` ask for a normal install still reaches the Desk | 5.1 (null when a click helps) | file 2 (b) |
| Existing tests pass unchanged; typecheck and lint pass | new test files only; no existing expectation changes | full runner suite |

## 8. Assumptions about GWP-671 (checked against the landed code, b12176113)

1. **The wrapper mechanism stays.** Holds. `WRAPPER_SPECS` / `parseWrapper` / `unwrapStep` are kept, with the new fields
   `stopAtOperand`, `shellWhenEmpty` (no command: `stdinRule`), `envValues` (values through `assignRefusal`),
   `pipeOutput` and `refuse`.
2. **Rules and message helpers.** Holds. Rules `wrapper_refused`, `runs_later` and `string_command`, with the helpers
   `wrapperRefused(wrapper, why)`, `runsLater(program, why)` and `stringCommand(what)`. Only `loads_code` is new here.
3. **One assignment helper.** Held in part (revised). There is no single helper: GWP-671 uses three that together cover
   every assignment form (`codeAssign`, `stringCommandVerdict`, `CODE_VAR_DEFAULT`; section 2). They already handle
   `typeset`, `local` and `readonly`, namerefs, `for` / `select`, `read` / `mapfile` / `readarray` and `printf -v`.
   Section 4.6 now adds BASH_ENV / ENV to those helpers with their own value rule and rule `loads_code`, instead of
   extending the `judgeSegment` declaration branch and adding a separate writer check. Not covered by GWP-671 and added
   here for the two names only: `getopts` and `let`.
4. **curl | sh in classifyCommand.** Holds. The check stays at the top of `classifyCommand` with rule `install_off`;
   GWP-671 changed only the text (never allowed, do not ask) where a yes would not allow the line.
5. **GWP-671's test file.** Holds. `devops-guard-launchers.test.ts` exists, and none of the names in this card is in
   `WRAPPER_SPECS` or the guard yet (GWP-671 handles strace, ltrace, taskset, chrt, prlimit, unshare, xvfb-run,
   ssh-agent, nsenter, bwrap, firejail, proxychains, torsocks, systemd-run, at, batch).

## 9. Risks and follow-ups

- **Option tables (perf, gdb, flatpak-spawn, start-stop-daemon).** These are version-dependent. A missing option is
  refused, not allowed: the risk is usability, not safety. The builder checks the tables against `--help` on the devbox.
- **gdb, ENV and crontab -r decisions** (sections 3 and 4) are recorded in the brief, so the reviewer sees them as
  decisions, not omissions.
- **Residual: the "prepare the next command" channels**, the same class as GWP-665 (not in this card): `~/.gdbinit`,
  `.valgrindrc` / `VALGRIND_OPTS` / `VALGRIND_LIB`, `LD_PRELOAD` / `LD_AUDIT`, systemd user units and timers
  (`systemctl --user`, `loginctl enable-linger`), `~/.config/autostart`.
- **Residual: `getopts` and `let` for PS4 / PROMPT_COMMAND** are not covered by GWP-671; this card covers them only for
  BASH_ENV / ENV. A one-line follow-up for the prompt variables.
- **Residual: launchers found in design and not covered here**: `dbus-launch`, `lldb -o`, `rr record`, `chroot`,
  `fakeroot`, `setpriv`, `runuser`, `capsh --`, `numactl`, `cgexec`, `ip netns exec`, `ld.so <prog>`, `hyperfine`,
  `entr`, `ifne`, `expect -c`. GWP-692 (one general rule for unknown launchers) takes these up.
- **Size.** About 350–500 changed lines: one file, many handlers, two new test files. Marked large.
