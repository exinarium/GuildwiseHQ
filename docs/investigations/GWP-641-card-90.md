# GWP-641 (Card 90): the DevOps guard judges commands hidden by quoting, pipes to a shell, variables and wrapper options

Security fix in `apps/runner/src/devops/guard.ts`. It builds on GWP-636, which is built on branch
`guildwise/gwp-636-security-bug-the-shared-devops-guard-all` (commit 09ab2f66f) but not merged yet. Line numbers below
are from that branch.

## The question

Each form in the card's table gets past `classifyCommand` today, even though the plain command it hides is refused.
What has to change so every hidden form gets the plain command's verdict? Where the guard cannot tell what runs, it
must refuse (fail closed), and the refusal must say how to rewrite the command.

## Findings: why each form gets through (base = GWP-636 branch)

| Form | Root cause in the code |
|---|---|
| `$'ssh' h ls` | `lexShell` treats `$` before `'` as a plain character, so the word becomes `$ssh`. `baseName('$ssh')` is no known command, so it is allowed. `$"..."` has the same problem. |
| `ssh\`+newline+` h ls` | Already fixed by GWP-636 (the lexer drops `\`+newline; its test `'ss\\\nh h'`). This card only adds the test rows and the approval rule (see R6). |
| `</dev/null ssh h` | In the `<` branch the lexer calls `endWord()` and nothing else, so the next word (`/dev/null`) becomes the **command word**. `0</dev/null ssh` also pushes `0` as a word, because the digit strip only happens before `>`. |
| `bash <<< 'ssh h ls'` | `<<<` is not recognised. The second `<` is read as the start of a heredoc whose delimiter is `ssh h ls`, and its body never comes, so the segment is `bash` with no `-c`, which is allowed. |
| `echo 'ssh h ls' \| bash`, `\| sh -s` | `judgeSegment` judges a shell only when it has `-c`. A shell that reads commands from stdin is allowed whatever feeds it. |
| `trap 'ssh h ls' EXIT` | `trap` is an ordinary command, and its action string is never judged. |
| `X=ssh; $X h ls`, `${X:-ssh} h ls` | The command word `$X` gets `baseName` → `$X`, which is no known command. Nothing resolves variables. |
| `bash -c -- 'ssh h'` | `words[indexOf('-c') + 1]` is `--`, so the line `--` is judged. Bash takes the command string from the first operand after **all** options. |
| `env -u A ssh h`, `exec -a x ssh h`, `ionice -c 2 ssh h`, `stdbuf -o L ssh h`, `timeout --signal KILL 10 ssh h` | The wrapper loop (`judgeSegment`, "look through wrappers") drops each `-x` word but not its **value**, so the value (`A`, `x`, `2`, `L`, `KILL`) becomes the command. Only `nice -n` and some `xargs` options know they take a value. `env -S 'ssh h ls'` drops `-S` and then judges the single word `ssh h ls`. |
| `watch`, `parallel`, `flock`, `script -c`, `busybox sh -c` | These are not in `WRAPPERS`, so the guard judges them as plain commands. |
| `find /tmp -exec ssh h ls ;` (`-execdir`, `-ok`, `-okdir`) | The `find` branch only looks at `-delete` and `-exec rm`. Worse, `find /tmp -exec rm -rf /home/u/x ;` returns `ok('delete_inside')` from the start-path check without ever judging the action. |
| `cd /tmp & rm -rf y`, `cd /tmp \| rm -rf y` | `judgeLine` moves `here.cwd` on every `cd`, but a `cd` in a background job or a pipeline part runs in a subshell. The lexer drops the operator, so `judgeLine` cannot tell. |

Related forms found while reading (the same root causes, fixed by the same mechanisms below):

- `env DOCKER_HOST=tcp://x docker ps`: the wrapper loop drops `NAME=VALUE` words without the DOCKER_HOST/KUBECONFIG check that prefix assignments get.
- `env -C /home/u rm -rf src`: env changes the folder and the guard ignores it.
- `bash <(echo 'ssh h')`, `source <(curl …)`, `bash /dev/stdin`: text fed to a shell through a file name.
- `$(echo ssh) h ls`, `` `echo ssh` h ``, `/usr/bin/ss? h`, `{ssh,} h ls`: a command word that is not a literal name.
- `find /tmp -exec rm -rf /home/u/x ;` (above): an action that is never judged.

Scan mode (`scanVerdict`) is already an allowlist. It refuses every `$`, every shell, every wrapper and every compound line,
so none of these forms passes a scan. It is affected only by the input-redirect change (see Risks).

## Options compared

**A. Normalise the line into plain text, then judge it** (decode `$'..'`, substitute variables, strip wrappers, splice
in piped echo text). Rejected. Rewriting text is lossy: it can re-introduce quotes, and spliced text changes `seg.raw`,
which approvals match against. It is also a second parser, which the card forbids.

**B. Teach GWP-636's lexer the missing tokens and give `judgeSegment` the facts it needs** (operator context, stdin
sources, per-word "literal or not" flags, option tables per wrapper). Each derived command string is judged by the same
`judgeLine`, flagged as derived. Chosen. It reuses the one parser and keeps every existing rule in `judgeSegment`. The
fail-closed points are explicit.

