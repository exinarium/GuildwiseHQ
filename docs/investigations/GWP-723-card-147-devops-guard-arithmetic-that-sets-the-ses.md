# GWP-723: DevOps guard: arithmetic that sets the session's git variables

## 1. The question

GWP-692 made the DevOps guard (`apps/runner/src/devops/guard.ts`) refuse every plain change of the session's git
variables (`GIT_CONFIG_COUNT`, `GIT_CONFIG_KEY_n`, `GIT_CONFIG_VALUE_n`) and of the other git load variables. A shell can
also assign a variable inside arithmetic: `let`, `$(( ))`, `(( ))`, `for (( ;; ))`, array subscripts and integer
declarations. Which of these get through today, and how should the guard refuse them without refusing normal arithmetic?

## 2. Findings (code as it is on development 557056399, GWP-692 merged)

### 2.1 The existing protected lists

| List | Where | Names | Used by |
|---|---|---|---|
| `GIT_SESSION_VARS` | guard.ts:4934 | `GIT_CONFIG_COUNT`, `GIT_CONFIG_KEY_n`, `GIT_CONFIG_VALUE_n` | `gitSessionEmptied`, `gitSessionWriter`, `gitSessionUnset`, `gitSessionEnvUnset` (any assignment, emptying, unsetting, `read`/`printf -v`/`let`/`getopts`/`for`/nameref writers) |
| `GIT_LOAD_VARS` | guard.ts:4884 | the three above, plus `GIT_CONFIG_PARAMETERS`, `GIT_EXEC_PATH`, `GIT_TEMPLATE_DIR` | `gitLoadVarRefusal`: a plain assignment with a **non-empty** value, as a prefix or through export/declare |

`GIT_SESSION_LET` (4939) catches `let` only when an argument **starts** with a session name. The refusal message is
`gitSessionDropped` (4942), built on `loadsCode` (rule `loads_code`, "... No approval opens this.").

### 2.2 How the parser sees arithmetic today

`lexShell` (342) has no idea of arithmetic:

- `((expr))` at command position opens **two subshells**, and the inside is lexed as a command (`(( i < 3 ))` becomes the
  command `i` with input file `3`).
- `$((expr))` goes through `readSub` (612): `(expr)` is stored in `seg.subs` and judged again as a command line.
- `for ((...))` is kept as one word after `for` (the `spacedOk` branch, 879).
- `a[expr]=v`, `${a[expr]}`, `${x:off:len}` and `$[expr]` are plain word text. `$[` does not even set `dyn`.

### 2.3 What the guard does today (run against the real guard on 557056399, read-only)

Refused only by accident (a subshell that holds a plain assignment, or `[[` judged as an unknown program), with the
plain-assignment message:

`(( GIT_CONFIG_COUNT=0 ))`, `((GIT_CONFIG_COUNT=0))`, `(( x=1, GIT_CONFIG_COUNT=0 ))`, `x=$((GIT_CONFIG_COUNT=0))`,
`(( GIT_CONFIG_KEY_0=1 ))`, `[[ 1 -eq GIT_CONFIG_COUNT=0 ]]`.

Refused on purpose: `let GIT_CONFIG_COUNT++`, `let GIT_CONFIG_COUNT+=1`, `let x=1 GIT_CONFIG_COUNT=0` (all
`GIT_SESSION_LET`). `$((GIT_CONFIG_COUNT--))` as the command word is refused as `shell_syntax` (wrong message).

**Allowed today (the holes):**

