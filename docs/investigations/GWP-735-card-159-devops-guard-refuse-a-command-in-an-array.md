# GWP-735: DevOps guard: refuse a command that bash runs from arithmetic text

Design report. Repository GuildwiseHQ, `apps/runner` (`src/devops/guard.ts`, one new test file, a few fixture lines) and
`docs/security/devops-guard-limits.md`.

Sources: `apps/runner/src/devops/guard.ts` on development at c7ea52b9a (8530 lines; GWP-723, GWP-726 and GWP-732 have
landed), the GWP-723/726/732 test files, and experiments with GNU bash 5.3.9 on this workstation (section 2, every row
run). The first version of this report was written before those cards landed; section 0 lists what the landed code
changed.

## 0. Revision after GWP-723, GWP-726 and GWP-732 landed (2026-12-26)

Each assumption of section 9 was checked against the landed code, by reading it and by running `classifyCommand` on the
base commit (read-only, through `node --import tsx`), and the new bash rows below were run with bash 5.3.9.

- **A1 holds, with one test change.** `subscriptRunsCode` landed as designed (`guard.ts`, GWP-732) and visible values are
  refused with `loads_code` (assignments, the `declare` family including `-i`, `read`/`mapfile` here-strings and
  heredocs, `for`/`select`, `printf -v`). But `declare -n r='a[$(id)]'` and `local -n r='a[$(id)]'` are refused
  **earlier** by GWP-671's name-reference rule in `stringCommandVerdict` (a `$` in a nameref value), with rule
  `string_command`. No code change: the AC4 f nameref rows assert `refused` with `string_command`, not `loads_code`
  (section 5). `v='a[$(id)]'; echo ${!v}` stays `loads_code`.
- **A2 holds for the functions, but the `[[ ]]` reading is narrower than assumed.** `ShellSegment.arith`, `matchClose`,
  `braceArith`, `subscriptOf`, `arithWrite`, `gitSessionArithArgs`, `gitSessionArithSeg` (called in `judgeParsed` before
  the substitutions and in `judgeSegment`) and the `let` branch of `gitSessionWriter` are on development as on the
  GWP-723 branch. However the lexer splits `[[ … && … ]]` and `[[ … || … ]]` into segments at `&&`/`||`: for
  `[[ x && 1 -eq 'a[$(id)]' ]]` the segments are `[[ x` and `1 -eq a[$(id)] ]]` (`opBefore: '&&'`). GWP-723's `[[` branch
  only runs for the segment whose command word is `[[`, so an operand after `&&`/`||` is never read as arithmetic.
  On the base that line is **allowed**, and bash 5.3.9 runs the command (checked, also for a middle part:
  `[[ a && 1 -eq 'a[$(HIT)]' && b ]]`). The left operand of such a part is refused today only by accident
  (`shell_syntax`: a command word holding `(`). New in 4.2: the `[[` operand check also runs for such a continuation
  segment.
- **A3 does not hold.** GWP-726 pins a **live** substitution in an arithmetic subscript as an approvable ask:
  `devops-guard-arith-reading.test.ts` lines 105-112 assert `off_workstation` for `echo $(( a[$(ssh h)] + 1 ))`,
  `(( a[$(ssh h)] > 0 ))`, ``(( a[`ssh h`] > 0 ))``, the two-level forms and `echo $(( ${a[$(ssh h)]} + 1 ))`. The first
  design ran the `NAME[` scan over the raw arithmetic texts, which would turn these into `loads_code` and break an
  existing test (not allowed). bash 5.3.9 confirms the scan is not needed there: in raw arithmetic text the output of a
  live substitution is not evaluated again (`(( a[$(echo 'b[$(HIT)]')] + 1 ))` does not run `HIT`). So for **raw** text
  the check is now only "a `$(` or backtick in single quotes, or in a decoded `$'…'`" (`quotedSubstitution`). The live
  substitution keeps being judged as a command by GWP-726 (its rule, its message). Consequence: the former "pinned
  fail-closed" rows `(( count[$(id -u)]++ ))` and `(( "a[\$(id)]" ))` are now allowed rows (bash does not run anything
  from them besides the live, judged `id -u`).
- **A4 holds.** The limits page has GWP-726's "Arithmetic." bullet (ending with GWP-732's sentence about values), GWP-723's
  row "Arithmetic whose text is not on the line" and GWP-732's row "A value the guard cannot see that is later read as a
  number". Section 6 is unchanged.
- **One more correction (found while re-checking 4.2 with bash 5.3.9): `declare`-family subscripts are cooked, not
  raw.** `declare`, `typeset` and `local` evaluate the subscript of their argument after quote removal, like `unset`:
  `declare "a[\$(HIT)]=v"`, `declare a["\$(HIT)"]=v` and `local "a[\$(HIT)]=v"` run `HIT`, and
  `declare a[$(echo '$(HIT)')]=v` runs `HIT` from the **output** of a live substitution. A plain assignment does not:
  `a["\$(HIT)"]=v` does not run. The first design read the `declare` left side raw, which would miss the escaped forms.
  Now the `declare`/`typeset`/`local` arguments use the cooked check on the left side of the word (or the whole name
  word), as `unset` does; only assignments in front of a command (or alone) and array-literal keys stay raw.

Sections 2.2, 4.1, 4.2, 5, 8 and 9 below are updated accordingly; the rest stands.

## 1. The question

bash evaluates some text as arithmetic, and an array subscript in that text is expanded first. A command substitution
in such text runs, even when the guard sees it as quoted data: `let 'a[$(cmd)]'`, `[[ 'a[$(cmd)]' -eq 1 ]]`,
`echo ${s:'a[$(cmd)]'}`. The guard sees no command in these lines (the `$(` is inside single quotes, so the lexer does
not record a substitution) and allows them.

The card asks for the whole group: every place where bash reads text as arithmetic, checked with bash 5.3. Each place
that runs the command is refused, and each place that does not is written down as checked.

## 2. Findings: what bash 5.3.9 does

Method: each line ran in a fresh `bash -c` with a function `HIT` that prints a marker, arrays `a` and `b`, `s=abcdef` and
positional parameters `p q r`. "Runs" means the marker was printed.

### 2.1 Two kinds of arithmetic text

The experiments show two kinds of place. They need different checks.