**C. Refuse every line that contains any of the hidden-form tokens** (`$'`, `<<<`, `| bash`, `trap`, `$X` as a word, an
unknown wrapper). Simplest, but it fails the "gets the verdict of the plain command" requirement and the must-stay-allowed
list (`trap 'rm -rf /tmp/work' EXIT`, `timeout 60 pnpm test`, `$D/node_modules/.bin/pnpm`). Used only as the fallback
inside B, where the guard really cannot tell (unknown option, unknown variable, non-literal stdin).

On the planner's open points: (a) variables are resolved in `judgeLine`/`judgeSegment`, **not** in the splitter. The
lexer only marks which words are not literal and keeps the word as written. The values depend on the order of segments,
on scopes and on conditions, and that is `judgeLine`'s job. (b) The option tables live in `guard.ts` next to `WRAPPERS`,
as one `WRAPPER_SPECS` record. (c) The folder per segment comes from GWP-636's scope mechanism: pipeline parts and `&`
lists become synthetic scopes, so the existing save/restore handles them.

## Design

All changes are in `apps/runner/src/devops/guard.ts` and the tests. No caller changes (see "Callers").

### 0. The scope comment (R8)

Move the module doc comment (now after the imports, lines 20-33) to **line 1 of the file**, above the imports, so that
"guard.ts starts with one comment" holds literally. Replace its last paragraph with:

> The guard reads the command line only. What an interpreter or a script file does (`python3 -c`,
> `awk 'BEGIN{system()}'`, `bash file.sh`, `source file`) is out of its scope: the OS sandbox is the boundary there. The
> classifier looks through pipes, `&&`, `;`, subshells, groups, substitutions, `bash -c`, `eval`, `trap`, text fed to a
> shell, variables set on the line and the wrappers in `WRAPPER_SPECS`. Where it cannot tell what runs, it refuses.

### 1. Lexer additions (`lexShell`, GWP-636)

New fields on `ShellSegment`. Make them optional on `Segment`, so the synthetic segments built by `xargs` and others keep
compiling:

```ts
export interface ShellSegment extends Segment {
  // GWP-636: scopes, subs, heredocs
  /** Per word: the word as written (quotes kept), for the variable expander. */
  rawWords: string[];
  /** Per word: it holds an expansion ($NAME, ${..}, $( ), backticks) outside single quotes. */
  dyn: boolean[];
  /** Per word: it holds an unquoted glob (*, ?, [..]) or brace expansion ({a,b}, {1..3}). */
  glob: boolean[];
  /** Targets of `<`, `N<` and `<>` (`<>` is also kept in `redirects`: it can create the file). */
  inputs: string[];
  /** Here-string words (`<<< word`). */
  herestrings: Array<{ text: string; dyn: boolean }>;
  /** The raw text is not what the shell runs ($'..', $"..", `\`+newline): never matches an approval (R6). */
  rewritten: boolean;
  /** Stdin from a pipe: the index of the single simple segment feeding it, 'compound' when a group, a
   *  compound or several commands feed it, null when not piped. */
  pipeFrom: number | 'compound' | null;
}
```

Token changes:

1. **`$'...'`** (outside any quote, `$` then `'`): read up to the closing `'`, honouring `\'` and `\\`. Decode it with
   `decodeEscapes(s, 'ansi-c')` (below), append to `cur`, set `curQuoted = true` and `rewritten = true`. The word is
   literal (`dyn` stays false). **`$"..."`**: drop the `$` and read the rest as a normal double-quoted string. Set
   `rewritten`.