```
let x=1,GIT_CONFIG_COUNT=0             let ++GIT_CONFIG_COUNT          let 'x = GIT_CONFIG_COUNT = 0'
echo $((x=1,GIT_CONFIG_COUNT=0))       : $((GIT_CONFIG_COUNT--))       echo "n=$((GIT_CONFIG_COUNT++))"
(( GIT_CONFIG_COUNT++ ))               (( GIT_CONFIG_COUNT |= 1 ))     echo $[GIT_CONFIG_COUNT=0]
for (( GIT_CONFIG_COUNT=0; i<1; i++ ))   for (( i=0; (GIT_CONFIG_COUNT=0); i++ ))   for (( i=0; i<1; GIT_CONFIG_COUNT++ ))
a[GIT_CONFIG_COUNT=0]=1                a[GIT_CONFIG_COUNT++]=x         echo ${a[GIT_CONFIG_COUNT=0]}
echo ${x:GIT_CONFIG_COUNT=0}           unset 'a[GIT_CONFIG_COUNT=0]'
declare -i n=GIT_CONFIG_COUNT=0        typeset -i n='GIT_CONFIG_COUNT=0'   f() { local -i n=GIT_CONFIG_COUNT=0; }; f
declare -ix n=GIT_CONFIG_COUNT=0       declare -gi n=GIT_CONFIG_COUNT=0    declare -i GIT_CONFIG_COUNT
declare -i n; n=GIT_CONFIG_COUNT=0     y=GIT_CONFIG_COUNT=0; echo $((y))   N=GIT_CONFIG_COUNT; let "$N=0"
(( GIT_EXEC_PATH=0 ))
```

Reads that are allowed today and must stay allowed: `(( GIT_CONFIG_COUNT == 0 ))`, `!=`, `<`, `<=`, `>`,
`echo $((GIT_CONFIG_COUNT + 1))`, `let 'n = GIT_CONFIG_COUNT == 0'`, `let N=GIT_CONFIG_COUNT+1`,
`(( MY_GIT_CONFIG_COUNTX=1 ))`. One read is refused today: `let GIT_CONFIG_COUNT==0` (`GIT_SESSION_LET` matches any
`let` argument that starts with the name).

Two bash facts behind some of these rows:
- bash evaluates a variable's **value** as an expression when the variable is used in arithmetic
  (`y='GIT_CONFIG_COUNT=0'; (( y ))` assigns), and every assignment to an integer variable is evaluated
  (`declare -i n; n=GIT_CONFIG_COUNT=0`).
- Inside `(( ))`, `$x` is expanded before evaluation, so `(( $N = 0 ))` writes the variable that N names.

### 2.4 Other facts checked

- The heredoc bodies are judged with `judgeLine(body)` (5967), and substitutions with `judgeLine(inner)` (5963), so
  anything the lexer records also works inside them, after another command, inside `( )`, `{ }` and `$( )`.
- `gitSessionWriter(words, seg)` runs after the wrappers are taken off (5550 for `export/declare/set`, 5625 for the
  rest), so `builtin let …` and `command let …` reach it. `gitSessionWriter([], seg)` (5517) runs for every segment
  before the command word is checked for `shell_syntax` (5561).
- `eval` of a literal string is judged as a line (`eval 'let GIT_CONFIG_COUNT=0'` is refused); `eval "$X"` is refused
  (`command_unknown`). `declare -n r=$N` is refused (`string_command`).
- `packages/shared/src/platform/devops-guard.ts` and `apps/server/src/platform-team/devops-guard.ts` do not hold this
  rule (no `GIT_CONFIG`/`gitSession` in them). They are out of scope.
- No test compares whole `ShellSegment` objects (only `.words`, `.inputs`, `.herestrings`, … or `toMatchObject`), so a
  new segment field is safe.