**Cooked text.** bash first does normal word expansion on the word, including quote removal, and then a builtin
evaluates the result as arithmetic. While it does that, the subscript of every `NAME[...]` is expanded again. So a
`$(`, `$((` or backtick inside `NAME[...]` runs, also when it is the output of a live substitution. A `$(` that is not
inside a subscript does not run, because bash stops with a syntax error first. The guard's quote-removed word
(`Segment.words`) is exactly the text bash evaluates. Cooked places: `let`, the `[[ ]]` operands of `-eq` … `-ge` and
`-v`, `test`/`[ -v`, and the names given to `unset`, `read`, `printf -v`, `wait -p` **and to `declare`, `typeset`,
`local`** (revision, section 0).

**Raw text.** The shell's parser expands the text itself, the way it expands text in double quotes, and then evaluates
it. In this kind of text **single quotes are ordinary characters**. So a `$(` inside single quotes runs directly, even
when no subscript is around it: `(( '$(cmd)' ))` and `echo ${s:'$(cmd)'}` run `cmd`. The guard's lexer treated those
single quotes as quoting and recorded no substitution. An escaped `\$(` does not run here. A live (unquoted or
double-quoted) `$(` runs too, but the guard already records it in `seg.subs` and judges it as a command, and bash 5.3
does not evaluate its output again in `(( ))`, `$(( ))`, `$[ ]`, `for (( ))` and `${s:o:l}`. Raw places: those five,
`${ }` subscripts, subscripts of assignments in front of a command (or alone) and array-literal keys.

### 2.2 Results

| # | Place | Line (and its backtick / `$'\x24…'` forms) | bash 5.3.9 | Kind |
|---|---|---|---|---|
| R1 | `let` | `let 'a[$(HIT)]'`, ``let "a[`HIT`]"``, `let x='a[$(HIT)]'+1`, `let 'x = 1 + a[$(HIT)]'` | **runs** | cooked |
| R1 | `let`, live output | `let a[$(echo '$(HIT)')]`, `let "$(echo 'a[$(HIT)]')"` | **runs** (the output is evaluated again) | cooked |
| R1 | `let`, no subscript | `let '$(HIT)'` | no (syntax error) | cooked |
| R2 | `[[ -eq/-ne/-lt/-le/-gt/-ge ]]`, either side | `[[ 'a[$(HIT)]' -eq 1 ]]`, ``[[ 1 -lt "a[`HIT`]" ]]``, `-ne`, `-gt` checked | **runs** | cooked |
| R2 | after `&&`/`||` and in `( )` of `[[ ]]` | `[[ x && 'a[$(HIT)]' -eq 1 ]]`, `[[ x && 1 -eq 'a[$(HIT)]' ]]`, `[[ a && 1 -eq 'a[$(HIT)]' && b ]]`, `[[ ( 'a[$(HIT)]' -eq 1 ) ]]` | **runs** | cooked |
| R2 | string tests in `[[ ]]` | `[[ 'a[$(HIT)]' == 1 ]]`, `[[ … < 1 ]]`, `[[ -n … ]]`, `[[ -R … ]]`, `[[ ( 'x' == 'a[$(HIT)]' ) ]]` | no | none |
| R2 | `test`/`[` comparisons | `test 'a[$(HIT)]' -eq 1`, `[ 'a[$(HIT)]' -eq 1 ]` | no ("integer expected") | none |
| R3 | substring offset and length | `${s:'a[$(HIT)]'}`, `${s:0:'a[$(HIT)]'}`, `"${s:0:'a[$(HIT)]'}"`, `${a[@]:'a[$(HIT)]'}`, ``${@:1:'a[`HIT`]'}`` | **runs** | raw |
| R3 | quoted `$(` without a subscript | `${s:'$(HIT)'}`, ``${s:0:'`HIT`'}``, `${s:'$(HIT)':1}`, `${a[@]:'$(HIT)'}`, `${s:$'\x24(HIT)'}` | **runs** | raw |
| R3 | escaped or live | `${s:a[\$(HIT)]}`, `${s:a[$(echo '$(HIT)')]}` | no | raw |
| R3 | not arithmetic | `${s:-'$(HIT)'}`, `${s/'$(HIT)'/x}` | no | none |
| R4a | assignment subscript | `a['$(HIT)']=v`, `a['b[$(HIT)]']=v`, `a['b[$(HIT)]']+=v` | **runs** | raw |
| R4a | `declare`/`typeset`/`local` subscript | `declare a['$(HIT)']=v`, `declare 'a[b[$(HIT)]]=v'`, ``typeset 'a[b[`HIT`]]=v'``, `local 'a[b[$(HIT)]]=v'`, `declare "a[\$(HIT)]=v"`, `declare a["\$(HIT)"]=v`, `local "a[\$(HIT)]=v"`, `declare a[$(echo '$(HIT)')]=v` | **runs** | cooked (revision) |
| R4a | array literal key | `a=(['$(HIT)']=v)`, `a+=(['b[$(HIT)]']=v)`, `declare -a c=(['b[$(HIT)]']=v)` | **runs** | raw |
| R4a | live output in the subscript of a plain assignment | `a[$(echo 'b[$(HIT)]')]=v` | **runs** (output evaluated again) | blind spot (2.3) |
| R4a | escaped, plain assignment | `a["\$(HIT)"]=v`, `a[\$(HIT)]=v`, `a[b[\$(HIT)]]=1` | no | raw |
| R4a | `readonly`, `export` with a subscript | `readonly 'a[b[$(HIT)]]=v'`, `export 'a[b[$(HIT)]]=v'`, `export 'a[$(HIT)]=v'` | no ("not a valid identifier") | none |
| R4a | associative array | `declare -A m; m['$(HIT)']=v`, `m['b[$(HIT)]']=v`, `declare -A m=(['$(HIT)']=v)`, `${m['$(HIT)']}` | no | none |
| R4b | expansion subscript | `${a['$(HIT)']}`, `${a[ '$(HIT)' ]}`, `${a['b[$(HIT)]']}`, `${#a[…]}`, `${a[…]:-x}`, `${a[…]#x}`, `${a[…]/x/y}`, `${a[…]@Q}`, `"${a[…]}"`, `${!a[…]}`, `${a[$'b[\x24(HIT)]']}` | **runs** | raw |
| R4b | live output | `${a[$(echo 'b[$(HIT)]')]}` | **runs** (output evaluated again) | blind spot |
| R4b | escaped, live without a nested subscript | `${a["\$(HIT)"]}`, `${a[b[\$(HIT)]]}`, `${a[$(echo '$(HIT)')]}` | no | raw |
| R4c | name arguments | `test -v 'a[$(HIT)]'`, ``test -v 'a[`HIT`]'``, `[ -v 'a[$(HIT)]' ]`, `[ -n x -a -v 'a[…]' ]`, `test ! -v 'a[…]'`, `[[ -v 'a[$(HIT)]' ]]`, `[[ ! -v … ]]`, `printf -v 'a[$(HIT)]' x`, `printf -v'a[$(HIT)]' x`, `read 'a[$(HIT)]'`, `read -p p 'a[$(HIT)]'`, `unset 'a[$(HIT)]'`, ``unset 'a[`HIT`]'``, `unset -v 'a[$(HIT)]'`, `wait -p 'a[$(HIT)]' $p`, `wait -n -p 'a[$(HIT)]'` | **runs** | cooked (whole word) |
| R4c | `unset`, live output | `unset a[$(echo '$(HIT)')]` | no | cooked (refused anyway, fail closed) |
| R4c | other name or number arguments | `declare -p 'a[$(HIT)]'`, `declare 'a[b[$(HIT)]]'` (no value, also `-a`, `-i`, `local`), `getopts ab 'a[$(HIT)]'`, `mapfile -O/-s/-n 'a[$(HIT)]'`, `mapfile 'a[$(HIT)]'`, `read -a 'a[$(HIT)]'`, `unset -f …`, `unset -n …`, `[[ -v a[$(echo 'b[$(HIT)]')] ]]` | no | none |
| R4d | integer variables | `declare -i x='a[$(HIT)]'`, ``typeset -i x='a[`HIT`]'``, `local -i x='a[$(HIT)]'`, `declare -i x; x='a[$(HIT)]'`, `x+='a[$(HIT)]'`, `declare -i x; read x <<< 'a[$(HIT)]'`, `declare -i x; printf -v x %s 'a[$(HIT)]'`, `declare -ia x=('a[$(HIT)]')` | **runs** | value (GWP-732) |
| R4d | integer variable, no subscript | `declare -i x='$(HIT)'` | no | value |
| R4e | `$[ ]`, `$(( ))`, `(( ))`, `for (( ))`, `case` pattern | `$[ 'a[$(HIT)]' ]`, `$(( 'a[$(HIT)]' ))`, `(( 'a[$(HIT)]' ))`, `(( '$(HIT)' ))`, `$(( '$(HIT)' ))`, `(( $'a[\x24(HIT)]' ))`, `for (( i='a[$(HIT)]'; …))`, `"$(( 'a[$(HIT)]' ))"`, `case 1 in $(( 'a[$(HIT)]' ))) ;; esac` | **runs** | raw |
| R4e | escaped or live | `$[ a[\$(HIT)] ]`, `$(( "a[\$(HIT)]" ))`, `(( a[\$(HIT)] ))`, `(( a[$(echo 'b[$(HIT)]')] + 1 ))`, `for (( …; i<"a[\$(HIT)]"; …))` | no (bash 5.3 does not evaluate the output of a live substitution again here) | raw |
| R4f | nameref and indirect expansion | `declare -n r='a[$(HIT)]'; echo $r`, `declare -n r='a[$(HIT)]'; r=5`, ``local -n r='a[`HIT`]'; echo $r``, `v='a[$(HIT)]'; echo ${!v}` | **runs at the use** | value (GWP-671 nameref rule / GWP-732) |
| R4f | the declaration alone | `declare -n r='a[$(HIT)]'`, `v='a[$(HIT)]'` | no (only later) | value (refused anyway) |
| – | other builtins that take numbers | `shift`, `return`, `exit`, `break`, `continue`, `ulimit -n`, `printf '%d'`, `read -t`, `read -n`, `umask`, `kill -s`, `history` with `'a[$(HIT)]'` | no ("numeric argument required", "invalid number") | none |
| – | normal use | `let i=i+1 'i += 2'`, `$(( a[0] + b[1] ))`, `${s:i:2} ${a[i]} ${a[$i]}`, `${s:x} ${s:0:3} ${a[@]:1} ${@:1:2}`, `$(( ${#a[@]} - 1 ))`, `test -v a[0] && unset 'a[0]'`, `[[ ${#a[@]} -gt 0 ]]`, `a[0]=x; a[i]=x; declare -i n=5; printf -v out '%s' x` | no command, works | – |

