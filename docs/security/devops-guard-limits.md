# What the DevOps guard is for, and what it cannot see

## What it is for

The DevOps guard reads every shell command of a DevOps session before it runs (`classifyCommand` in
`apps/runner/src/devops/guard.ts`, used by the Claude Code hook, the guard shell of the boxes, and the OpenCode,
Gemini and Codex adapters). It catches a command that does one of these:

- leaves the workstation (ssh, cloud and cluster tools);
- needs root or changes users and disks;
- deletes outside the worktrees and data folders;
- touches protected branches, the card worktrees, app repositories or the local approval settings;
- installs, uses Docker or writes outside the allowed folders while those switches are off;
- prepares something that runs later, outside the session (schedules, user services, start-up files of gdb, lldb,
  valgrind, perf, screen and tmux, `LD_PRELOAD`-like variables);
- hides any of the above in a form the guard cannot read.

Its answer is a refusal with a reason, or an approval ask on the Desk.

The guard judges command text. It is a fast first layer that explains itself. It is not the security boundary.

## How it reads commands

- Known programs have rules of their own: git, gh, docker, rsync, rm, find, shells, eval, the wrappers (env, nohup,
  timeout, xargs, …), the launchers (gdb, lldb, valgrind, perf, capsh, expect, …), systemctl, tmux and screen.
- Any other program gets the general rule: each run of its arguments (`zz ssh host`: `ssh host`), each run that starts
  at an option's joined value (`zz --exec=ssh host`, `zz -essh host`: `ssh host`), and the text of each argument
  (`zz -c 'ssh host'`, `zz --run="ssh host"`), is judged as a command. If any of them would be refused, the whole
  command is refused with the inner rule, and the reason names the program and the inner command. A relative path that
  stays below the current folder (`./scripts/x.sh`) is a local file and not read as a program; one that climbs out
  with `..` (`../../usr/bin/ssh`) is judged like the program it names.
- A short list of programs whose arguments are only data (`DATA_ONLY`: echo, grep, ls, cat, …) is free from the
  general rule. A program is on it only if no argument can make it start a command.
- The operands of an install (`apt-get install -y ssh`) are package names, not commands.
- A command the guard cannot read is refused, never guessed. The general rule is bounded (512 arguments, 3 nested
  argument texts, 4000 judgements per line); over a bound is refused.
- Arithmetic. `$(( … ))` is read as arithmetic in every shell when it closes the way bash closes it: the second `(` is
  matched by a `)` right before the final `)`. A bare `(( … ))` is read as an arithmetic command only when the shell
  that runs it is known to be bash, zsh or ksh: the DevOps line itself, and `bash -c`, `zsh -c`, `ksh -c` (also through
  a path, `env` or another wrapper). Under `sh`, `dash`, any other shell, a launcher (`watch`, `script`, `su -c`, an
  unknown program, …) or a shell fed on its input, the inside is judged as a command, as before: dash runs
  `((echo ran))` as a command. Even under bash, a bare `(( … ))` whose inside, read as a command, names a refused
  program (`((su - root))`) stays refused, and a word after it (`(( n > 1 )) foo`) is a syntax error. The guard reads
  arithmetic only when the inside is clearly arithmetic: names, numbers, operators, parentheses and subscripts, with at
  least one operator, on one line, without quotes, backslashes, `;` or comments, and with no backtick or brace inside a
  `$( )` and no command or nested brace inside a `${ }` in it. Otherwise it keeps the subshell reading: `((a); (b))`,
  `$((cmd) )`, `$(( (cmd)) )`, `$((a)|(b))`, a lone word (`(( x ))`) and quoted arithmetic are judged as commands, as
  before. Inside arithmetic, every `$( )`, backtick run and `${ }`, also in an array subscript and at any depth, is
  judged as a command. `$((a)+(b))` is a command substitution in bash that cannot run (a syntax error after the group);
  the guard allows it because no shell runs a command from it. The writes to the session's git variables below are
  judged in both readings. A value written on the line that holds a command in an array subscript (`x='a[$(cmd)]'`)
  is refused (`loads_code`): bash runs that command whenever the value is read as a number.