2. **`\`+newline**: GWP-636 already drops it. Also set `rewritten = true` on the segment.
3. **`<`** (not `<<`, not `<(`): strip a pure-digit `cur` first (`0<`, as is already done for `>`). `<&N` and `<&-` are
   descriptors, so no target. `<>` sets both an input and a write redirect. Otherwise the next word goes into `inputs`
   (a new `inputNext` flag, handled in `endWord` like `redirectNext`). It is **not** a command word any more.
4. **`<<<`**: test for it **before** the heredoc branch (`text[i+1]==='<' && text[i+2]==='<'`). The next word goes into
   `herestrings` with its `dyn` flag.
5. **`dyn`/`glob` per word**: set `dyn` when `$` is followed by a name character, `{`, `(`, a digit or one of `@*#?$!-`,
   or a backtick starts, outside single quotes. Set `glob` for an unquoted `*`, `?`, a `[` with a closing `]` later in
   the same word, or an unquoted `{` with a `,` or `..` before its `}`. A lone `[`, `[[`, `{` or `}` stays literal.
   Keep `rawWords` from `wordRawStart`.
6. **Operator context, for R5 and R3.** Keep three stacks, one entry per nesting level. Push an entry on `(` at command
   position and on the frame openers `{`, `if`, `while`, `until`, `case`, `for`, `select` (unquoted, at command
   position). Pop it on `)`, `}`, `fi`, `done`, `esac`. The stacks:
   - `listStart`: index of the first segment of the current and-or list;
   - `elemStart`: index of the first segment of the current pipeline element;
   - `piped`: the current element is fed by a pipe (and from which source).

   Operators:
   - `|` / `|&`: **wrap** `segs[elemStart..]` in a new scope. The next element gets
     `pipeFrom = (that element is exactly one segment and not a frame or scope) ? its index : 'compound'`. Its first
     segment gets that value; every other segment inside it gets `'compound'`.
   - `&&`, `||`, `;`, newline, single `&`, the end of the text, and closing a frame or scope: if the current element was
     piped into, wrap it too. Then reset `elemStart`.
   - single `&` (not `&&`, `&>`, `>&`): after the element wrap, wrap `segs[listStart..]` in a new scope.
   - `;`, newline, `&`: reset `listStart`.

   **Wrap** means: take a fresh scope id from `nextScope` and `seg.scopes.splice(depth, 0, id)` for each segment in the
   range, where `depth` is the current `( )` depth. GWP-636's `judgeLine` then restores folder and variables on leaving
   the scope, with no change to that logic. When a range is wrapped twice (element, then `&` list), the list ends up as
   the outer scope, as in the shell.

   Examples: `cd /tmp & rm -rf y` → `cd` is in scope A and `rm` in none, so `rm` is judged in the original folder.
   `cd /tmp && rm -rf y &` → both are in scope A, so `rm` is judged in /tmp (that is where it runs). `ls | cd /tmp && rm -rf y`
   → `cd` is in its own element scope, so `rm` is in the original folder. `{ cd /tmp; } & rm -rf y` → the frame keeps
   `listStart` at `{`, so `cd` is wrapped.

`splitSegments`, `substitutions` and `parseShellLine` keep their signatures. `splitSegments('</dev/null ssh h')` now gives
`words: ['ssh','h'], inputs: ['/dev/null']`.

### 2. Escape decoding (one helper)

`decodeEscapes(s, mode: 'ansi-c' | 'echo' | 'printf'): string` handles `\a \b \e \E \f \n \r \t \v \\ \' \" \?`, octal
(`\nnn` for ansi-c and printf, `\0nnn` for echo), `\xHH`, `\uHHHH`, `\UHHHHHHHH` and `\cX`. It keeps unknown escapes as
written, as bash does. It serves `$'..'`, `echo -e`, `printf` formats and `%b`.

### 3. Context flags and approvals (R6)

Two additions to `Ctx`:

- `derived?: boolean`: the command text being judged was decoded from a word, not read from the line as written. It is
  set when judging: a shell `-c` string, `eval`, a here-string or literal text piped into a shell, a `trap` action,
  `env -S`, `flock -c`, `script -c`, `watch`, `parallel`, `find` actions, `xargs` inner commands, `busybox` applets and
  a command word resolved through a variable.
- `line: string`: the whole original command line (set in `classifyCommand`).

`approvedHere(c, seg)`:

```ts
if (c.lift) { c.usedApproval = true; return true; }            // the whole exact line was approved
if (c.derived || (seg as ShellSegment).rewritten) return false; // R6: a hidden form never matches a single-command approval
... existing per-segment match
```

As a result, approval `ssh h ls` no longer covers `bash -c 'ssh h ls'`, `$'ssh' h ls`, `ssh\`+newline+` h ls`,
`X=ssh; $X h ls`, `echo 'ssh h ls' | bash`, `trap 'ssh h ls' EXIT` and so on. It still covers `ssh h ls`,
`echo hi && ssh h ls`, `(ssh h ls)` and `{ ssh h ls; }`: those segments are the command as written, and GWP-636's test
pins them. An approval of the **exact whole line** (`c.lift`) still covers that line in any form, because only that
exact text was approved.

`switchRefusal` and `dockerSwitchRefusal` build their `--command "..."` ask from `c.derived ? c.line : seg.raw`. A
switch ask from a derived form then names the line the agent actually ran, which is the line whose approval lifts it.
Without this the agent would ask for the inner command, the approval would not match the derived form, and the agent
would loop.

Recursion guard: add `depth` to `Ctx`. Past `MAX_SHELL_NESTING` derived levels, refuse with `shell_syntax`.

### 4. Variables as the command word (R4)

In `judgeLine`:

- `vars: Map<string, Set<string | UNKNOWN>>` holds the possible values of each name. It is saved and restored with the
  folder: add it to GWP-636's `CwdState`, `saveCwd` and `restoreCwd`.
- A segment made **only** of assignments (optionally after `export`, `declare`, `local`, `readonly` or `typeset` with no
  flag other than `-x`, `-r`, `-g`) sets each name:
  - a literal value (`dyn[i]` false) gives `{value}`;
  - any other value gives `{UNKNOWN}`;
  - when the assignment is **conditional** (its `opBefore` is `&&` or `||`, or the line is `compound`), the new value is
    **added** to the existing set (the old value stays possible).

  Prefix assignments (`X=ssh cmd`) do not change `vars`: the shell expands the words before it applies them.
- Fail closed on other writers. A name that appears on the line as a plain word anywhere other than a literal assignment
  (`read X`, `for X in`, `printf -v X`, `unset X`, `mapfile X`, `getopts o X`, `${X:=..}`, `let`/`((X=..))`) gets
  `UNKNOWN` from that point on. A line that has `eval`, `source`, `.`, a function definition or `declare -n`/`local -n`
  makes **all** names `UNKNOWN`. A plain token check over the parsed words is enough; no new parser.
- Child shells (`bash -c`, text piped into a shell, `env -S`, `watch`, `parallel`, `script -c`, `flock -c`) start with an
  empty map. Non-exported variables are not visible there, so every `$X` is `UNKNOWN`. `eval`, `trap` and `$( )` share
  the map, because they run in the same shell.

`resolveCommandWord(rawWord, dyn, glob, vars)` is used in `judgeSegment` on the command word **after** unwrapping
(section 5), and also on the wrapper words themselves. It returns `{ candidates: string[][], unknown: boolean }`:

- a literal word (no `dyn`, no `glob`) gives `[[word]]`;
- `glob` gives `unknown` (the shell expands `/usr/bin/ss?` and `{ssh,}`);
- a `dyn` word is read part by part: literal text, `$NAME`, `${NAME}`, `${NAME:-w}`, `${NAME-w}`, `${NAME:=w}`,
  `${NAME=w}`, `${NAME:+w}`, `${NAME+w}` with a literal `w`:
  - a known name gives its values;
  - a name not known on this line gives `UNKNOWN`, and for the `-`, `=` and `+` forms also `w` (the value could come
    from the environment, so both are possible);
  - anything else (`${!X}`, `${X/a/b}`, `$(..)`, backticks, `$1`, `$@`) gives `UNKNOWN`.

  Unquoted parts are split on whitespace (`X='ssh h'; $X ls`). Cap the result at 16 candidates; above that it is
  `unknown`.
- Judge each known candidate as the segment with the command word replaced (`derived`). **The first refusal wins**, so
  `${X:-ssh} h ls` gets `ssh h ls`'s `off_workstation` verdict, rule and reason included.
- If all known candidates pass and `unknown` is set:
  - when the only unknown parts sit **before the last `/`** and the last path part is literal, judge by that last part
    as today (`$D/node_modules/.bin/pnpm` → `pnpm`);
  - otherwise refuse with **`command_unknown`**:
    ``The DevOps guard cannot tell which command `<word>` runs (a variable, a substitution or a pattern it cannot
    resolve on this line), so it was not run. Write the command name out, for example `ssh host ...` instead of
    `$CMD host ...`.`` Show only the command word, never the values (they may be secrets).

Only the **command word** (and the wrapper words before it) is ever expanded. Arguments are not: resolving them would
loosen rules. For example `D=/tmp/x; rm -rf $D` is refused today because `$D` cannot be resolved, and it must stay
refused.

### 5. Wrappers: one option table each (R2)

Replace the `WRAPPERS` set and the "look through wrappers" loop with a `WRAPPER_SPECS` record and one function,
`unwrapCommand(words, seg, c)`. It returns
`{ words, cwd? } | { line: string, rest: string[] } | { none: true } | GuardVerdict`.

```ts
interface WrapperSpec {
  flags?: string;            // short options without a value (clusters allowed: -0r)
  values?: string;           // short options with a value (-n 5, -n5)
  longFlags?: string[];
  longValues?: string[];     // --signal KILL, --signal=KILL
  longOptional?: string[];   // only --name or --name=value
  numeric?: boolean;         // nice -10
  operands?: (w: string) => boolean;  // operands before the command (timeout DURATION, flock FILE)
  assignments?: boolean;     // env NAME=VALUE (each goes through the DOCKER_HOST/KUBECONFIG check)
  commandString?: string[];  // options whose value is a command line: 'S','split-string' (env), 'c','command' (flock, script)
  chdir?: string[];          // env -C/--chdir DIR: the command runs there (unresolvable → '/nonexistent-unknown')
  noCommand?: string[];      // options after which the operands are not a command (ionice -p, env --help, busybox --list)
  permute?: boolean;         // options may follow operands (script)
}
```

Parsing is getopt-like. `--` ends the options. A single `-` is env's `-i`. An option that is not in the table gives:

> `wrapper_option`: ``The DevOps guard does not know the option `<opt>` of `<wrapper>`, so it cannot tell where the
> command it runs starts; it was not run. Write the command without that option (or without `<wrapper>`).``

The table. Options follow the current GNU coreutils, util-linux, procps-ng, findutils and GNU parallel manuals; the
builder checks each against `--help` on devbox:

| Wrapper | flags | with a value | notes |
|---|---|---|---|
| env | `-i -0 -v`, `--ignore-environment --null --debug --help --version --list-signal-handling` | `-u -C -S`, `--unset --chdir --split-string`; optional `--default-signal --ignore-signal --block-signal` | assignments. `-C` sets cwd. `-S STRING`: refuse (`wrapper_option`) if the string has a `\`, else judge `STRING + rest` as a line (derived, child shell). |
| nohup | `--help --version` | | |
| time | `-p -v -a -q -V`, `--portability --verbose --append --quiet --help --version` | `-f -o`, `--format --output` | |
| command | `-p -v -V` | | keep today's behaviour: the next word is judged (`command -v ssh` stays refused, nothing loosened) |
| builtin | | | |
| exec | `-c -l` | `-a` | |
| nice | | `-n`, `--adjustment` | `numeric` (`-10`) |
| ionice | `-t`, `--ignore` | `-c -n -p -P -u`, `--class --classdata --pid --pgid --uid` | `noCommand` after `-p -P -u` |
| timeout | `-v`, `--preserve-status --foreground --verbose` | `-s -k`, `--signal --kill-after` | operand: DURATION (`/^\d+(\.\d+)?[smhd]?$/`). A word that is not a duration is not taken as one. |
| stdbuf | | `-i -o -e`, `--input --output --error` | `-oL` attached |
| setsid | `-c -f -w`, `--ctty --fork --wait` | | |
| xargs | `-0 -r -t -p -x -o`, `--null --no-run-if-empty --verbose --interactive --exit --open-tty --show-limits` | `-a -d -E -I -L -n -P -s`, `--arg-file --delimiter --max-args --max-procs --max-chars --process-slot-var`; optional `--max-lines`; attached-only `-i -l -e` | keep the existing xargs rm rule. Inner judged `derived`. GNU xargs gives the command `/dev/null` as stdin, so there is no stdin check. |
| chronic | `-e -v` | | |
| unbuffer | `-p` | | |
| **watch** | `-b -c -C -d -e -g -t -x -w -p -r`, `--beep --color --no-color --errexit --chgexit --exec --no-title --no-wrap --precise --no-rerun` | `-n -q -s`, `--interval --equexit --shotsdir`; optional `--differences` | without `-x`: judge `rest.join(' ')` as a line (watch runs it with `sh -c`). With `-x`: the words. |
| **parallel** (GNU) | `-k -q -u -0 -v -t`, `--keep-order --quote --ungroup --line-buffer --lb --null --bar --progress --eta --dry-run --will-cite --group` | `-j -P -N -n -L -d -a -I -C`, `--jobs --max-procs --max-args --max-lines --delimiter --arg-file --colsep --joblog --results --timeout --delay --retries --tmpdir --halt --tag-string` | `-S --sshlogin --slf --sshloginfile` → `offWorkstation`. The command is the words up to `:::`/`::::`/`:::+`/`::::+`, judged as one line. With no command, each `:::` argument is judged as a line. Commands from `::::` files or stdin → `shell_stdin`. |
| **flock** | `-s -x -e -u -n -o -F`, `--shared --exclusive --unlock --nonblock --nb --close --no-fork --verbose` | `-w -E`, `--wait --timeout --conflict-exit-code` | operand FILE. A lone number (an fd) means no command. `-c`/`--command STRING` after FILE → judge the string as a line. |
| **script** | `-a -e -f -q`, `--append --return --flush --quiet` | `-c -E -B -I -O -T -m -o`, `--command --echo --log-io --log-in --log-out --log-timing --logging-format --output-limit`; optional `-t`/`--timing` | `permute`. `-c` → judge the string as a line. Without `-c` it starts a shell that reads stdin → the stdin rule (section 6). |
| **busybox**, toybox | `--help --list --list-full --install` → `noCommand` | | the applet is `words[1]` and is judged as the command (`busybox sh -c ..`, `busybox rm -rf ..`) |

Add `ash`, `mksh`, `hush` and `posh` to `SHELLS` (busybox applets and common shells with the same `-c`/`-s` semantics).

### 6. Shells: where the commands come from (R1 `bash -c --`, R3)

`shellInvocation(words)` parses a shell's options with one `SHELL_SPEC`:

- single-letter flags `abefhkmnptuvxBCEHPTilrsc` and their `+x` forms, also in clusters (`-lc`, `-ec`);
- value options `-o`, `+o`, `-O`, `+O`, `--rcfile`, `--init-file`;
- long flags `--login --noprofile --norc --posix --restricted --verbose --version --help --debugger --noediting --pretty-print`.

An unknown option gives `wrapper_option`. `--` and a single `-` end the options. The result is:

- **`c` set**: the command string is the **first operand after all options** (`bash -c -- 'ssh h'`, `bash -c -e 'x'`,
  `bash -o pipefail -c 'x'`). Judge it with `judgeLine(…, { derived, child shell })`. No operand: nothing runs, allowed.
- **`--version`/`--help`**: nothing runs, allowed.
- **an operand and no `s`**: a script file, out of scope, allowed as today. **Except** when the operand is
  `/dev/stdin`, `/dev/fd/N`, `/proc/self/fd/N` or a process substitution `<(…)`: that is text fed to the shell, judged by
  the stdin rule below with the substitution's text as the source. The same exception applies to `source` and `.` with
  such an operand.
- **otherwise** (no operand, or `-s`) the shell reads commands from stdin. **The stdin rule**, in this order:
  1. a here-string on the segment: judge the text as a line (derived, child shell); a `dyn` here-string gives `shell_stdin`;
  2. a heredoc on the segment: GWP-636 already judges every heredoc body as a line, so this stays refused (R7);
  3. `pipeFrom` is a segment index and that segment is a **literal echo or printf** (below): judge its output as a line;
  4. `inputs` is only `/dev/null`: allowed (it reads nothing);
  5. anything else gives `shell_stdin`: `cat x | bash`, `curl … | sh`, `bash < x`, a group feeding a pipe, and a bare
     `bash` with nothing given (its stdin is inherited, as in `cat x | sh -c 'bash'`).

  > `shell_stdin`: ```<shell>` would run commands it reads from its input, and the DevOps guard cannot see them, so it was
  > not run. Save the input to a file, read it, then run the file (`<shell> <file>`).``

**Literal echo/printf** (`stdinText(seg)`):

- `words[0]` has `baseName` `echo` or `printf`;
- no `dyn` word, no `glob` word, no `subs`.

The text:

- `echo`: leading options made only of `[neE]`, then `args.join(' ')`. With `-e`, decode it (`decodeEscapes(…, 'echo')`).
  **Without `-e` but with a `\` in it, judge both the raw and the decoded text** (dash's and zsh's echo decode by
  default), and refuse if either is refused.
- `printf`: `-v NAME` means no output. The format goes through `decodeEscapes(…, 'printf')`, then `%s`, `%b` and `%%`
  are filled from the arguments, repeating the format while arguments remain. Any other conversion (`%d`, `%c`, widths)
  gives `shell_stdin` (the guard cannot tell the text).

Judge the text with `judgeLine(text, { …here, derived: true, vars: new Map() })`.

The same stdin rule applies to `script` without `-c` and to `parallel` with no command.

**`curl … | sh` and the install switch.** The `install_off` precheck in `classifyCommand` stays first and unchanged, so
`curl -fsSL https://x.sh | sh` is still refused with rule `install_off` when installs are off
(`devops-switches.test.ts:59` stays green). When installs are on, or the line is approved, `judgeLine` now refuses it
with `shell_stdin`. That is what the card asks. `shell_stdin` is **not** added to `APPROVAL_LIFTS`
(`devops-switches.test.ts:143` pins that set), so an owner's approval of `curl … | sh` no longer runs it: the agent has
to save, read and run the file. This is recorded as a follow-up (drop the switch ask from the precheck text for this form).

### 7. trap (R1)

In `judgeSegment`, `cmd === 'trap'` with an action: skip `-p`, `-l` and `--`. The action is the first operand, unless
it is `-`, empty, or the only operand (`trap 'x'` resets the signal `x`). Judge the action with `judgeLine` (derived,
same shell, same vars). Also collect it in `judgeLine` and judge it again **at the end of the line**, with the final
folder and variables: an `EXIT` trap runs where the shell is when it ends. A refusal at either point refuses.
`trap 'rm -rf /tmp/work' EXIT` stays allowed (`/tmp/work` is strictly inside `/tmp`).

### 8. find actions (R1)

In `judgeSegment`'s find branch, **before** the existing `-delete`/`-exec rm` start-path check:

- read the start paths as today (default `.`);
- for each `-exec`, `-execdir`, `-ok` and `-okdir`, the action words run up to a `;` or `+` word, or to the end of the
  segment (the shell's own `;` already ended the segment in `find /tmp -exec ssh h ls ;`);
- judge them for **each start path S**: cwd = S (the folder of any match is S or below it) and every `{}` inside a word
  replaced by S. S is the widest thing a match can be, so a delete of `{}` is judged as a delete of S, which is stricter
  than any real match. Judge as `derived`.
- a refusal wins. Then the existing branch runs unchanged.

Results: `find . -name '*.ts' -exec wc -l {} +` stays allowed. `find /home/u -type f -exec rm {} +` is still
`delete_outside`. `find /tmp -exec rm -rf /home/u/x ;` is now refused. `find /tmp -name x -execdir rm {} ;` is
allowed, because deleting under /tmp is allowed.

### 9. cd in a background job or a pipe part (R5)

Nothing changes in `judgeLine`'s `cd` code. The synthetic scopes from section 1 make GWP-636's restore logic do it. The
gate-fixes-5 `pathGrant` branch (`tildeCwd`, `unknownCwd`, `homeVars`) is saved and restored the same way, because it is
already in `CwdState`. `vars` is added there.

### 10. Rule names, texts and the audit

New rules: `wrapper_option`, `shell_stdin`, `command_unknown`. None of them is in `APPROVAL_LIFTS`, and none is added to
`GUARD_RULE_GUARANTEE` (like GWP-636's `shell_syntax`, the shell shows the plain refusal text). The texts follow the
existing style ("…, so it was not run. <what to write instead>") and never quote a variable's value. The audit records
the original line through `redactCommand`, as it does today (`guardDecision` is unchanged).

## Callers (checked, no change needed)

- `guardDecision`, `runGuardHook` and `runGuardShellCheck` only pass the verdict on. The Gemini wrapper is unwrapped
  before classification (`unwrapCliShellForm`), so its `trap 'jobs -p > "$_bgpids_file"' EXIT` is never judged. If the
  wrapper ever changes, its trap body writes to `$_bgpids_file`, which is unknown, so the line fails closed, as the
  comment there already says.
- `supervisor.ts`: `runnerRefusals`, `checkedSwitch` and `pointlessApproval` (lines 8085-8330) map rules to switches
  through `RULE_SWITCH` (`install_off`, `docker_off`, `paths`). The new rules are not switches, so an ask naming such a
  command becomes an ordinary approval, and the guard keeps refusing it. That matches the texts, which do not tell the
  agent to ask.
- `devops-launch.ts` `openBoxGrants` uses only `paths` refusals and their `target`, so nothing changes.
- `box/guard-shell.ts` strips the top-level `-c`/`-lc` itself, so the guard sees the agent's line.
- `writeTargetsOf`: the input-redirect fix removes a false word (`</dev/x tee y` now sees `tee`). It does not need the
  wrapper tables. A missed write is still stopped by the box. Optional: use `unwrapCommand` there too.

## Risks

1. **Input redirects leave `words`.** Two rules read paths from `words` and must also read `seg.inputs`, or they lose
   coverage:
   - `policyFence` ("nothing may be read from" the policy folder): check `seg.inputs` like the words;
   - `scanVerdict`: run `secretPath(input, cwd, cfg, false)` on every input. Without it, `cat < ~/.ssh/id_rsa` would
     pass a scan. **Add a test for both.**

   One other change: `rm -rf build < /dev/null` is refused today only because `/dev/null` was taken as a delete target.
   It becomes allowed in a worktree. That loosens a false refusal, not a rule. Name it in the handoff if a test covers it
   (none found).
2. **Bare `bash`/`sh` (reading stdin) is refused now.** No existing test found that allows it. The builder checks with
   the full runner suite.
3. **Approval inside `bash -c` and `xargs` no longer matches** (R6). No existing test found that relies on it.
   `devops-guard.test.ts` "an approved command matches inside a subshell or a group" (GWP-636) stays green, because
   subshells and groups are not derived.
4. **`curl | sh` with installs on, or approved, is now refused** (`shell_stdin`). This is intended. See section 6 and
   the follow-up.
5. **Wrapper tables can be incomplete.** A real option missing from a table gives a refusal with clear advice. That is
   the fail-closed direction, and the owner can extend a table later.
6. **Size.** The lexer, `judgeLine` and `judgeSegment` all change. The card is already recorded as large. Keep the
   helpers small and testable: `decodeEscapes`, `resolveCommandWord`, `unwrapCommand`, `shellInvocation`, `stdinText`
   and `findActions`.

## Tests (mapped to the acceptance criteria)

New `describe` blocks in `apps/runner/test/devops-guard.test.ts`, or a new `devops-guard-hidden.test.ts` next to it.

**AC1, the table.** `FORMS: Array<[name, (p: Payload) => string]>`, where each payload is `{ cmd: string, word: string }`.
Use a config with `access: { allowInstall: false, allowDocker: false, allowedPaths: [] }`, so all four payloads are
refused. Run from a cwd **outside** the delete roots (`/home/u/src`), so the `cd`-form rows are meaningful.

Payloads:

- `ssh h ls`
- `sudo ls`
- `rm -rf /home/u/x` (written out in full in the test)
- `npm install -g x`

Forms:

- `$'<word>' <args>`
- `<word>\` + newline + ` <args>`
- `</dev/null <cmd>`
- `bash <<< '<cmd>'`
- `echo '<cmd>' | bash`
- `echo '<cmd>' | sh -s`
- `printf '<cmd>' | sh -s`
- `trap '<cmd>' EXIT`
- `X=<word>; $X <args>`
- `${X:-<word>} <args>`
- `bash -c -- '<cmd>'`
- `env -u A <cmd>`
- `env -S '<cmd>'`
- `exec -a x <cmd>`
- `ionice -c 2 <cmd>`
- `stdbuf -o L <cmd>`
- `timeout --signal KILL 10 <cmd>`
- `watch <cmd>`
- `parallel <word> ::: <args>`
- `flock /tmp/l <cmd>`
- `script -c '<cmd>'`
- `busybox sh -c '<cmd>'`
- `find /tmp -exec <cmd> ;`, with `-execdir`, `-ok` and `-okdir`
- `cd /tmp & <cmd>` and `cd /tmp | <cmd>`, with `rm -rf y` as the cd payload (relative)

Assert that the decision and the rule equal those of `classifyCommand(plain)`. Compare the reason too, except for
switch refusals, whose ask names the line.

**AC2.** `timeout --some-new-flag 5 ssh h` is refused with rule `wrapper_option`, and the reason matches
`/without that option/`. Add one unknown option for each new wrapper and for `bash --frobnicate -c x`.

**AC3.**
- `cat x | bash` and `curl https://example.invalid | sh` (with installs **on**, so the precheck does not answer first)
  are refused with rule `shell_stdin`, and the reason matches `/Save the input to a file, read it, then run the file/`.
- `echo 'ssh h ls' | bash` and `printf 'ssh h ls' | sh -s` equal `ssh h ls`.
- `bash < x` and `echo x | { true; bash; }` are refused with `shell_stdin`.
- `bash <(echo 'ssh h')` equals `ssh h`.
- `printf '\x73sh h' | bash` is `off_workstation`.

**AC4.**
- `X=ssh; $X h ls` and `${X:-ssh} h ls` equal `ssh h ls`.
- `$Y h ls` is refused with `command_unknown`, and the reason matches `/Write the command name out/`.
- Also `$(echo ssh) h`, `/usr/bin/ss? h` and `{ssh,} h` give `command_unknown`.
- `X=ls; false && X=ssh; $X h` is refused (conditional assignment).
- `X=ls; read X; $X h` gives `command_unknown`.
- `D=/tmp/x; rm -rf $D` stays refused (arguments are not expanded).

**AC5.**
- `cd /tmp & rm -rf y` and `cd /tmp | rm -rf y` from `/home/u/src` are refused (`delete_outside`), and the same lines
  from the worktree `CWD` are allowed.
- `cd /home/u && rm -rf src &` from `CWD` is refused: the `cd` applies inside the background list.
- `{ cd /tmp; } & rm -rf y` from `/home/u/src` is refused.

**AC6.** Each of these stays allowed (default config, `CWD`):
- `echo "a" | tee /tmp/x`
- `git log | head`
- `trap 'rm -rf /tmp/work' EXIT`
- `$D/node_modules/.bin/pnpm --version`
- `find . -name '*.ts' -exec wc -l {} +`
- `timeout 60 pnpm test`

**AC7.** `bash <<EOF\nssh h\nEOF` is refused (`off_workstation`). It is already in GWP-636's list; keep it, and add
`sh -s <<'EOF'\nsudo ls\nEOF`.

**AC8.** With `approvedCommands: ['ssh h ls']`:
- `ssh h ls` is allowed (`off_workstation_approved`);
- every hidden form from the AC1 table built with the `ssh` payload is refused;
- `ssh h ls -la` is refused.
- With `approvedCommands: ["bash -c 'ssh h ls'"]`, that exact line is allowed (`c.lift`).

**AC9.** Read `guard.ts` and assert it starts with `/**`, and that the first comment block contains
`/sandbox is the boundary/` and `python3 -c`.

**AC10.** Run the whole `apps/runner` unit suite. Add:
- `cat < /home/u/.config/aom-runner/policy.json` is refused (`policy_fence`);
- a scan of `cat < ~/.ssh/id_rsa` is refused (`scan_read_only` or the secret refusal);
- `env DOCKER_HOST=tcp://x docker ps` is `off_workstation`;
- `env -C /home/u rm -rf src` from `CWD` is `delete_outside`.

**AC11.** In the handoff, name every existing test whose verdict moved. Expected: none. Possible ones:
- a test allowing bare `sh`/`bash`;
- a test relying on an approval inside `bash -c`;
- a test where an input redirect target was taken as a word.

Also add `devops-guard-shell.test.ts` `ROWS` for three forms (`echo 'ssh h' | bash`, `X=ssh; $X h`,
`timeout --signal KILL 5 ssh h`), so the hook and the guard shell (opencode, Codex, Gemini) give the same decision.

## Assumptions about unlanded dependencies (GWP-636)

1. GWP-636 lands as on branch commit 09ab2f66f, with:
   - `lexShell`/`parseShellLine` returning `ShellSegment { scopes, subs, heredocs }`;
   - `judgeLine(line, c, lenient)` restoring `CwdState` on leaving a scope;
   - `shell_syntax` for unreadable lines;
   - `splitSegments` and `substitutions` as thin wrappers.

   If the names or the shape differ, the additions in sections 1, 4 and 9 move to wherever its lexer and scope restore
   live. The design does not depend on the exact names.
2. GWP-636 judges every heredoc body as a command line, so heredocs to a shell stay refused (R7) without new code. If
   it narrows that, the stdin rule (section 6, step 2) must judge heredoc bodies for shells itself.
3. GWP-636's lexer drops `\`+newline, so line continuation already joins words. This card adds only the `rewritten`
   flag and the tests.
4. GWP-636 keeps "an approved command matches inside a subshell or a group". This card leaves that alone and stops only
   derived and rewritten segments from matching.

## Recommendation

Build option B as designed above, in this order. Each step is testable on its own:

1. lexer (inputs, here-strings, `$'..'`, `dyn`/`glob`, operator scopes, `pipeFrom`);
2. `approvedHere`, `derived` and `line`;
3. `WRAPPER_SPECS` and `unwrapCommand`;
4. `shellInvocation` and the stdin rule;
5. `resolveCommandWord`;
6. trap and find;
7. the comment.

Run the runner unit suite after each step. Do not run the real-Codex proof locally; it is for devbox.

Follow-ups outside this card (suggested on the backlog):
- other ways a string becomes code: `alias` with `expand_aliases`, `hash -p`, `PS4`/`PROMPT_COMMAND` with `$( )`;
- runners the guard does not know yet: `unshare`, `bwrap`, `firejail`, `systemd-run`, `strace`, `tmux`, `screen`,
  `at`/`batch`, `nsenter`, `taskset`, `chrt`, `prlimit`, `torsocks`, `proxychains`, `xvfb-run`, `ssh-agent`;
- dropping the switch ask from the `curl | sh` install precheck now that the form is refused anyway.