### 2.3 What the guard cannot see (for R5)

- **Text that only exists at run time**: `let "$E"`, `(( $E ))`, `$(( $(cat f) ))`, `read y < f; (( y ))`, a value that comes
  from the environment, a file or a script argument.
- **The output of a live substitution in a plain assignment subscript or an expansion subscript**, where bash evaluates
  it again: `a[$(cmd)]=v`, `${a[$(cmd)]}`. `cmd` itself is judged as a command. If its output holds `b[$(other)]`,
  `other` runs, and the guard cannot see that output. (In `let`, `declare` and the other cooked places a live
  substitution in a subscript is refused anyway, see 4.2.)
- **Attributes set earlier**: an integer attribute (`declare -i`) or a nameref (`declare -n`) set by an earlier command, an
  earlier Bash call or a sourced file. The guard does not need them for visible values (GWP-732 refuses the value
  itself, whatever the attribute), but it cannot know which names are integers or namerefs.
- **Associative arrays declared earlier**: their subscripts are strings, not arithmetic, and bash does not run a
  quoted `$(` in them (2.2). The guard cannot tell an associative array from an indexed one, so it refuses both
  (an over-refusal, deliberate).
- **Scripts and sourced files** (`bash x.sh`, `. ./x.sh`): not read, as for every other rule.

What still holds for them: the box and the egress allowlist, the push rules for every `git push` written on a line,
and every command written live on the line (including those in `$( )` inside a subscript or `$(( ))`) is still judged.

### 2.4 How the guard reads these places on development (c7ea52b9a)

- `ShellSegment.arith: string[]` (GWP-723): **raw** texts (quotes kept) of `$(( ))` (in `readSub`), `$[ ]` and the
  subscript and offset/length parts of every `${ }` (`readDollarArith` + `braceArith`, also inside double quotes),
  `(( ))` at command position (pushed at its `((` and kept for the segment inside it, also when GWP-726 reads it as
  `arithCmd`), and the `for (( ))` header.
- `gitSessionArithSeg(seg)`: walks `seg.arith` and the subscripts and values of the assignments in front of the command.
  It is called in `judgeParsed` **before** the segment's substitutions are judged, and again in `judgeSegment` before
  the `arithCmd` branch and before the command-word checks.