- **Arithmetic text.** In `let`, the `[[ ]]` comparisons `-eq` … `-ge` (on both sides, also after `&&`/`||` and inside
  `( )` of `[[ ]]`), `(( ))`, `$(( ))`, `$[ ]`, `for (( ))`, array subscripts (in an assignment, an array-literal key,
  `${a[…]}`, an argument of `declare`/`typeset`/`local`, and a name given to `unset`, `test -v`, `[ -v ]`, `[[ -v ]]`,
  `printf -v`, `read` or `wait -p`) and substring offsets and lengths (`${s:o:l}`, `${a[@]:o:l}`, `${@:o:l}`), bash runs a
  command substitution that the guard otherwise sees as data: one inside an array subscript (`let 'a[$(cmd)]'`,
  `[[ 1 -eq 'a[$(cmd)]' ]]`), and in `(( ))`, `$(( ))`, `$[ ]`, `for (( ))`, `${ }`, assignment subscripts and
  array-literal keys also any `$( )` or backtick run in single quotes (`${s:'$(cmd)'}`, `a['$(cmd)']=v`). Such a line is
  refused (`loads_code`); the message names the construct. This counts bash 5.3's `${ cmd; }` and `${| cmd; }` as a
  command substitution too, also in the values above. A live `$(cmd)` in a subscript of `(( ))`, `$(( ))`, a plain
  assignment or `${ }` is judged as the command it is, as before; in `let`, `[[ ]]`, `declare` and the names given to a
  builtin it is refused, because bash evaluates its output again there.