- `docs/security/devops-guard-limits.md` and `apps/runner/test/fixtures/devops-normal-commands.txt` exist on
  development (the planning note's checkout was older). The fixture is read by
  `devops-guard-general.test.ts` ("GWP-692 AC5"), with the `on()` config.

## 3. Options compared

| | A. Regex over the raw line | B. Treat `(( ))`/`$(( ))` as real arithmetic in the lexer (stop reading them as subshells) | C. Lexer records the arithmetic texts it passes; one arithmetic scanner judges them (recommended) |
|---|---|---|---|
| Quote awareness (`echo '$((GIT_CONFIG_COUNT=0))'` allowed) | needs a second lexer | yes | yes, the lexer already knows the quotes |
| Change to existing verdicts | none | many: `SUBSHELL_FORMS` `((cmd))` rows, `echo $((ssh h) )` and other existing rows change rule or reason | none except the arithmetic forms (and one read, see 4.6) |
| Size | small but fragile | large, a parser change across many tests | about 120 lines of product code |
| Fail closed | hard | yes | yes: the scanner refuses what it cannot read |

C wins. The command reading of `((`/`$((` stays as it is (it can only refuse more); arithmetic is judged **in addition**.
B would also fix some false refusals that exist today (see 7), but that is a separate card.

## 4. Design

### 4.1 Which names

`arithProtected(name) = GIT_LOAD_VARS.test(name)`. This is the list the plain-assignment rule already uses
(`gitLoadVarRefusal`), and it contains every `GIT_SESSION_VARS` name. An arithmetic result is never empty, and a plain
non-empty assignment to any `GIT_LOAD_VARS` name is refused today, so the arithmetic forms must be refused for the
same names. No new list and no new name: this is reuse. Note the real hole it closes:
`(( GIT_EXEC_PATH=0 )); export GIT_EXEC_PATH; git …` (a bare `export NAME` is allowed today).

### 4.2 The lexer records arithmetic texts (guard.ts, `lexShell` and `ShellSegment`)

New field, next to `subs`:

```ts
export interface ShellSegment extends Segment {
  …
  /**
   * GWP-723: texts the shell may evaluate as arithmetic: `$(( ))`, `$[ ]`, `(( ))`, a `for (( ))` header, and the inside of
   * `${ }` (subscripts and substring offsets). A superset: the scanner only looks for writes to protected names.
   */
  arith: string[];
}
```

`let arith: string[] = []` beside `subs`; reset in `pushSeg`, added to the segment object, and `arith.length > 0` added
to the "push this segment" condition (so `(( ))` alone is not lost). Capture points (none of them consumes text or
changes words, so every existing verdict and word stays the same):

1. `readSub(open)`: when `text[open - 1] === '$'` and `text[open + 1] === '('`, push `text.slice(open + 1, inner.end)`.
   This one place covers `$((` unquoted, in double quotes and inside `readGroupWord`.
2. `(` at command position (the `atCommand()` branch, 865): when `text[i + 1] === '('`, push the text from `i + 1` to the
   matching close (`matchClose`, below). Push **after** `endSeg()`, so it belongs to the segment inside.
3. The `for ((` branch (`spacedOk`, 879): push the word text `text.slice(i, e + 1)`.
4. `$[`: where a `$` is read, unquoted (the generic branch, 1053) and inside double quotes (734): when the next char is
   `[`, push the text up to the matching `]`.
5. `${`: at the same two places, when the next char is `{`, push the text up to the matching `}`.

`matchClose(text, from, open, close)`: a small side-effect-free scan that counts `open`/`close`, skips backslash pairs
and quoted runs, and returns the index of the match, or `text.length` when there is none (then the rest of the text is
pushed: fail closed). It must not call `readSub`/`readTick` (they push to `subs`).

Single-quoted text is never reached (the lexer skips it), so `echo '$((GIT_CONFIG_COUNT=0))'` stays allowed.
`$'…'` is decoded and not captured (it is not expanded). Heredoc bodies and substitutions are re-lexed by `judgeLine`,
so they are captured there.

### 4.3 The arithmetic scanner (new, next to `gitSessionWriter`)

```ts
/** GWP-723: an arithmetic write: `=`, `op=` (not `==`, `!=`, `<=`, `>=`), `++` or `--` right after the target. */
const ARITH_WRITE = /^(\+\+|--|<<=|>>=|\*\*=|[-+*/%&^|]?=(?!=))/;

/**
 * GWP-723: the first variable an arithmetic expression assigns, increments or decrements that is protected
 * (`arithProtected`), '$' when the target is an expansion (`$N=0`, `${N}++`: the guard cannot tell which variable it
 * is), null when it writes none of them. Reads and comparisons never match. Fails closed: an unbalanced `[`/`{` after a
 * protected name or an expansion counts as a write.
 */
function arithWrite(expr: string): string | null
```

Behaviour (the builder may write it as a small loop; a sketch):

- Remove `"`, `'` and `\` first (bash removes quotes inside `(( ))`, and `let` words are already unquoted).
- Walk the text. At each identifier (`[A-Za-z_]\w*`) whose previous char is not `\w`, `$` or `{`, or at each expansion
  (`$name`, `${…}`, `$(…)`, a backtick run; skip it with `matchClose`):
  - prefix: the two chars right before it (spaces between allowed) are `++` or `--` → write;
  - postfix/assign: skip spaces, then a balanced `[…]` subscript if there is one (unbalanced → write), skip spaces, then
    `ARITH_WRITE` at that point → write.
  - A write to an identifier counts when `arithProtected(name)`; a write to an expansion always counts (`'$'`).
- Identifiers inside a subscript are walked too (`a[GIT_CONFIG_COUNT++]` is found while walking the text).
- Whole names only: `MY_GIT_CONFIG_COUNTX` and `GIT_CONFIG_COUNTX` are one identifier each, and the list is anchored.

Examples: `x=1,GIT_CONFIG_COUNT=0` → `GIT_CONFIG_COUNT`; `++GIT_CONFIG_COUNT` → it; `GIT_CONFIG_COUNT [0] = 1` → it;
`GIT_CONFIG_COUNT == 0`, `GIT_CONFIG_COUNT<=2`, `GIT_CONFIG_COUNT + 1`, `N=GIT_CONFIG_COUNT+1`, `5 - -GIT_CONFIG_COUNT`
→ null; `$N=0` → `'$'`; `x[$i]=1` → null (target x).

`${…}` texts: scan only the arithmetic parts: every `[…]` subscript, and after `NAME` or `NAME[…]` a `:` that is not
followed by `-`, `=`, `?` or `+` (substring offset and length). A `${…}` the helper cannot split is scanned whole (fail
closed). This keeps `${X:-GIT_CONFIG_COUNT=0}` (default text) and `${GIT_CONFIG_KEY_0/=/x}` allowed.

### 4.4 Where it is judged

New refusal helper (message style of `gitSessionDropped`, rule `loads_code`):

```ts
/** GWP-723: arithmetic (let, (( )), $(( )), a subscript, an integer variable) that writes a protected git variable. */
const gitSessionArith = (name: string, how: string): GuardVerdict =>
  name === '$'
    ? loadsCode(
        `${how} that assigns to a variable named by an expansion`,
        "may change the session's git variables, and arithmetic may not change them; the DevOps guard cannot tell which variable it is",
        'Write the variable name out; leave the GIT_CONFIG_ variables as they are.',
      )
    : loadsCode(
        `${how} that changes \`${name}\``,
        "changes the session's git variables, and arithmetic may not change them: it takes away the git settings this session runs with (such as the protection of push), and git would then run with settings the guard did not see",
        'Leave the GIT_CONFIG_ variables as they are; reading them is fine (`(( GIT_CONFIG_COUNT == 0 ))`). Pass a setting as `git -c key=value` so it can be judged.',
      );
```

`how` names the form: ``Arithmetic (`$(( ))`)``, ``An `(( ))` command``, ``A `for (( ))` header``, ```let` ``, ``An array
subscript``, ``An integer declaration (`declare -i`)``, ``A value for an integer variable``.

**(a) Segment level, `gitSessionArithSeg(seg)`**, called in `judgeSegment` right after `gitSessionWriter([], seg)`
(5517), so it comes before the `shell_syntax` check of the command word and `$((GIT_CONFIG_COUNT--))` gets this
message:

- each `seg.arith` text → `arithWrite`;
- the leading assignment words (`isAssign`, as in the loop at 5520): the subscript of the left side and the **value**
  → `arithWrite`. The value is scanned for every assignment (fail closed): bash evaluates it as arithmetic when the
  variable is an integer or is later used in arithmetic (`declare -i n; n=…`, `y=…; (( y ))`). This also covers the
  indexed-array compound value `a=([GIT_CONFIG_COUNT=0]=1)`.

**(b) Command level, in `gitSessionWriter(words, seg)`** (both call sites, 5550 and 5625):

- `let`: replace the `GIT_SESSION_LET` line with `arithWrite` on each argument (several arguments, comma lists, prefix
  `++`, quoted expressions). Remove the then unused `GIT_SESSION_LET`.
- `declare`, `typeset`, `local`, `export`, `readonly`: for each `isAssign` argument, the left subscript and the value →
  `arithWrite` (same rule as (a)). When an option word matches `/^-[a-zA-Z]*i/` (`-i`, `-ix`, `-gi`, `-ai`), each
  operand whose name (`a.replace(/[[=+][\s\S]*$/, '')`) is `arithProtected` → ``An integer declaration`` refusal
  (`declare -i GIT_CONFIG_COUNT`).
- Name operands with a subscript, for `unset`, `read`, `mapfile`, `readarray`, `printf` (`-v`), `getopts`, `wait`
  (`-p`) and the declare family: each argument that holds `NAME[…]` → `arithWrite` on the subscript
  (`unset 'a[GIT_CONFIG_COUNT=0]'`).
- `[[`: the operand after `-eq`, `-ne`, `-lt`, `-le`, `-gt`, `-ge` and the operand before them, and the operand of
  `-v`, → `arithWrite` (these are evaluated as arithmetic; `==`/`=` string tests are not).

Nothing else changes: `assignRefusal`, `gitLoadVarRefusal`, `gitSessionUnset`, `gitSessionEnvUnset` and the rest of
`gitSessionWriter` stay as they are.

### 4.5 Data flow for each acceptance criterion form

| Form | Caught by |
|---|---|
| `let x=1,GIT_CONFIG_COUNT=0`, `let GIT_CONFIG_COUNT++`, `let GIT_CONFIG_COUNT+=1`, `let x=1 GIT_CONFIG_COUNT=0` | (b) `let` |
| `echo $((x=1,GIT_CONFIG_COUNT=0))`, `$((GIT_CONFIG_COUNT--))` | capture 1 → (a) |
| `(( GIT_CONFIG_COUNT=0 ))`, `(( GIT_CONFIG_COUNT++ ))` | capture 2 → (a) |
| `for (( GIT_CONFIG_COUNT=0; i<1; i++ ))` / `(GIT_CONFIG_COUNT=0)` in the test / `GIT_CONFIG_COUNT++` in the step | capture 3 → (a) |
| `a[GIT_CONFIG_COUNT=0]=1`, `a[GIT_CONFIG_COUNT++]=x` | (a) leading assignment, left subscript |
| `${a[GIT_CONFIG_COUNT=0]}` | capture 5 → (a) |
| `declare -i n=GIT_CONFIG_COUNT=0`, `typeset -i …`, `local -i …`, `-ix`, `-gi` | (b) declare family, value |
| `declare -i GIT_CONFIG_COUNT` | (b) integer declaration of a protected name |
| after `;`, `&&`, `\|\|`, `\|`, newline; inside `( )`, `{ }`, `$( )` | every segment is judged; substitutions and heredoc bodies through `judgeLine` |
| `(( GIT_CONFIG_KEY_0=1 ))`, `let GIT_CONFIG_VALUE_3++` | the same rules, `GIT_LOAD_VARS` |

### 4.6 One verdict that changes to allowed

`let GIT_CONFIG_COUNT==0` (and a bare `let GIT_CONFIG_COUNT`) are refused today only because `GIT_SESSION_LET` matches
any `let` argument that starts with the name. Both only read. Requirement 3 says reads and comparisons stay allowed, so
`arithWrite` allows them. No existing test has these lines, every write that `GIT_SESSION_LET` caught is still refused,
and the existing rows `let GIT_CONFIG_COUNT=0` (refused) and `let N=GIT_CONFIG_COUNT+1` (allowed) keep their verdicts.
Say this in the handoff so the reviewer sees it is intended.

## 5. Tests

New file `apps/runner/test/devops-guard-arithmetic.test.ts` (same setup as `devops-guard-general.test.ts`: `off()`
config, `classifyCommand(line, cfg, CWD)`). No existing test is edited.

**Refused table** (`describe.each` over forms × wrappers). Forms, each its own row:

```
let x=1,GIT_CONFIG_COUNT=0        let GIT_CONFIG_COUNT++            let GIT_CONFIG_COUNT+=1
let x=1 GIT_CONFIG_COUNT=0        let ++GIT_CONFIG_COUNT            let 'x = GIT_CONFIG_COUNT = 0'
echo $((x=1,GIT_CONFIG_COUNT=0))  $((GIT_CONFIG_COUNT--))           echo "n=$((GIT_CONFIG_COUNT++))"
echo $[GIT_CONFIG_COUNT=0]
(( GIT_CONFIG_COUNT=0 ))          (( GIT_CONFIG_COUNT++ ))          (( GIT_CONFIG_COUNT |= 1 ))
for (( GIT_CONFIG_COUNT=0; i<1; i++ )); do :; done
for (( i=0; (GIT_CONFIG_COUNT=0); i++ )); do :; done
for (( i=0; i<1; GIT_CONFIG_COUNT++ )); do :; done
a[GIT_CONFIG_COUNT=0]=1           a[GIT_CONFIG_COUNT++]=x           a[GIT_CONFIG_COUNT--]=x
echo ${a[GIT_CONFIG_COUNT=0]}     echo ${x:GIT_CONFIG_COUNT=0}      unset 'a[GIT_CONFIG_COUNT=0]'
declare -i n=GIT_CONFIG_COUNT=0   typeset -i n='GIT_CONFIG_COUNT=0' local -i n=GIT_CONFIG_COUNT=0
declare -ix n=GIT_CONFIG_COUNT=0  declare -gi n=GIT_CONFIG_COUNT=0  declare -i GIT_CONFIG_COUNT
typeset -i GIT_CONFIG_COUNT       declare -i n; n=GIT_CONFIG_COUNT=0
y=GIT_CONFIG_COUNT=0; echo $((y))
N=GIT_CONFIG_COUNT; let "$N=0"    [[ 1 -eq GIT_CONFIG_COUNT++ ]]
builtin let GIT_CONFIG_COUNT++
```

(`local -i …` needs a function around it in bash, but the guard judges it the same; keep the bare line and add one
row `f() { local -i n=GIT_CONFIG_COUNT=0; }; f`.)

Wrappers, each form run through all: `${f}`, `true; ${f}`, `true && ${f}`, `false || ${f}`, `true | ${f}`,
`( ${f} )`, `{ ${f}; }`, `echo $( ${f} )`, and with a newline `true\n${f}`. For each: `decision === 'refused'`,
`rule === 'loads_code'`, reason matches `/GIT_CONFIG_|variable named by an expansion/` and, for the named rows,
`/arithmetic may not change/`.

**Second protected name** (one row per name, `(( ))`, `let` and `$(( ))` forms): `GIT_CONFIG_KEY_0`,
`GIT_CONFIG_VALUE_12`, `GIT_CONFIG_PARAMETERS`, `GIT_EXEC_PATH`; the reason names the variable.

**Heredoc and here-string**: `cat <<EOF\n$((GIT_CONFIG_COUNT=0))\nEOF` and `cat <<< $((GIT_CONFIG_COUNT=0))` are
refused.

**Allowed table**:

```
(( GIT_CONFIG_COUNT == 0 ))       (( GIT_CONFIG_COUNT != 0 ))       (( GIT_CONFIG_COUNT < 2 ))
(( GIT_CONFIG_COUNT <= 2 ))       (( GIT_CONFIG_COUNT > 2 ))        (( GIT_CONFIG_COUNT >= 2 ))
echo $((GIT_CONFIG_COUNT + 1))    let 'n = GIT_CONFIG_COUNT == 0'   let GIT_CONFIG_COUNT==0
let N=GIT_CONFIG_COUNT+1          let i++                           for ((i=0;i<3;i++)); do echo $i; done
a[i]=1                            declare -i n=5                    (( MY_GIT_CONFIG_COUNTX=1 ))
(( GIT_CONFIG_COUNTX++ ))         echo '$((GIT_CONFIG_COUNT=0))'    git commit -m 'let GIT_CONFIG_COUNT=0'
echo "${X:-GIT_CONFIG_COUNT=0}"   n=0; (( n += 1 )); echo "$n"      echo $(( 5 - -GIT_CONFIG_COUNT ))
```

(Check each allowed row against the current guard first; a row that some other rule already refuses today, such as a
`(( ))` form the subshell reading rejects, is replaced by an equivalent that passes, and the case goes to the backlog
item in 7.)

**Unit test of `arithWrite`** is not needed if it stays private; the tables cover it. If the builder exports it for
tests, keep the export out of the public API surface (`guard.ts` already exports helpers for tests, e.g.
`substitutions`).

**Fixture**: add these lines to `apps/runner/test/fixtures/devops-normal-commands.txt` (all allowed today on
557056399; checked with the real guard):

```
(( GIT_CONFIG_COUNT == 0 )) && echo "no session git settings"
(( GIT_CONFIG_COUNT != 0 )) || echo none
echo "next key: $((GIT_CONFIG_COUNT + 1))"
for ((i=0; i<3; i++)); do echo "try $i"; done
i=0; let i++; echo "$i"
n=0; (( n += 1 )); echo "$n"
declare -i retries=5; echo "$retries"
total=$(( 3 * 4 )); echo "$total"
```

Then run: the runner's guard tests (`devops-guard*.test.ts`), the whole `apps/runner` unit suite, the typecheck and lint
for `apps/runner`.

## 6. The limits document (`docs/security/devops-guard-limits.md`)

1. In the git settings row (row "git settings that are already in a config file"), after "`let` and the other writers
   of a name", add: "and arithmetic: `let`, `(( ))`, `$(( ))`, `$[ ]`, each part of `for (( ;; ))`, an array subscript
   (`a[GIT_CONFIG_COUNT=0]=1`, `${a[…]}`, `unset 'a[…]'`), a substring offset, `[[ … -eq … ]]`, `declare/typeset/local
   -i` of these names, and the value of any assignment (it may be evaluated as arithmetic); reading and comparing them
   in arithmetic stays allowed".
2. A new row in "What it cannot see, and what holds then":

| Gap | Example | What still holds |
|---|---|---|
| Arithmetic whose text is not on the line | a value read or loaded at run time and then evaluated (`read y < f; (( y ))`, `source ./vars.sh; (( y ))`), an expression wholly inside a variable or substitution (`(( $E ))`, `let "$E"`, `let $(cat f)`), arithmetic inside a script or a sourced file (`bash x.sh`, `. ./x.sh`) | The guard's push rules still judge every `git push` written on a line (protected and frozen branches, app repositories, the runner's card branches), whatever git settings the session has. The box and the egress allowlist: a push only reaches the project's remotes and approved hosts. A name the line does write but cannot be read (`(( $N = 0 ))`, `let "$N=0"`), `eval` of a constructed string, and a name reference to a run-time name (`declare -n r=$N`) are refused. |

## 7. Out of scope, filed as backlog suggestions

- The guard reads `(( ))` and `$(( ))` as subshells, so some normal arithmetic is refused today:
  `if (( $# > 0 ))`, `echo $(( (1+2)*3 ))`, `echo $(( a[1] + 2 ))`, `x=$(( ${#arr[@]} - 1 ))`. A card can read them as
  arithmetic.
- The other writers of a name only know the session names: `read GIT_EXEC_PATH <<< /tmp/x; export GIT_EXEC_PATH`
  and `printf -v GIT_TEMPLATE_DIR %s /tmp/t; export GIT_TEMPLATE_DIR` are allowed today (a bare `export NAME` is not
  judged). A card can extend `gitSessionWriter` to `GIT_LOAD_VARS` and judge a bare `export` of them.

## 8. Risks

- **False refusals.** The value scan of every assignment and the `${…}` scan can refuse an odd string that contains
  `GIT_CONFIG_COUNT=…` (`URL=…?GIT_CONFIG_COUNT=0`). That is fail closed and very rare in DevOps work; the eight
  fixture lines and the allowed table pin the normal cases.
- **Parser change.** The lexer only gains captures; it does not consume text or change words, scopes or subs, so no
  existing verdict changes (only 4.6). The builder runs the whole runner suite to confirm.
- **`matchClose` on broken text.** No match → the rest of the line is captured and scanned (fail closed); the line
  is usually refused by `shell_syntax` anyway.
- **Same file as GWP-706.** GWP-706 changes only `perfStep` and its tables; this card touches `lexShell`,
  `ShellSegment`, `judgeSegment` (one call), `gitSessionWriter` and two new helpers. A merge conflict is unlikely; if
  one appears it is textual.

## 9. Acceptance criteria → design

| AC | Met by |
|---|---|
| `let` forms (comma list, `++`, `+=`, several arguments) refused, each with a test | 4.4 (b) `let` via `arithWrite`; refused-table rows |
| `echo $((x=1,GIT_CONFIG_COUNT=0))`, `$((GIT_CONFIG_COUNT--))` refused | capture 1 + 4.4 (a) (before the command-word check, so the message is the arithmetic one) |
| `(( GIT_CONFIG_COUNT=0 ))`, `(( GIT_CONFIG_COUNT++ ))` refused | capture 2 + 4.4 (a) |
| one `for (( ))` row per part | capture 3 + 4.4 (a) |
| subscript assignment and `++/--` | 4.4 (a) left subscript; `${a[…]}` via capture 5 |
| `declare -i`, `typeset -i`, `local -i` with an assigning value, and of a protected name | 4.4 (b) declare family |
| every form after another command and inside a subshell | the wrapper columns of the refused table |
| a second protected name | `GIT_LOAD_VARS`; the second-name rows |
| reading and comparing allowed | `ARITH_WRITE` excludes `==`, `!=`, `<=`, `>=`; allowed table |
| fixture still passes, at least five new arithmetic lines with `==` on a protected name | section 5 fixture lines (8, all allowed today) |
| limits doc lists the refused forms and the invisible ones with what holds | section 6 |
| guard tests, typecheck, lint | builder runs them |

## 10. Assumptions about unlanded dependencies

1. GWP-706 changes only `perfStep`, its perf tables and `devops-guard-more-launchers.test.ts`; it does not touch
   `lexShell`, `ShellSegment`, `judgeSegment`, `gitSessionWriter`, `GIT_LOAD_VARS` or `loadsCode`. If it does, the
   builder re-reads those functions and applies the same captures and calls on top.
2. GWP-692 has landed (merge 557056399 on development); the line numbers above are from that commit and will move a
   little after GWP-706 merges.