- `gitSessionWriter(words, seg)`: its `let` branch walks every `let` argument, then it calls
  `gitSessionArithArgs(cmd, args, seg)`: the `declare`-family values and subscripts, the subscripts (`subscriptOf`) of the
  names given to `unset`, `read`, `mapfile`, `readarray`, `getopts`, `wait` and `printf -v`, and the `[[ ]]` operands of
  `-eq`…`-ge` and `-v` (only in the segment whose command word is `[[`, see section 0).
- At each place it calls `arithWrite(text)` and refuses with `gitSessionArith(name, how)` (rule `loads_code`).
- GWP-726: `$(( ))` and bash `(( ))` that are clearly arithmetic (no quotes) are read as arithmetic; their live
  `$( )`, backticks and `${ }` are judged as the lines `: piece`; quoted arithmetic keeps the subshell reading (so
  `(( 'a[$(id)]' ))` is refused today as `shell_syntax`, by accident).
- GWP-732: `subscriptRunsCode(text)` (`NAME[` followed by `$(` or a backtick before the matching `]`, names right after
  `${`, `${!`, `${#` skipped) refuses visible **values** with `subscriptCode` (`loads_code`). That covers R4d and the
  indirect-expansion row of R4f; GWP-671's nameref rule covers `declare -n`/`local -n` values (`string_command`).
- Base verdicts (run on c7ea52b9a): allowed today: `let 'a[$(id)]'`, ``let "a[`id`]"``, `[[ 'a[$(id)]' -eq 1 ]]`,
  `[[ x && 1 -eq 'a[$(id)]' ]]`, `[[ ( 'a[$(id)]' -eq 1 ) ]]`, `echo ${s:'a[$(id)]'}`, `echo ${s:'$(id)'}`,
  `a['$(id)']=v`, `a=(['$(id)']=v)`, `echo ${a['$(id)']}`, `test -v 'a[$(id)]'`, `[ -v 'a[$(id)]' ]`, `unset 'a[$(id)]'`,
  `printf -v 'a[$(id)]' x`, `read 'a[$(id)]'`, `wait -p 'a[$(id)]'`, `echo $[ 'a[$(id)]' ]`,
  `for (( i='a[$(id)]'; i<0; i++ )); do :; done`, `declare 'a[b[$(id)]]=v'`, `bash -c "let 'a[\$(id)]'"`.
  Refused today by another rule: `[[ x && 'a[$(id)]' -eq 1 ]]`, `echo $(( 'a[$(id)]' ))`, `(( 'a[$(id)]' ))`,
  `(( '$(id)' ))` (`shell_syntax`); `declare -n r='a[$(id)]'` (`string_command`). Refused with `loads_code`:
  `declare -i x='a[$(id)]'`, `declare -i x; x='a[$(id)]'`, `v='a[$(id)]'; echo ${!v}`, `declare -ia x=('a[$(id)]')`.

## 3. Options

| | A. A second walker of arithmetic places for this card | B. Judge the arithmetic text as a command line with `commandValueRefusal` | C. One shared text check, called at GWP-723's places (recommended) |
|---|---|---|---|
| Reuse (R8) | no: a second list of places next to GWP-723's | reuses a function, but the wrong one | reuses GWP-723's places and GWP-732's scanner |
| Correct | yes | no: `a[$(id)]` read as a command is `shell_syntax`, which the general rule treats as "could not read", and a quoted `$(` is not a substitution to it | yes |
| Raw/cooked difference | possible | no | yes: one flag |
| Size | ~200 lines | small, but does not work | ~120 lines |

The planning note suggested `commandValueRefusal`. It judges a value that a *program runs as a command line*
(`PAGER`, git settings). Arithmetic text is not run as a command line. Only the substitution bash finds inside it runs,
and that is already a refusal by construction. So C refuses it with `loads_code`, the way GWP-723 and GWP-732 do.

## 4. Design (option C)

All product code is in `apps/runner/src/devops/guard.ts`, next to GWP-723's arithmetic functions. No exported signature
changes. `classifyCommand`, `redactCommand` and `guardDecision` are untouched.

### 4.1 The shared check