- **`${ cmd; }` and `${| cmd; }`.** bash 5.3 runs the command inside them in the current shell (the opener is `${` and
  a space, tab, newline or `|`, also across a `\` + newline). They are refused wherever the guard reads `$( )`: bare,
  inside double quotes, heredoc bodies, `${ }` words, arrays, `[[ ]]`, case patterns, redirect targets, arithmetic,
  backticks and strings given to `bash -c` or `eval`; GWP-735's checks find them in single-quoted arithmetic text and
  subscripts. The guard does not read the command inside, so even a harmless one (`echo ${ date; }`) is refused
  (`loads_code`, the message names the form and says to use `$(cmd)`). A line another rule refuses keeps that rule's
  message. In single quotes at top level, after a backslash (`\${ `, `$\{ `) and in a comment the text is data.
- **A protected name glued to an expansion.** An argument of `export`, `declare`, `typeset`, `local`, `readonly` (also
  after `command`, `builtin` or `eval`), and the names given to `printf -v`, `read`, `mapfile`, `readarray`, `getopts`,
  `for`, `select` and a `declare -n` target, is refused when bash can make a protected git variable name out of its
  visible letters together with an expansion: a parameter expansion, a command substitution, backquotes, `${ cmd; }`, a
  brace expansion or a pathname pattern, before, inside or after the name, also when the `=` is quoted, escaped or comes
  from an expansion (``export y= GIT_CONFIG_COUNT`:`=5``, `declare GIT_CONFIG_COUNT${X}"="6`, `export ${X}GIT_CONFIG_COUNT=5`,
  `export {x=1,GIT_CONFIG_COUNT=5}`). The names are those of the plain-assignment rule (`GIT_CONFIG_PARAMETERS`,
  `GIT_CONFIG_COUNT`, `GIT_CONFIG_KEY_<n>`, `GIT_CONFIG_VALUE_<n>`, `GIT_EXEC_PATH`, `GIT_TEMPLATE_DIR`; for the other
  writers of a name only the session's `GIT_CONFIG_` variables, as before). The guard decides on the word as written: a
  word that starts with a literal `NAME=` is an assignment word, which bash does not split, and is judged by the
  plain-assignment rule as before; a quoted name (`"a"=1$S…`) is not one and is split by bash. An expansion counts as
  any text, so `export ${X}_DIR=…` and `export ${X}_PATH=…` are refused because of `GIT_TEMPLATE_DIR` and
  `GIT_EXEC_PATH` (deliberate). A protected name written inside an expansion before the `=` is refused too
  (`export ${X:-GIT_CONFIG_COUNT}=5`, `declare "${X-GIT_CONFIG_COUNT}"=5`, `export $(echo GIT_CONFIG_COUNT)=5`,
  ``export `echo GIT_CONFIG_COUNT`=5``, `export "${X:-GIT_CONFIG_COUNT=5}"`, `export ${!GIT_CONFIG_*}=5`; quotes and
  backslashes inside the expansion are left out first, a numbered family counts by its stem, such as `GIT_CONFIG_KEY_`),
  and letters written in the word of a `${ }` count as letters on the line (`export ${X:-GIT_CONF}${Y:-IG_COUNT}=5`), as do
  `${!…}` and a pathname pattern (`export *=5`: a file named `GIT_CONFIG_COUNT=5` would match). An expansion after a
  literal `=` (`export "A=${X:-GIT_CONFIG_COUNT}"`) is a value and stays allowed. An argument made only of plain
  parameter reads, command substitutions and punctuation (`export "$NAME=1"`, `export $(cat .env | xargs)`) stays
  allowed. The cost: a default word with letters before the `=` (`export "${X:-a}=1"`), `export ${!ref}=1` and
  `export *` are refused.
- **A newline right after `&&` or `||`** continues the list (also over blank lines and comments): the operand checks of
  the `[[ ]]` parts apply across it. GWP-749: so does a newline right after `|` or `|&`: the command after it is read as
  the next part of the pipeline (`echo a |\nssh h`, also over blank lines and comments), so the pipe rules apply to it.
- **A redirect that never gets its target** (GWP-749) is refused as unreadable: `(( 1< )); ssh h ls`, `cat < ; ssh h`,
  `exec 3<` at the end of a line. bash reports an error there (or an arithmetic error and then runs the next command);
  the first word of the next command is never taken as the redirect's target.
- **`#` inside arithmetic** (GWP-749) is arithmetic text, not a comment, inside `(( ))`, `$(( ))` and `$[ ]` (also
  inside `bash -c '…'`): the substitutions after it on the same line (`(( 1 # $(ssh h ls)\n))`) are judged. When the
  arithmetic never closes, the rest of the line counts as arithmetic. A `#` outside arithmetic still starts a comment
  that never runs (`echo hi # $(ssh h ls)`, `(( x = 1 )) # note`).

## What it cannot see, and what holds then

| Gap | Example | What still holds |
|---|---|---|
| Programs that read their commands from files written earlier, or downloaded at run time | `bash ./deploy.sh`, `make deploy`, `npm run x`, `python x.py`, `expect x.exp`, git hooks | The box: an empty root, the egress allowlist (registries, the project's git remotes, approved deploy hosts), no root, no set-uid, no Docker socket. Secrets are not in the box except the outer box's read-only `~/.ssh`. |
| Code in another language | `python -c`, `node -e`, `perl -e`, `awk 'BEGIN{system(…)}'`, `sed 's/…/…/e'`, gdb/lldb python, psql meta-commands | The same box. The general rule still catches the parts that read as shell (`sed '1e ssh h'`, `psql -c '\! ssh h'`). |
| Binaries compiled or downloaded during the session | `go build -o x && ./x` | The box. Installs and downloads only reach the registry and allowlisted hosts. |
| Input fed to a program that is not a shell or a session tool | `echo 'ssh h' \| zz` | The box. Shells, `script`, `screen`, `tmux`, `expect`, `gdb`, `lldb` and `crontab` are judged. `xargs` whose input becomes the command (`xargs env`, `xargs nice`, `xargs timeout 5`: nothing after the wrappers), a shell's script (`xargs sh -c` with no script), or part of the command word or of a shell's `-c` script (the replace string of `-I R`, `-i`, `--replace` in it: `xargs -I{} sh -c 'echo {}'`) is refused like text piped into a shell. Allowed where the input stays a separate argument: `xargs -I{} echo {}`, `xargs -I{} sh -c 'echo "$1"' _ {}`. |
| Arguments the general rule cannot read (variables with unknown values, substitutions) given to an unknown launcher | `zz "$CMD" host` | The box. A variable as the command word itself is refused (`command_unknown`). |
| A refused name among the data of an unknown program | `man ssh`, `dpkg -s sudo` | Not a gap but the other side: such lines are refused (strict). The reason names the inner command; an off-workstation, install or Docker refusal can be approved as the exact line. |
| git settings that are already in a config file | a `core.pager`, `alias.x=!…` or hook already in `.git/config`, `~/.gitconfig` or `.git/hooks` | The guard judges git's command places on the line (`-c key=value`, `git config key value`, `--config-env`, `rebase --exec`, `bisect run`, `submodule foreach`, `difftool --extcmd`, `filter-branch` filters, `--upload-pack`, `ext::` urls, and settings such as `interactive.diffFilter`, `trailer.<t>.cmd`, `core.alternateRefsCommand`, `submodule.<n>.update=!…`, `gpg.ssh.defaultKeyCommand`) and the command-valued variables (`PAGER`, `EDITOR`, `GIT_SSH_COMMAND`, `GIT_EDITOR`, …; setting `GIT_CONFIG_COUNT`/`GIT_CONFIG_KEY_n`/`GIT_CONFIG_VALUE_n`/`GIT_CONFIG_PARAMETERS` is refused (the first three in any form: alone, in front of any program, exported, or through `read`, `printf -v`, `let` and the other writers of a name; and through arithmetic, for these names and `GIT_EXEC_PATH`/`GIT_TEMPLATE_DIR`/`GIT_CONFIG_PARAMETERS` too: `let`, `(( ))`, `$(( ))`, `$[ ]`, each part of `for (( ;; ))`, an array subscript (`a[GIT_CONFIG_COUNT=0]=1`, `${a[…]}`, `unset 'a[…]'`), a substring offset, `[[ … -eq … ]]`, `declare`/`typeset`/`local -i` of these names, and the value of any assignment, which may be evaluated as arithmetic, also a name such a value gets from the default word of a `${ }` or from a command substitution (`y=${X:-GIT_CONFIG_COUNT}=5`, `y=$(echo GIT_CONFIG_COUNT)=5`, `n=${X:- GIT_CONFIG_COUNT = 5 }`), and a `${ }` default word as an operand of `[[ … -eq … ]]` (`[[ --${X:-GIT_CONFIG_COUNT = 5 } -eq 1 ]]`); an operator split by an expansion counts as a write (`GIT_CONFIG_COUNT+$X+`, which becomes `++` when X is empty); reading and comparing them in arithmetic stays allowed, `${GIT_CONFIG_COUNT}` and `GIT_CONFIG_COUNT + $X` with a space included), and so is emptying or unsetting the session's `GIT_CONFIG_` variables, which hold settings such as the protection of push). It does not read config files. What holds: the box and the egress allowlist; the runner's own git runs with hooks and fsmonitor switched off. |
| Arithmetic whose text is not on the line | a value read or loaded at run time and then evaluated (`read y < f; (( y ))`, `source ./vars.sh; (( y ))`), an expression wholly inside a variable or substitution (`(( $E ))`, `let "$E"`, `let $(cat f)`), arithmetic inside a script or a sourced file (`bash x.sh`, `. ./x.sh`); in a plain value that is only maybe arithmetic (not `declare -i`), a target or an operator built from an expansion (`y=$N=0; (( y ))`, `declare -i n; n=GIT_CONFIG$1_COUNT=0`, `declare -i n; n=GIT_CONFIG_COUNT${OP}0`, `y=$(cat name.txt)=0`): an expansion is not judged as a target there, so that values such as `ARGS="$ARGS --verbose"` stay allowed; a plain text value whose target is built at run time outside the default word of a `${ }` (`N=GIT_CONFIG_COUNT; y="$N<<=1"; : $((y))`). Closed by GWP-749: the guard reads a `${ }` as one word the way bash does, so a name built at run time inside a `${ }` in arithmetic (`N=GIT_CONFIG_COUNT; let ${X:- $N|=8 }`, `declare -i m=${X:- $N|=16 }`, `declare -i n=1 m=${X:- ${!GIT_CONFIG_COUNT*}\<<=1 }`) and a write to an expansion inside the default word or the replacement text of a `${ }` in a plain value (`y=${X:- $N|=0 }; (( y ))`, `export y=${X- $N <<=1 }`, `n=${Y/y/ $N|=8}; (( n ))`, also with `//`, `/#` and `/%`) are refused; a `let` argument that is a pattern with no protected name written in it (`let *`, `let x?`, `let $N*`), which bash replaces with the names of matching files, such as a file named `GIT_CONFIG_COUNT=0` (not refused before either) | The guard's push rules still judge every `git push` written on a line (protected and frozen branches, app repositories, the runner's card branches), whatever git settings the session has. The box and the egress allowlist: a push only reaches the project's remotes and approved hosts. A name the line does write but cannot be read (`(( $N = 0 ))`, `let "$N=0"`, a name glued to a substitution such as `(( GIT$(:)_CONFIG_COUNT++ ))`, a protected name next to an expansion such as `(( GIT_CONFIG_COUNT $OP 0 ))` or `GIT_CONFIG_COUNT$(: ')')=0`, a protected name after `$NAME` and a quote or backslash, in a value too (`n="$X"GIT_CONFIG_COUNT=0`, `y=$X\GIT_CONFIG_COUNT=0`; the guard reads the words without their quotes, so it also refuses a `$NAME` that merely ends in a protected name, such as `$MY_GIT_CONFIG_COUNT=1`), a protected name inside a `${ }` word, a command substitution or backticks of a value that holds a write operator (`y=${X:-GIT_CONFIG_COUNT}=5`, `y=$(echo GIT_CONFIG_COUNT; true)=5`, `y=++${X:-GIT_CONFIG_COUNT}`; the guard cannot cut the text of an expansion out of a value, so it also refuses an odd value such as `MSG="(GIT_CONFIG_COUNT) a=b"`, but not the parameter a `${ }` reads, `V=${GIT_CONFIG_COUNT}=x`), a protected name inside a `${ }` (GWP-749: the guard reads `${ … }` as one word the way bash does: blanks, `|`, `&`, `;`, `<`, `>`, `#` and newlines inside are text, and the commands of `$( )`, backticks and `<( )` inside are still judged, so `let ${X:-GIT_CONFIG_COUNT|=8}`, `[[ ${X:-GIT_CONFIG_COUNT&=8} -eq 1 ]]` and `declare -i n=1 m=${X:- GIT_CONFIG_COUNT\<<=1 }` are judged whole; a `${` that never closes is refused; the rules that decide which variable a command writes also see the words a `${NAME:-word}` default makes, such as `unset ${X:-GIT_CONFIG_COUNT}` and `export ${X:- a GIT_CONFIG_COUNT=5}`), an unquoted `let` argument that bash expands into other words first: one with a pattern (`*`, `?`, `[ ]`) and a protected name (`let GIT_CONFIG_COUNT*`; the cost: `let x=GIT_CONFIG_COUNT*2` unquoted), and one with a brace expansion, whatever names it holds, also when its items hold quotes, an escaped space, a `${ }` or a substitution (`let GIT_CONFIG_COUNT{,=0}`, `let ++GIT_CONFIG_{COUNT,X}`, `let ${N}{,=0}`, `let GIT_CONFIG_COUNT{,' =0'}`, `let GIT_CONFIG_COUNT{${X},=0}`; inside double quotes a backtick is plain text to brace expansion, so a `"` in its run ends the quotes and the braces after it count, ``let "`printf %s "GIT_CONFIG_COUNT{,=0}"`"``; the `{` of a `${ }` is not one, so `let n=${#arr[@]}` stays allowed; the cost: a `{` inside a `${ }` counts, such as `let n=${X:-{a,b}}`), and in arithmetic any write whose target is not a plain name), a name operand with a subscript or an integer value that bash brace-expands first (GWP-749: `unset a[GIT_CONFIG_COUNT{,=0}]`, `declare -i n=GIT_CONFIG_COUNT{,=0}`; the cost: `unset a[{1,2}]`), a `{NAME}>file` redirect (GWP-749: any redirect operator, `>`, `>>`, `<`, `<>`, `>|`, `>&`, `<&`, `<<`, `<<<`) into any variable a plain assignment may not set (`exec {GIT_CONFIG_COUNT}>/dev/null`, `exec {BASH_ENV}>/dev/null`; `exec {fd}>/dev/null` stays allowed), `eval` of a constructed string, and a name reference to a run-time name (`declare -n r=$N`) are refused. |
| A value the guard cannot see that is later read as a number | bash evaluates a variable's value as arithmetic and runs a command in an array subscript in it (`a[$(cmd)]`). The guard refuses such a value when it is written on the line (assignment, `env`, `declare`/`typeset`/`local`/`export`/`readonly`, `read`/`mapfile` from a here-string or heredoc, also one that feeds a loop or `{ }`, in any field and with the backslashes and line continuations (a backslash before a newline) `read` drops, `for`, `printf -v`, also after the escapes printf decodes in its format and `%b` arguments). A here-string without an expansion or a quoted heredoc body is read whole, also the subscript of a `${a[$(cmd)]}` in it, which `read -n`, `read -d '{'`, `IFS='{'` or `mapfile -d '{'` can cut out of the `${` (GWP-750). An argument of a program or function the guard does not know that holds bash 5.3's `${ cmd; }` or `${| cmd; }` is refused, since a function may read it as a number (`f 'a[${ cmd; }]'`); the same argument with `$(cmd)` is judged as a command line, so `cmd` itself is judged. It cannot see a value that is built at run time (`x=$(cat f)`, `printf -v x '%s[%s]' a "$c"`, a pipe into `while read x`), read from a file, inherited from the environment, or passed as a script argument (`bash -c '(( $1 ))' _ "$v"`). | The box and the egress allowlist; the guard's push rules for every `git push` written on the line; every command written on the line, including those inside `$(( ))` and `(( ))`, is still judged. |
| Arithmetic text with a command that only exists at run time | `let "$E"`, `(( $E ))`, `$(( $(cat f) ))`, a value read from a file or the environment and later used as a number; the output of a live substitution in a plain assignment or expansion subscript, which bash evaluates again (`a[$(cmd)]=v`, `${a[$(cmd)]}`: if `cmd` prints `b[$(other)]`, `other` runs); an integer attribute (`declare -i`) or a name reference (`declare -n`) set by an earlier command, an earlier call or a sourced file; arithmetic inside a script or a sourced file | The box and the egress allowlist; the push rules for every `git push` on the line; every command written on the line, including `cmd` above, is judged. A value written on the line is refused whatever attributes its name has. The guard cannot tell an associative array (whose subscripts are not arithmetic) from an indexed one, so it refuses a quoted `$( )` in either. |
| A variable name made only of expansions | `export "$NAME=1"`, `export $X`, `declare "$(cmd)=v"`, `export $(cat .env \| xargs)`, `read $V`, a name the command of a substitution prints but does not hold written whole (`export $(echo GIT_CONF)$(echo IG_COUNT)=5`, `export $(printf 'GIT_%s' CONFIG_COUNT)=5`), a name glued to an expansion of a variable outside the plain-assignment rule (`export PAG${X}ER='ssh h'`) | The box and the egress allowlist; the guard's push rules for every `git push` written on the line; every command written on the line is judged, including the commands inside the substitutions. Refused: a protected git variable name with any of its letters written on the line next to an expansion, a protected name written whole inside an expansion before the `=`, letters in the word of a `${ }`, `${!…}` and a pathname pattern there. |
| Other ways to set a protected variable | Refused for every variable a plain assignment may not set, through one check (`varWriteRefusal`, shared with the plain assignment and `{NAME}` redirects, no list of its own): `read` (every name, `-a NAME`), `mapfile`/`readarray`, `getopts`, `printf -v`, `wait -p`, `coproc NAME`, `for`/`select` loop variables, a nameref (`declare`/`typeset`/`local -n`) whose target is protected or missing, also when the option is built at run time (`F=n; declare -$F r=GIT_EXEC_PATH`, `O=-n; declare $O r=PAGER`, `O='-n r=GIT_EXEC_PATH'; declare $O`: the guard reads the word with the values the line gave it; a word it cannot know counts as `-n`, and an unquoted one is refused because it may hold a whole `-n r=TARGET`; a word with several known values (`O=-n; [ -z x ] && O=+n; declare $O r=…`) makes a nameref when any of its values does, and a `+n` from a run-time word never clears it; a run-time target after a `-n` from a run-time word is refused too (`F=n; T=GIT_EXEC_PATH; declare -$F r=$T`, `O=-n; declare $O r="$T"`, also with `T` from the environment); the cost: `declare -$F r=foo` and `local $x` with an unknown value), `${NAME=word}` and `${NAME:=word}` anywhere in a word (nested, in double quotes, in redirects, here-strings and heredoc bodies, and `${!N:=}`), a bare `export`/`declare -x`/`typeset -x` of a protected name the same line wrote (in any order), and after `set -a` / `set -o allexport` every assignment is judged as exported. A writer whose variable name is built at run time (`read $N`) is refused unless the line set that name to a known value. `mapfile -C callback` is judged as the command it runs. A name operand of a writer or of `unset`/`local` that bash brace-expands into several names (`read {a,GIT_EXEC_PATH}`, `printf -v {a,PAGER} …`, `unset GIT_CONFIG_KEY_{0..2}`) is judged name by name; one that makes more than 1024 names is refused. A `${x:=…}` default with a command in an array subscript is refused like the plain assignment `x=…`. A visible value is judged like the plain assignment of that value (`printf -v PAGER %s cat` like `PAGER=cat`). Not covered: a writer of a git load variable (`GIT_EXEC_PATH`, `GIT_TEMPLATE_DIR`, `GIT_CONFIG_PARAMETERS`) that is the only command on the line (`read GIT_EXEC_PATH`, judged like `GIT_EXEC_PATH=/tmp/x` alone: not exported, nothing runs after it); a value written by a program the guard does not model; a writer into an integer variable (see "Writers into an integer variable" below); `unset` of a protected name outside the session's `GIT_CONFIG_` variables; arithmetic writes (`let`, `(( ))`) to protected names outside the git load and session variables; a value put together from two or more assignments (`x='a['; x+='$(id)]'`) and a value `read` receives from a pipe or a process substitution; `bash -a -c …` (allexport set by the shell's own option). Over-refused: a `${NAME:=…}` inside a quoted heredoc body or inside single quotes within an unquoted `${ }`. | The box and the egress allowlist; the guard's push rules for every `git push` written on the line; the session's own git settings (`GIT_CONFIG_COUNT` and its variables) are refused for every writer. |
| Writers into an integer variable | `declare -i n; read n < f` with `a[$(cmd)]` in `f`: bash evaluates a value stored into a variable with the integer attribute as arithmetic, and an array subscript in it runs a command. For each command line the guard collects every name given the integer attribute by `declare`, `typeset` or `local` with `-i` (any flag order or word, combined flags such as `-ai`/`-ia`/`-il`, after an array declaration, several names, also in `eval`/`trap` strings, function bodies, `$( )` and `bash -c` texts, through a nameref, and with a command word or flags built at run time, where an operand built at run time makes every name count). It also counts `OPTIND`, `RANDOM`, `SRANDOM` and `HISTCMD`, which bash starts with the attribute. It refuses `read` (also `REPLY`), `mapfile`/`readarray` (also `MAPFILE`), `getopts` (the name, and `OPTARG`), `printf -v`, `for`, `select` (also `REPLY`), `${NAME=word}`/`${NAME:=word}` and a write through a nameref into such a name, and it refuses `declare -i _`. The one exception is a value shown whole on the line (a literal here-string with no other input for `read`/`mapfile`) that is a plain number, or a lower-case name that is not protected and occurs nowhere else on the line (bash evaluates a name as its value, recursively). A word built at run time counts as a possible `declare` only where bash looks for a command word (start of a command, after `;`, `&&`, `|`, a newline, `(`, `{`, `if`/`then`/`do`/`while`, `!`, `time`, a wrapper such as `command` or `builtin`, assignments or a redirection), so an argument such as `cp "$f" "$f.bak"` or `psql "$DB" -f "$f"` does not make every name count. Over-refused: the scan reads the raw text, so `echo "declare -i n"; read n < f` is refused too, and so is a writer whose value is not visible on a line that runs a command word built at run time with an argument built at run time (`$CMD "$arg"; read n < f`). Not covered: the attribute set in an earlier command or another tool call, by a sourced file or profile, inherited from the environment, or by a function defined elsewhere; a plain lower-case name whose value comes from the environment; a declaration whose command word is built in a way the scan does not see; a plain assignment of a value built at run time into an integer variable (`declare -i n; n=$(<f)`, `n=$X`, `declare -i n=$(<f)`, `OPTIND=$(<f)`), which keeps the verdict of the plain-assignment rule (a visible value with a command in a subscript is refused). | The box and the egress allowlist; the guard's push rules for every `git push` written on the line; every command written on the line, including the one in `$( )`, is judged. |
| Hosts reachable in the outer box | Any code above reaching an approved deploy host or a git remote with `~/.ssh` | The host list is the owner's: only remotes and hosts that had an approved deploy. Every command is in the DevOps audit. |
| Container contents | `docker run img …` | The Docker switch (the owner's), the runner's Docker gatekeeper, the box without the socket in the inner box. |
| Sessions without the box (a workstation where DevOps runs unboxed) | Any row above | The guard alone for the rows above. Plus the missing credentials (no cloud or cluster keys are handed to the session) and the owner's approval for every switch and off-workstation step. |

### Checked and harmless (GNU bash 5.3.9, 2026-12-26)

These do not run a command from arithmetic text: `test`/`[` comparisons (`-eq` … `-ge`: "integer expected"),
`[[ == != < > -n -z -R ]]`, `declare -p`, `declare`/`local` of a subscripted name without a value, `readonly`/`export`
of a subscripted name ("not a valid identifier"), `getopts`, `mapfile`/`readarray` (the name and `-O`, `-s`, `-n`),
`read -a`, `unset -f`, `unset -n`, the output of a live substitution given to `unset`, `shift`, `return`, `exit`,
`break`, `continue`, `ulimit`, `printf %d`, `read -t`/`-n`, `umask`, `kill -s`, `history`, associative array subscripts,
`${x:-…}`, `${x/…}` and the other `${ }` forms that are not arithmetic, an escaped `\$(` in raw arithmetic text and in a
plain assignment subscript, and the output of a live substitution inside `(( ))`, `$(( ))`, `$[ ]`, `for (( ))` and
`${s:o}`. `declare -p`, `getopts`, `mapfile`, `read -a`, `export`, `readonly`, associative arrays and `unset` with such a
text are still refused (fail closed: the guard reads every name argument and subscript the same way).

Also checked with GNU bash 5.3.9 (GWP-737): `${` followed by a carriage return, a vertical tab or a form feed, and
`${(`, `${;`, `${{` are bad substitutions, not commands; `$\{ x; }` and `"\${ x; }"` are data; `${ cmd }` without a `;`
or newline before the `}` never closes (a syntax error); `GIT_CONFIG_COUNT${X}=5` at command position is run as a
command name, not an assignment; an assignment word (`export a=1${S}GIT_CONFIG_COUNT=5`) is not split, so it sets only
`a`.

## Found later, and already stopped by the box

When a later find is already stopped by the box, it is added here as a note. It does not need a new card.

- `at` and `batch`: set-uid/set-gid helpers, and the box runs with no_new_privs, so the job is never queued. The guard
  refuses them too (`runs_later`).
- User systemd units and timers, `systemctl --user`, `systemd-run --user`, `loginctl enable-linger`, D-Bus calls to the
  user manager (`busctl`, `gdbus`): `/run/user/<uid>` and `~/.config/systemd` are not in the box. The guard refuses
  the readable forms too.
- `crontab` installs: set-gid, so they fail in the box. The guard refuses them too (`runs_later`).

## The rule for the future

A new way to run a hidden command is handled like this:

- If it is a program with no rules, the general rule already covers it. Add a test row, no new code.
- If it needs a parser (it reads a command from an option the general rule cannot read, or it hides text another way),
  write a card.
- If the box already stops it, add a note in the list above. Do not write a card.