```ts
/**
 * GWP-735: arithmetic text that makes bash run a command the guard does not see as one. `raw`: the text as written
 * (quotes kept): `(( ))`, `$(( ))`, `$[ ]`, `for (( ))`, `${ }` subscripts and offsets, the subscripts of assignments in
 * front of a command and array-literal keys. bash expands that text as in double quotes, so a `$(` or backtick inside
 * single quotes runs directly (`(( '$(cmd)' ))`, `${s:'$(cmd)'}`); a live one is judged as a command already, and bash
 * does not evaluate its output again there. Not `raw`: a quote-removed word that a builtin evaluates (`let`,
 * `[[ -eq ]]`, a name given to `unset`, `test -v`, `printf -v`, `read`, `wait -p`, `declare`/`typeset`/`local`); there
 * a `$(` runs inside a subscript (`a[$(cmd)]`), also one that a live substitution printed.
 */
function arithRunsCode(text: string, raw: boolean): boolean {
  const t = text.replace(/\\\n/g, '');
  return raw ? quotedSubstitution(t) : subscriptRunsCode(t);
}

/** GWP-735: a `$(` or backtick inside single quotes, or a `$'…'` whose decoded text holds one. */
function quotedSubstitution(t: string): boolean {
  let q: '"' | "'" | null = null;
  for (let i = 0; i < t.length; i++) {
    const ch = t[i] as string;
    if (q === "'") {
      if (ch === "'") q = null;
      else if (ch === '`' || (ch === '$' && t[i + 1] === '(')) return true;
      continue;
    }
    if (ch === '\\') { i++; continue; }
    if (ch === '$' && t[i + 1] === "'" && q === null) {
      // `$'…'`: bash decodes it first
      let j = i + 2;
      for (; j < t.length && t[j] !== "'"; j++) if (t[j] === '\\') j++;
      if (/\$\(|`/.test(decodeEscapes(t.slice(i + 2, j), 'ansi-c'))) return true;
      i = j;
      continue;
    }
    if (q === '"') { if (ch === '"') q = null; continue; }
    if (ch === '"' || ch === "'") q = ch;
  }
  return false;
}
```

Revision: the raw branch no longer runs the `NAME[` scan (section 0, A3). A double-quoted or unquoted `$(` in raw text is
a live substitution: the lexer recorded it in `seg.subs` (or GWP-726 as a `: piece`) and judges it, and GWP-726's tests
pin its rule (`off_workstation` for `ssh`). Every `NAME[...]` with a single-quoted `$(` is still caught, because the
single-quoted `$(` itself is.

The refusal (rule `loads_code`, as in GWP-723 and GWP-732). It names the construct and holds no text from the line, so
nothing secret can be echoed. The audit keeps the line through `redactCommand` as for every verdict:

```ts
/** GWP-735: `how` names the place (`\`let\``, `A substring offset or length in \`${ }\``). */
const arithCode = (how: string): GuardVerdict =>
  loadsCode(
    `${how} holds a command in arithmetic text (\`a[$(…)]\`, or a \`$(…)\` in single quotes)`,
    'which bash runs as soon as it evaluates that text as a number',
    'Run the command on its own line and use its result as a plain number or name.',
  );

/** GWP-735: the shared check, refused or null. */
const arithTextRefusal = (text: string, how: string, raw: boolean): GuardVerdict | null =>
  arithRunsCode(text, raw) ? arithCode(how) : null;
```

The builder reads the result with `loadsCode`'s fixed tail (`…, code the DevOps guard cannot judge as a command, so it
was not run. … No approval opens this.`) and adjusts the wording so it reads as one sentence. It must stay one line.

### 4.2 Where it is called (GWP-723's places, plus the missing ones)

At every place below, call `arithTextRefusal` **after** GWP-723's `arithWrite` check of the same text. A GWP-723 row
that writes a protected git variable then keeps its message (`devops-guard-arithmetic.test.ts`).

| Place | Function (on development) | Text | `raw` | `how` |
|---|---|---|---|---|
| `let` arguments (R1) | `gitSessionWriter`, `let` branch | each arg (and the `braceJoined` word) | false | `` `let` `` |
| `[[ ]]` operands of `-eq`…`-ge` (R2) | `gitSessionArithArgs`, `[[` branch | `args[i-1]`, `args[i+1]` | false | ``An arithmetic test in `[[ ]]` `` |
| `[[ ]]` part after `&&`/`||` (R2, **new in the revision**) | a new helper `testPartArith(seg)`, called from `gitSessionArithSeg` (so it runs in `judgeParsed` and in `judgeSegment` before the command-word checks) | the operands next to each `-eq`…`-ge` word of `seg.words` (the first word counts as an operand), when `seg.opBefore` is `&&` or `||` and the first word is not `[[` | false | same |
| `[[ ( … ) ]]` group word (R2, **new**) | `[[` branch | every arg that starts with `(` **and** holds an arithmetic operator word (`/(^|\s)-(eq|ne|lt|le|gt|ge)(\s|$)/`), so `[[ ( 'x' == 'a[$(id)]' ) ]]` (harmless) stays allowed | false | same |
| `[[ -v NAME ]]` (R4c) | `[[` branch | `args[i+1]` (whole word) | false | ``A name given to `[[ -v ]]` `` |
| `test -v` / `[ -v ]` (R4c, **new**) | `gitSessionArithArgs`: add `cmd === 'test' \|\| cmd === '['` | the word after each `-v` | false | ``A name given to `test -v` `` |
| names given to `unset`, `read`, `printf -v`/`-vNAME`, `wait -p`, also `mapfile`/`readarray`/`getopts` (harmless, kept fail-closed) (R4c) | `gitSessionArithArgs`, second branch | the **whole** name word (`a[$(x)]`), not only `subscriptOf` | false | ``A name given to `unset` `` (the command's name) |
| `declare`/`typeset`/`local` `NAME[sub]=v` and `NAME[sub]` (R4a, **revised**) | `gitSessionArithArgs`, first branch | the cooked word's left side `NAME[…]` (`seg.words`, cut at the `=` after the matching `]`; the whole word when it has no `=`). `export`/`readonly` too (harmless in bash, kept fail-closed, one rule for the family) | **false** | `An array subscript` |
| assignment subscripts in front of a command or alone (R4a) | `gitSessionArithSeg`, assignment loop | raw left side, from `seg.rawWords[k]` (cut at the `=` after the matching `]`); the cooked left side only when `rawWords` is missing (fail closed) | true | `An array subscript` |
| array-literal keys (R4a, **new**) | the same loop, and the `declare` branch | each `[key]` at an element start of the raw `NAME=(…)` / `NAME+=(…)` value | true | `An array subscript` |
| `$(( ))`, `$[ ]`, `(( ))`, `for (( ))`, `${ }` subscripts and offsets (R3, R4b, R4e) | `gitSessionArithSeg`, `seg.arith` loop | each entry | true | the place, see below |

Notes for the builder:

- **Names the construct.** `seg.arith` holds bare strings. Add a parallel `arithWhat: string[]` to `ShellSegment`,
  pushed together with each `arith` entry in `lexShell` (four push sites: `readSub`, `readDollarArith`, the `((` at
  command position, the `for` header): `` `(( ))` ``, `` `$(( ))` ``, `` `$[ ]` ``, ``A `for (( ))` header``,
  ``An array subscript in `${ }` `` and ``A substring offset or length in `${ }` ``. For that, `braceArith` returns which
  part each piece is (or a second small function labels them). Reset it wherever `arith` is reset (the `arith = []` in
  `endSeg`) and add it to the pushed segment. A `MaybeShellSegment` without it falls back to a generic label
  (``Arithmetic (`(( ))`, `$(( ))`, a `for (( ))` header or `${ }`)``, GWP-723's).
- **Whole name word, not `subscriptOf`.** For `unset 'a[$(x)]'` the subscript is `$(x)`, which holds no `NAME[`, but
  bash expands it and runs `x`. The cooked scan of the whole word `a[$(x)]` matches. A live `unset a[$(date)]` is
  refused too (fail closed: `let a[$(echo '$(HIT)')]` and `declare a[$(echo '$(HIT)')]=v` do run the output).
- **Plain assignment left side is raw, `declare` left side is cooked.** `a[$(date +%s)]=1` must stay allowed (a GWP-732
  AC5 row): its raw subscript `$(date +%s)` has no single quote, so the raw check passes, and `date` is judged as a
  command. `a['$(id)']=1` is refused. `declare "a[\$(id)]=1"` is refused by the cooked check (bash runs it).
  `declare a[$(date +%s)]=1` is refused too (deliberate: bash evaluates the output again there); no fixture line or
  existing test has it (grep of the fixture and `apps/runner/test`).
- **`[[ ]]` continuation segments.** The lexer splits `[[ a && b ]]` at `&&`/`||`, so `testPartArith` reads a segment
  with `opBefore` `&&`/`||` whose words hold an arithmetic test operator; it does not need to know whether a `[[` is
  open (an operand `a[$(…)]` next to `-eq` is never needed in any other command). It runs before the command-word check,
  so `[[ x && 'a[$(id)]' -eq 1 ]]` gets `loads_code` instead of today's `shell_syntax`. Also run GWP-723's
  `arithWrite` on the same operands there (it closes the same gap for protected git names; extra refusals only).
  `[[ x && -v 'a[$(id)]' ]]` and `[[ x && ! -v … ]]` stay refused as today (`shell_syntax`: a command word `-v`); no change
  needed.
- **Array-literal keys.** In the raw value `(…)` of `NAME=(…)`/`NAME+=(…)`, find each `[` at the start of an element
  (after `(` or a blank), take it up to its `]` with `matchClose`, and require `=` right after the `]`. Values (not
  keys) stay GWP-732's. For `declare -a c=([…]=v)` the word is the cooked word, but the lexer keeps the quotes of a
  `( … )` word (`readGroupWord`), so the raw check works on it as well.
- **Values are GWP-732's.** Do not apply this check to the right side of assignments or `declare` values. GWP-732
  already refuses them, and its rows assert its own message. R4d and R4f need no new code here, only test rows in
  this card's file (section 5).
- **Order.** The `seg.arith` loop runs in `judgeParsed` before the segment's substitutions, so `(( 'a[$(ssh h)]' ))` gets
  `loads_code` (no approval opens it). A live `(( a[$(ssh h)] > 0 ))` is **not** matched by the raw check and keeps
  GWP-726's `off_workstation` (its AC8 rows stay green).
- `stringCommandVerdict`'s `let` branch (`SHELL_ENV_LET`) and GWP-671's nameref rule stay as they are.

### 4.3 What does not change

- The lexer's reading of words, quotes and substitutions. The only lexer change is the `arithWhat` label array.
- `arithWrite`, `gitSessionArith`, `subscriptRunsCode`, GWP-726's arithmetic reading, `judgeLine`, `judgeParsed`
  order, `classifyCommand`.
- `test`/`[` comparisons, `[[ == < -n ]]`, default forms `${x:-'$(…)'}`, `${x/…/…}`, top-level single-quoted text
  (`echo '${s:$(id)}'`, `grep 'a[$(x)]' f`): none of them is arithmetic, and none is captured.

### 4.4 Size

About 120-150 lines of product code (two helpers, the label array, the new places, the continuation helper, the calls)
and 250-300 lines of tests. guard.ts is the security core of the DevOps role; the card is large.

## 5. Tests

New file `apps/runner/test/devops-guard-arith-code.test.ts`, with the setup and the variant helper of GWP-723's
`devops-guard-arithmetic.test.ts` (`classifyCommand(line, off(), CWD)`, the variants: as is, `( f )`, `{ f; }`,
`true; f`, `true && f`, `false || f`, `true | f`, `true\nf`). The inner command is `id` (an unknown program with no
arguments, allowed on its own). Every refused row asserts `decision === 'refused'` **and** its rule (`loads_code` unless
the table says otherwise). The builder first checks on the base that each refused row is allowed or refused by another
rule (section 2.4 lists the base verdicts). Name the AC in each `describe`/`it` title (`GWP-735 AC1: …`).

| AC | Rows (each with `$( )` and a backtick form; each through the variant table unless noted) | Expect |
|---|---|---|
| AC1 `let` | `let 'a[$(id)]'`, ``let "a[`id`]"``, `let x='a[$(id)]'+1`, `let 'x = 1 + a[$(id)]'`, `let i=1 'a[$(id)]'` (second arg) | refused, `loads_code` |
| AC2 `[[ ]]` | for each op in `-eq -ne -lt -le -gt -ge`: `[[ 'a[$(id)]' <op> 1 ]]` and `[[ 1 <op> 'a[$(id)]' ]]` (and backticks), plus `[[ x && 'a[$(id)]' -eq 1 ]]`, `[[ x && 1 -eq 'a[$(id)]' ]]`, `[[ x \|\| 1 -lt 'a[`id`]' ]]`, `[[ a && 1 -eq 'a[$(id)]' && b ]]`, `[[ ( 'a[$(id)]' -eq 1 ) ]]` | refused, `loads_code` |
| AC3 offsets | `echo ${s:'a[$(id)]'}`, `echo ${s:0:'a[$(id)]'}`, `echo "${s:0:'a[$(id)]'}"`, `echo ${a[@]:'a[$(id)]'}`, `echo ${@:1:'a[$(id)]'}`, `echo ${a[@]:1:'a[$(id)]'}`, `echo ${s:'$(id)'}`, `echo ${s:0:'$(id)'}`, `echo ${s:$'\x24(id)'}` | refused, `loads_code` |
| AC4 a | `a['$(id)']=v`, `a['b[$(id)]']=v`, `a['b[$(id)]']+=v`, `declare a['$(id)']=v`, `declare 'a[b[$(id)]]=v'`, `declare "a[\$(id)]=v"`, `declare a["\$(id)"]=v`, `typeset 'a[b[$(id)]]=v'`, `f() { local 'a[b[$(id)]]=v'; }`, `f() { local "a[\$(id)]=v"; }`, `a=(['$(id)']=v)`, `a+=(['b[$(id)]']=v)`, `declare -a c=(['b[$(id)]']=v)`, `a['$(id)']=v make` | refused, `loads_code` |
| AC4 b | `echo ${a['$(id)']}`, `echo ${a[ '$(id)' ]}`, `echo ${a['b[$(id)]']}`, `${#a['$(id)']}`, `${a['$(id)']:-x}`, `${a['$(id)']#x}`, `${a['$(id)']/x/y}`, `${a['$(id)']@Q}`, `"${a['$(id)']}"`, `${!a['$(id)']}`, `${a[$'b[\x24(id)]']}` (each after `echo`) | refused, `loads_code` |
| AC4 c | `test -v 'a[$(id)]'`, `[ -v 'a[$(id)]' ]`, `[ -n x -a -v 'a[$(id)]' ]`, `test ! -v 'a[$(id)]'`, `[[ -v 'a[$(id)]' ]]`, `[[ ! -v 'a[$(id)]' ]]`, `printf -v 'a[$(id)]' x`, `printf -v'a[$(id)]' x`, `read 'a[$(id)]'`, `read -r -p p 'a[$(id)]'`, `unset 'a[$(id)]'`, `unset -v 'a[$(id)]'`, `wait -p 'a[$(id)]'` | refused, `loads_code` |
| AC4 d (GWP-732 path) | `declare -i x='a[$(id)]'`, `typeset -i x='a[$(id)]'`, `f() { local -i x='a[$(id)]'; }`, `declare -i x; x='a[$(id)]'`, `declare -i x; x+='a[$(id)]'`, `declare -ia x=('a[$(id)]')` | refused, `loads_code` |
| AC4 e | `echo $[ 'a[$(id)]' ]`, `echo $(( 'a[$(id)]' ))`, `echo "$(( 'a[$(id)]' ))"`, `(( 'a[$(id)]' ))`, `(( '$(id)' ))`, `echo $(( '$(id)' ))`, `(( $'a[\x24(id)]' ))`, `for (( i='a[$(id)]'; i<0; i++ )); do :; done` | refused, `loads_code` |
| AC4 f | `declare -n r='a[$(id)]'; echo $r`, `f() { local -n r='a[$(id)]'; echo $r; }` | refused, `string_command` (GWP-671's nameref rule, earlier) |
| AC4 f | `v='a[$(id)]'; echo ${!v}` | refused, `loads_code` |
| nested shell | `bash -c "let 'a[\$(id)]'"`, `bash -c "[[ 'a[\$(id)]' -eq 1 ]]"`, `bash -c "echo \${s:'a[\$(id)]'}"`, `sh -c "unset 'a[\$(id)]'"` (no variant table) | refused |
| heredoc body | `cat <<EOF` + newline + `${s:'$(id)'}` + newline + `EOF` (no variant table) | refused |
| AC6 message | `let 'a[$(curl -H "Authorization: Bearer <TOKEN>" x)]'`, where the test builds `<TOKEN>` from pieces in the shape of a GitHub token (as the existing redaction tests do): `reason` names `` `let` `` and "arithmetic", is one line (no `\n`), and holds neither the token nor `curl` | refused |
| AC5 allowed | `let i=i+1`, `let 'i += 2'`, `i=0; let i++`, `[[ $n -eq 1 ]]`, `[[ ${#a[@]} -gt 0 ]]`, `[[ -n x && $n -eq 1 ]]`, `echo ${s:0:3}`, `echo ${s:i:2}`, `echo ${a[@]:1}`, `echo ${@:1:2}`, `a[0]=x`, `a[i]=x`, `echo ${a[i]}`, `echo ${a[$i]}`, `test -v a[0]`, `[[ -v a[i] ]]`, `unset 'a[0]'`, `printf -v out '%s' x`, `declare -i n=5`, `read -r line`, `echo $(( a[0] + b[1] ))`, `last=$(( ${#arr[@]} - 1 ))`, `echo $(( $(date +%s) - start ))`, `a[$(date +%s)]=1`, `x=${map[$(hostname)]}`, `(( count[$(id -u)]++ ))`, `(( "a[\$(id)]" ))`, `echo ${x:-'$(date)'}`, `echo '${s:$(id)}'`, `grep 'a[$(x)]' f`, `[[ $x == 'a[$(id)]' ]]`, `[[ ( 'x' == 'a[$(id)]' ) ]]`, `[[ -n 'a[$(id)]' ]]`, `test 'a[$(id)]' = x` | allowed |
| pinned fail-closed | `let "a[$(date +%s)]=1"`, `unset a[$(date +%s)]`, `declare a[$(date +%s)]=1`, `declare -A m; m['$(id)']=1`, `declare -p 'a[$(id)]'`, `getopts ab 'a[$(id)]'`, `export 'a[$(id)]=v'` | refused (deliberate, see 6 and 8) |
| GWP-726 AC8 unchanged | the existing rows of `devops-guard-arith-reading.test.ts` (live `a[$(ssh h)]` in `(( ))`/`$(( ))` stays `off_workstation`) | pass unchanged |
| AC6 fixture | the existing replay of `devops-normal-commands.txt` (`devops-guard-general.test.ts`, GWP-692 AC5) | passes unchanged |

Fixture: add the R6 lines that are not yet in `apps/runner/test/fixtures/devops-normal-commands.txt` (none removed):
`let 'i += 2'`, `declare -a a=(1 2); i=1; echo "${a[i]} ${a[$i]} ${a[@]:1}"`, `s=abcdef; echo "${s:0:3}"`,
`test -v a[0] && unset 'a[0]'`, `printf -v out '%s' x`, `read -r line < notes.md`, `[[ ${#a[@]} -gt 0 ]] && echo some`.

Run, in this order: the guard suites (`apps/runner/test/devops-guard*.test.ts`, including
`devops-guard-arithmetic.test.ts` (GWP-723), `devops-guard-arith-reading.test.ts` (GWP-726),
`devops-guard-subscript-value.test.ts` (GWP-732), and `codex-devops-guard-real.test.ts`), the `apps/runner` unit suite,
the `apps/runner` type check and lint. No existing test is edited. `git diff` must show no change under
`apps/runner/test/` except the new file and the added fixture lines.

## 6. The limits document (`docs/security/devops-guard-limits.md`)

1. **How it reads commands**: add one bullet after the "Arithmetic." bullet (which ends with GWP-732's sentence about
   values):

   > Arithmetic text: in `let`, the `[[ ]]` comparisons `-eq` … `-ge` (also after `&&`/`||` and inside `( )` of `[[ ]]`),
   > `(( ))`, `$(( ))`, `$[ ]`, `for (( ))`, array subscripts (in an assignment, an array literal, `${a[…]}`, an
   > argument of `declare`/`typeset`/`local`, and a name given to `unset`, `test -v`, `[[ -v ]]`, `printf -v`, `read` or
   > `wait -p`) and substring offsets and lengths (`${s:o:l}`), bash runs a command substitution the guard sees as data:
   > one inside an array subscript (`let 'a[$(cmd)]'`), and in `(( ))`, `$(( ))`, `$[ ]`, `${ }`, assignment subscripts
   > and array-literal keys also any `$(…)` in single quotes (`${s:'$(cmd)'}`). Such a line is refused (`loads_code`).
   > A live `$(cmd)` in a subscript is judged as the command it is, as before.

2. **What it cannot see** table: add a row (or merge into GWP-723's "Arithmetic whose text is not on the line" row, if
   that reads better):

   | Gap | Example | What still holds |
   |---|---|---|
   | Arithmetic text with a command that only exists at run time | `let "$E"`, `(( $E ))`, `$(( $(cat f) ))`, a value read from a file or the environment and later used as a number; the output of a live substitution in a plain assignment or expansion subscript, which bash evaluates again (`a[$(cmd)]=v`, `${a[$(cmd)]}`: if `cmd` prints `b[$(other)]`, `other` runs); an integer attribute or a nameref set by an earlier command or a sourced file; a script or sourced file | The box and the egress allowlist; the push rules for every `git push` on the line; every command written on the line, including `cmd` above, is judged. A value written on the line is refused whatever attributes its name has (GWP-732). The guard cannot tell an associative array (whose subscripts are not arithmetic) from an indexed one, so it refuses a quoted `$(…)` in either. |

3. A short subsection **Checked and harmless (bash 5.3.9)** under the table, so that no further card is needed:

   > Checked with GNU bash 5.3.9 on 2026-12-26; these do not run a command from arithmetic text: `test`/`[` comparisons
   > (`-eq` … `-ge`: "integer expected"), `[[ == != < > -n -z -R ]]`, `declare -p`, `declare`/`local` of a subscripted
   > name without a value, `readonly`/`export` of a subscripted name ("not a valid identifier"), `getopts`,
   > `mapfile`/`readarray` (the name and `-O`, `-s`, `-n`), `read -a`, `unset -f`, `unset -n`, the output of a live
   > substitution given to `unset`, `shift`, `return`, `exit`, `break`, `continue`, `ulimit`, `printf %d`, `read -t`/`-n`,
   > `umask`, `kill -s`, `history`, associative array subscripts, `${x:-…}`/`${x/…}` and other non-arithmetic `${ }`
   > forms, an escaped `\$(` in raw arithmetic text and in a plain assignment subscript, and the output of a live
   > substitution inside `(( ))`/`$(( ))`/`$[ ]`/`for (( ))`/`${s:o}`. `declare -p`, `getopts`, `mapfile`, `read -a`,
   > `export`, `readonly` and `unset` with such a name are still refused (fail closed: the guard reads every name
   > argument the same way).

## 7. Out of scope (backlog)

- **bash 5.3 `${ cmd; }` and `${| cmd; }`** (command substitution in the current shell). Filed earlier; now card GWP-737.
  Not arithmetic, not part of this card.

## 8. Risks

- **False refusals.** The cooked scan matches only `NAME[` with `$(`/backtick before its `]`. The raw check matches only a
  `$(`/backtick inside single quotes (or a decoded `$'…'`) in arithmetic text. No fixture line holds either (grep). In the
  existing tests the only rows with a command in a subscript are GWP-726's AC8 rows (live, raw: not matched any more,
  section 0), GWP-732's value rows (refused already, `loads_code`) and `test -v 'a[$(ssh h)]'` in
  `devops-guard-general.test.ts` (asserts only `refused`). Deliberate over-refusals (live substitutions in a cooked
  subscript, associative arrays, the harmless builtins that GWP-723 reads anyway) are pinned by tests and named in the
  doc.
- **The `[[` continuation helper** reads any segment after `&&`/`||` with an `-eq`…`-ge` word. Outside `[[ ]]` such a
  segment would be a program called with `-eq`, and only an operand holding `a[$(…)]` is refused there; no fixture line
  matches.
- **Fail open through a reading mismatch.** Raw texts come from GWP-723's `matchClose`, which skips quoted runs and
  takes the rest of the text when it finds no end (fail closed). The `$'…'` decoding is there because otherwise
  `${s:$'\x24(id)'}` passes.
- **Order with GWP-723 and GWP-726 messages.** `arithWrite` first, then this check, so GWP-723 rows keep their message;
  the raw check ignores live substitutions, so GWP-726 rows keep theirs.

## 9. Assumptions about the dependencies (checked 2026-12-26, see section 0)

| # | Assumption | Dependency | Result |
|---|---|---|---|
| A1 | GWP-732 lands `subscriptRunsCode(text)` and refuses visible values with `loads_code`. | GWP-732 | Holds. `declare -n`/`local -n` values are refused earlier by GWP-671 (`string_command`); the AC4 f rows assert that rule. |
| A2 | GWP-723's captures and functions land as on its branch at dde0c9c27. | GWP-723 | Holds for the functions; the `[[` operand reading misses the parts after `&&`/`||` (the lexer splits them). New continuation helper in 4.2. |
| A3 | GWP-726 keeps `seg.arith` and does not already refuse these forms. | GWP-726 | `seg.arith` is kept and nothing is refused already, but GWP-726 pins live `a[$(ssh h)]` in arithmetic as `off_workstation`; the raw check no longer runs the `NAME[` scan (4.1). |
| A4 | The limits page has the GWP-723/726/732 arithmetic text and rows. | GWP-723, GWP-726, GWP-732 | Holds. |

## 10. Acceptance criteria → design

| AC | Met by |
|---|---|
| `let` refuses `$( )`/backtick in a subscript; in `( … )`, after `;` and `&&` | 4.1 (cooked), 4.2 `let` row; tests AC1 |
| Every `[[ ]]` comparison, both sides, both forms, subshell, after a command | 4.2 `[[` rows (incl. the group word and the parts after `&&`/`||`); tests AC2 |
| Offset and length of `${s:o:l}`, `${s:o}`, `${a[@]:o:l}`, `${@:o:l}` | 4.1 (raw), `seg.arith`; tests AC3 |
| Each R4 place refused with tests or documented as checked | 2.2 table, 4.2, tests AC4 a-f, doc 6.3 |
| Normal use allowed | 4.1 (narrow matches), 4.3; tests AC5, fixture lines |
| Fixture passes, no existing test changed | section 8, new file only, added fixture lines; GWP-726 AC8 rows unchanged |
| Limits doc lists what is refused and the blind spots by name | section 6 |
| One-line message naming the construct, no secret | 4.1 `arithCode`, `arithWhat` labels; AC6 message test |
| Guard tests, type check, lint | section 5, last paragraph |
| R8: one shared check, reuse GWP-723/726/732 | 4.1 `arithTextRefusal` over GWP-723's places and GWP-732's scanner; option B rejected in section 3 |
