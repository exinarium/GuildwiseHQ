# GWP-752: DevOps guard: a value written into an integer variable can run a command

Design report. Repository GuildwiseHQ, `apps/runner/src/devops/guard.ts`, a new guard test file,
`docs/security/devops-guard-limits.md`. Builds on GWP-750 (merged, base `4edcd086e`), GWP-749, GWP-737 and GWP-723.

**Revision of 2026-12-27 (assumption review after GWP-750 landed).** Section 10 checks each assumption against the
landed code. A1, A3, A4, A5 and A6 hold, with the real names and signatures now written in. A2 holds only in part:
`Ctx.lineWrites` exists, but it does not see writes inside `eval`/`trap` texts, through a nameref target, or before a
`bash -c` (`childShell` clears it). bash ran the marker in all six cases, so section 4.3 now uses a whole-line name
check. Sections 11 to 13 add the three items the manager put on this card in the thread (26 December): an expansion
glued into a protected name in `export`/`declare` (backlog b8af9b65), `xargs` that runs its input as a command, and
the limits-document line for plain assignments of a run-time value (backlog 53b26200). All shell facts were checked
with **GNU bash 5.3.9**. Every bash command ran in a fresh `bash --norc --noprofile -c` in a fresh temp folder, and the
payload only creates an empty marker file `M` (`x[$(>M)]`).

## 1. The question

bash evaluates every value stored into a variable that has the integer attribute as an arithmetic expression. An
array subscript inside that expression is expanded, so a `$(cmd)` in it runs. A line can give a variable the integer
attribute and then fill it through a builtin that writes a variable (`read`, `mapfile`, `printf -v`, `for`, …). The
text can come from a file or from stdin, which the guard never sees. What must the guard track and refuse, per line, so
that no such line runs a hidden command? It must do this without breaking normal scripts and without loosening any
verdict.

## 2. Findings (bash 5.3.9)

`RAN` means the marker command ran.

### 2.1 How the attribute is set

| Line (then `read n < f`, `f` holds the payload) | Result |
|---|---|
| `declare -i n`, `typeset -i n`, `f(){ local -i n; read n; }; f < f`, `declare -gi n`, `declare -i -- n`, `declare -i 'n'`, `declare -i "n"`, `declare -i n[0]` | RAN |
| `declare -il n`, `declare -l -i n`, `declare -u -i n`, `declare -a -i n`, `declare -i m=1 n`, `declare -a a; declare -i m n` | RAN |
| `declare -ai n` / `-ia` / `-i -a` with `read -a n`, `mapfile n`, `mapfile -t n`; `declare -Ai n; read n` | RAN (integer arrays and assoc arrays evaluate every element) |
| `declare -i n; f(){ local -I n; read n; }; f`, `shopt -s localvar_inherit; declare -i n; f(){ local n; read n; }; f` | RAN (a local inherits the attribute) |
| `declare -n r=n; declare -i r; read n` (attribute set through a nameref) | RAN |
| `declare -n r=n; declare -i n; read r` (write through a nameref) | RAN |
| `eval 'declare -i n'; read n < f`, `decl\are -i n`, `x=declare; $x -i n`, `F=i; declare -$F n`, `N=n; declare -i $N`, `declare -li n` | RAN |
| `declare -i n; eval 'read n' < f`, `trap 'read n < f' EXIT`, `echo $(read n < f)`, `` x=`read n < f` ``, `(read n) < f`, `{ read n; } < f`, `cat f \| { declare -i n; read n; }`, `read n < f &`, `coproc read n < f`, `while read n; do :; done < f`, `if`, `case`, `!`, `time`, `[[ ]] &&` | RAN (every position inherits the attribute) |
| `declare -i n; bash -c 'read n' < f`, `declare -ix n; bash -c 'read n' < f` | not run (a child bash does not inherit the attribute) |
| `declare -i n; declare +i n; read n`, `declare -ri n=1; read n`, `local -i n` outside a function, `readonly -i n`, `export -i n`, `declare -I n` (top level) | not run (attribute removed, or the declaration fails) |
| `declare -in r=n; read n`, `declare -ni r=n; read r` | not run (`-i` with `-n` on one word: `declare: r: not found`) |

**Built-in integer variables.** `bash --norc -c 'declare -pi'` lists `BASHPID`, `EUID`, `HISTCMD`, `OPTIND`, `PPID`,
`RANDOM`, `SRANDOM` and `UID`, all with the integer attribute **at shell start**. With no declaration on the line:

| Line | Result |
|---|---|
| `read OPTIND < f`, `read RANDOM < f`, `read SRANDOM < f`, `read HISTCMD < f`, `printf -v OPTIND %s '…'`, `for RANDOM in '…'`, `mapfile OPTIND < f`, `export OPTIND; read OPTIND < f` | **RAN** |
| `OPTIND='x[$(>M)]'`, `RANDOM='x[$(>M)]'` (plain assignment) | RAN (GWP-732 scope, section 7) |
| `read BASHPID/EUID/PPID/UID/SECONDS/LINENO/EPOCHSECONDS/COLUMNS/LINES/HISTSIZE/TMOUT/SHLVL/OPTERR/…` | not run |
| `unset OPTIND; read OPTIND`, `f(){ local OPTIND; read OPTIND; }; f`, `declare +i OPTIND; read OPTIND` | not run |

The guard on the base commit allows `declare -i n; read n < f`, `read OPTIND < f` and `declare -i n; mapfile n < f`
(checked with `classifyCommand` on `4edcd086e`). A visible payload is already refused by GWP-732/750 (`read n <<< 'a[$(…)]'`,
`printf -v n %s '…'`, `for n in '…'`, `${n:='…'}`).

### 2.2 Which writers evaluate the value

| Writer (`n` integer) | Result |
|---|---|
| `read n <<< 'a[$(touch M)]'` (the card's example, with and without `declare -a a`, also with an unset `x[…]`) | RAN |
| `read -r n`, `IFS= read -r n`, `IFS=: read n`, `read -e/-u 0/-d ''/-N 20/-t 1/-p x n`, `command read n`, `builtin read n`, `read 'n[1]'`, `read x n <<< '1 x[$(>M)]'`, `read -a n` | RAN |
| `read n <<E` here-doc (also with `<<'E'`), `read n < <(cat f)`, `read n < f`, stdin of a pipe | RAN |
| `mapfile n`, `mapfile -t n`, `readarray n`, `mapfile -C : -c 1 n`, `mapfile n <<< $'5\nx[$(>M)]'` | RAN |
| `printf -v n %s '…'`, `printf -v n '…'`, `printf -v n %b '…'`, `printf -v n x%s '[$(>M)]'`, `printf -v n '%s' "$(<f)"` | RAN |
| `printf -v n %d '…'`, `printf -v n %s 1 '…'` | not run (number conversion fails / syntax error) |
| `for n in '…'`, `set -- '…'; for n; do` / `for n do`, **`for n in x*` with a file named `x[$(>M)]`** | RAN |
| `select n in '…'`, `set -- '…'; select n; do` | RAN |
| `declare -i REPLY; read < f`, `declare -ai MAPFILE; mapfile < f`, `declare -i REPLY; select n in a; do break; done` (stdin `x[$(>M)]`) | RAN (implicit targets) |
| `declare -i OPTARG; getopts a: o -a '…'` | RAN (getopts writes `OPTARG`) |
| `declare -i n; getopts a: n -a '…'`, `declare -i OPTIND; getopts a o -a` | not run (the name gets the letter `a`; OPTIND gets a number) |
| `declare -i n; declare -n r=n; r='…'`, `: ${n:='…'}`, `: ${n='…'}` | RAN |
| `declare -i _; : 'x[$(>M)]'` | **RAN**: bash writes `_` (the last argument) after every command |
| `declare -i n; wait -p n`, `coproc n { :; }` | not run (numbers) |
| `read n <<< 5`, `<<< '-5'`, `<<< '+5'`, `<<< ' 5 '`, `<<< 0x1f`, `<<< 08`, `<<< 12345678901234567890` | not run |
| `read n <<< GIT_CONFIG_COUNT=7` | not run, but **`GIT_CONFIG_COUNT` becomes 7** (arithmetic assigns) |

### 2.3 A plain name is evaluated recursively

In arithmetic a variable name stands for its value, which is evaluated again as an expression. So a "plain name" is
only as safe as the value it holds **at the moment of the write**:

| Line | Result |
|---|---|
| `a='x[$(touch M)]'; declare -i n; read n <<< a` / `for n in a` / `getopts a n -a` / `n=a` / `declare -i n=a` | RAN |
| `y=z; z='x[$(>M)]'; declare -i n; read n <<< y` (two levels) | RAN |
| `: 'x[$(>M)]'; read n <<< _`, `for n in _` | RAN (`_` = last argument) |
| `read < f; read n <<< REPLY`, `mapfile < f; read n <<< MAPFILE`, `getopts a: o -a '…'; read n <<< OPTARG` | RAN (names bash fills itself) |
| `read n <<< y; y='x[$(>M)]'` (written after), `read n <<< BASH_COMMAND`, `read n <<< BASH_ENV` (unset) | not run |

**New in this revision**, all with `f` holding `x[$(>M)]`, each one a name that the line fills from hidden data:

| Line | Result | Seen by GWP-750's `lineWrites` of the `read n` segment? |
|---|---|---|
| `read x < f; declare -i n; read n <<< x` | RAN | yes |
| `eval "read x < f"; declare -i n; read n <<< x` | RAN | no (eval text) |
| `trap "read x < f" DEBUG; declare -i n; read n <<< x` | RAN | no (trap text) |
| `declare -n r=x; read r < f; declare -i n; read n <<< x` | RAN | no (records `r`, not `x`) |
| `f(){ read x < f; }; f; declare -i n; read n <<< x` | RAN | no (function body) |
| `read x < f; export x; bash -c "declare -i n; read n <<< x"` | RAN | no (`childShell` sets `lineWrites: undefined`) |

So the card's exception, "a plain name that is not protected", is not enough on its own. The name must also appear
nowhere else on the whole line, and it must not be a name that bash fills with text (`_`, `REPLY`, `MAPFILE`,
`OPTARG`, …). All the names bash fills itself start with an upper-case letter or are `_`.

## 3. Options

| | A. Refuse every writer when the line has any `-i` declaration | B. Track integer names per line; refuse a writer into one unless its value is visible and plain (recommended) | C. Track structurally through the parsed segments only |
|---|---|---|---|
| Catches `eval 'declare -i n'`, `trap '…'`, function bodies, `$( )` | yes | yes (raw-text scan, 4.1) | no for `eval`/`trap` strings |
| Built-in integers (`OPTIND`, `RANDOM`, …) | no | yes (seeded) | yes (seeded) |
| False refusals | `declare -i i; read -r line` refused | only writers into integer names | same as B |
| Allows `for n in 1 2 3`, `printf -v n 5` (card) | no: breaks AC | yes | yes |
| Size | tiny | ~200 lines | ~150 lines, more holes |

**B is recommended.** A breaks the card's allowed cases, and C misses `eval 'declare -i n'; read n` (RAN, 2.1).

## 4. Design

All product code goes in `apps/runner/src/devops/guard.ts`. No exported signature changes and no new dependency.

### 4.1 Integer names of a line: `integerNames(text)`

A pure function over the **raw text of the top-level line**, run once before any segment is judged. The scan is
deliberately lenient: collecting too much only refuses more.

```ts
/** Built-in variables bash starts with the integer attribute, and which a write can set (bash 5.3, `declare -pi`). */
const BASH_INTEGER_VARS = ['OPTIND', 'RANDOM', 'SRANDOM', 'HISTCMD'];

interface IntegerNames {
  names: Set<string>;   // base names that may carry the integer attribute on this line
  any: boolean;         // a declaration whose operand or flags are built at run time: any name may be integer
  viaNameref: string[]; // names that are both a nameref operand and an integer operand (declared through a nameref)
  /** How often each name-like token occurs in the flattened line (section 4.3, the name exception). */
  tokens: Map<string, number>;
}

/**
 * GWP-752: names that get the integer attribute anywhere in the line (declare/typeset/local with -i, in any flag
 * order or word, in eval/trap strings, function bodies, $( ), bash -c texts). bash evaluates a value written into
 * such a name as arithmetic, and a subscript in it runs a command.
 */
function integerNames(text: string): IntegerNames
```

Scan rules:

1. Flatten the text: drop `'` and `"`, and drop a backslash before any character, so that `eval 'declare -i n'`,
   `bash -c "declare -i n; …"`, `decl\are -i n` and `d""eclare` are seen. Split it into tokens on whitespace, on
   `; & | ( ) { } < >` and on backtick, and treat `$(` as a split too.
2. A token is **declaration-like** when it is exactly `declare`, `typeset` or `local`, or when it is a dynamic word
   (contains `$`): `$x -i n` with `x=declare` is a declaration that bash runs.
3. After a declaration-like token, read flag words: tokens starting with `-` or `+`. Stop at `--`, which is consumed,
   and at the first token that is neither. A `-` flag word **is integer** when it contains `i` or contains `$` (flags
   built at run time). A `-` flag word containing `n` marks a nameref declaration. `+i` is ignored (fail closed). A
   dynamic token from step 2 needs an integer flag word to count. A literal `declare`/`typeset`/`local` with no flag
   words is not integer.
4. If any flag word was integer, every following token up to a separator is an operand. Its name is the leading
   `[A-Za-z_][A-Za-z0-9_]*`, so `n=5` and `n[0]` both give `n`. An operand that does not start with a name (`$x`,
   `${…}`) sets `any = true`. If the same declaration is also a nameref, or the name is a nameref operand anywhere on
   the line, push it to `viaNameref`.
5. Always seed `names` with `BASH_INTEGER_VARS`. They are integer unless the line unsets or re-declares them, and
   ignoring that is fail closed.
6. **(New in this revision.)** Count every token's name-like pieces (each `[A-Za-z_][A-Za-z0-9_]*` run inside a token,
   so `r=x` counts `r` and `x`, and `x[1]` counts `x`) into `tokens`. Section 4.3 uses the count.

**Where it runs.** In `judgeLine` (guard.ts 8639), when `c.intNames` is not set yet, compute it on `line` before
parsing and store it on the context passed on (`c = { ...c, intNames }`). Add the optional field
`intNames?: IntegerNames` to `interface Ctx` (guard.ts 1818). `sameShell` (3236) and `childShell` (3243) spread `c`, so
both carry it without change: do **not** add `intNames: undefined` to `childShell` the way GWP-750 did for
`lineWrites`. A child bash does not really inherit the attribute (2.1), so carrying it there only refuses more, which is
fine. A nested `judgeLine` does not scan again, because its text is already part of the top-level text. Every context
built elsewhere from scratch (`classifyCommand` 8829 and the `curl | sh` judgment at 8801) reaches `judgeLine`, which
scans it.

### 4.2 The rule: `integerWriterRefusal`

**Landed shape (checked).** GWP-750's `writerTargets(words, seg, k)` (7170) returns
`{ targets: WriterTarget[]; callback? }` with `WriterTarget = { target, value: string | null, dyn, raw }`.
`varWriterRefusal(words, seg, k, c)` (7350) calls it and runs from `writerVerdict` (8163) on the words as read and on
the fields words. `writerVerdict` runs for every command (8351) and for `export`/`declare`/`set` (8282). The `for` and
`select` segments reach it with words `for NAME in …` (`devops-guard-writers.test.ts` refuses
`for GIT_EXEC_PATH in /tmp/x; …`). For `read`, `mapfile`, `readarray` and `getopts`, `value` is always `null`.
The here-string text is on the segment: `seg.herestrings: Array<{ text: string; dyn: boolean }>` (type at 228), and
here-doc bodies are on `seg.heredocs`.

Targets judged here: everything in `writerTargets(...).targets`, **plus** the targets bash fills implicitly, which
GWP-750 does not list:

| Writer | Targets judged here | Value visible when |
|---|---|---|
| `read` | every name operand and the `-a NAME` argument; **`REPLY` when there is no name operand** | the segment's last stdin source is a here-string (`seg.herestrings`, last entry, `dyn === false`) or a here-doc whose body is on `seg.heredocs` and has no expansion, there is no `-u` option and no other input redirect after it, and the text passes 4.3 |
| `mapfile`, `readarray` | the array operand; **`MAPFILE` when there is none** | same as `read` |
| `getopts` | the name operand, and **`OPTARG` always** | name operand: every letter of the optstring is an allowed name (4.3). `OPTARG` integer: never visible, refuse |
| `printf -v NAME` | the `-v` argument | `writerTargets` gave a value and it passes 4.3 |
| `for NAME in …` | the loop variable, one target per word | every target has a non-null value that passes 4.3 (a glob or `$` word is already `null` through `dynAt`); no `in` gives one `null` target, so it is refused |
| `select NAME in …` | the loop variable, and **`REPLY`** | as `for`; `REPLY` integer: refuse |
| `${NAME=word}`, `${NAME:=word}` | the target from GWP-750's `assignDefaults` (7266) | `d.value` is not null and passes 4.3 (bash RAN for both forms, 2.2) |

```ts
/** GWP-752: a writer may not store a value the line does not show into a name with the integer attribute. */
function integerWriterRefusal(writer: string, name: string, value: string | null, c: Ctx, seg: MaybeShellSegment): GuardVerdict | null {
  const ints = c.intNames;
  if (!ints || !(ints.any || ints.names.has(name))) return null;
  if (value !== null && plainIntegerValue(value, writer, c, seg)) return null;
  return loadsCode(
    `\`${writer}\` writing into \`${name}\``,
    'which has the integer attribute on this line: bash evaluates the value as arithmetic, and an array subscript in it runs a command',
    'Write a plain number (or a plain lower-case name the line does not set) as the value, or drop the integer attribute.',
  );
}
```

`loadsCode(what, why, advice)` is the landed three-part builder; use it in the same style as `dynNameRefusal`.

**Hooks**, always after every existing rule, so an existing refusal keeps its message and no verdict is loosened:

- In `varWriterRefusal` (7350), after the loop over the targets and the `mapfile -C` check: for each non-dyn target
  call `integerWriterRefusal(cmd, baseOf(t.target), valueFor(t), c, seg)`. `valueFor` is `t.value` for
  `printf`/`for`/`select`, and the here-string or here-doc text (4.2 table) for `read`/`mapfile`/`readarray`. For a dyn
  target whose `resolveCommandWord` candidates are known, judge each candidate name. Then judge the implicit targets
  (`REPLY`, `MAPFILE`, `OPTARG`). The checks go before `namerefRefusal(...) ?? bareExportRefusal(...)` or after them;
  either order works as long as they come after the existing per-target `varWriteRefusal`.
- **Not gated by `c.lone`.** GWP-750 judges a lone writer of a git load variable like the plain assignment alone
  (`exported = c.lone !== true`). The integer rule ignores `lone`: `read OPTIND < f` is one segment and RAN.
- In `assignDefaultRefusal` (7322), after its `varWriteRefusal` call: `integerWriterRefusal('${…:=}', d.target base,
  d.value, c, seg)`. Do the same for `${!N:=}` candidates.

Three more refusals, in the same function family:

- **Nameref.** In `namerefRefusal` (7396), in the loop over `args` where a literal target is judged
  (`varWriteRefusal(target, null, …)` at 7469): also refuse when the target's base name is in `intNames.names` or
  `intNames.any` is set. After the loop, when the declaration is a nameref, refuse every operand name that is in
  `intNames.viaNameref`: "an integer attribute set through a nameref". Dynamic and valueless namerefs are already
  refused by GWP-750.
- **`declare -i _`** (any declaration that puts `_` into `intNames.names`): refuse it at the declaration (in
  `writerVerdict`'s path for `declare`/`typeset`/`local`, guard.ts 8282) or at the first segment when
  `intNames.names.has('_')`. bash writes `_` after every command (2.2), so no visible-value rule can hold. Message:
  "`_` with the integer attribute: bash writes the last argument of every command into it and evaluates it as
  arithmetic".
- **Implicit integer seeds.** `OPTIND`, `RANDOM`, `SRANDOM` and `HISTCMD` are always in `names`, so `read OPTIND < f` is
  refused with no declaration on the line (2.1). This is stricter than the card's AC 1, on purpose (missed = 0).

### 4.3 What a visible plain value is: `plainIntegerValue`

```ts
const PLAIN_NUMBER = /^[-+]?[0-9]+$/;
const ALLOWED_NAME = /^[a-z][a-z0-9_]*$/;  // bash fills only upper-case names and `_` itself (2.3)
```

- **Numbers.** For `read`/`mapfile`, the whole here-string/here-doc text may contain only digits, `+`, `-` and
  whitespace. Whatever split, `-d`, `-n`, IFS or per-line element is applied to such text, the result can only be a
  signed number or a harmless syntax error, never a name or a subscript. For `printf -v`, `for`, `select`, `${n:=w}`
  and `getopts`, each value must match `PLAIN_NUMBER`.
- **A name (revised).** It is allowed only when all of these hold:
  1. it matches `ALLOWED_NAME`;
  2. it is not protected: `varWriteRefusal(name, null, c, seg) === null` (guard.ts 7127, the landed single check);
  3. **it occurs exactly once in the whole top-level line**: `c.intNames.tokens.get(name) === 1`, which is the value
     itself. This replaces "not in `lineWrites`". `lineWrites` alone misses five of the six RAN lines in 2.3: eval and
     trap texts, a nameref target, a function body, and a `bash -c` child. The count sees all of them because they
     are all in the raw line. It also refuses harmless lines such as `x=1; read n <<< x`, which is acceptable;
  4. `c.varsUnknown` is not set (eval, source, a function or a nameref on the line). This is redundant with 3, kept
     as a second guard;
  5. for `read`/`mapfile`, the text is exactly one such name (after trimming spaces, tabs and one trailing newline),
     the writer has exactly one target, none of `-d`, `-n`, `-N`, `-a` is given, and the line does not write `IFS`.
     Prefixes and splits of a name could produce another name, and keeping it to one whole token is simpler than
     proving them safe.
  If the builder finds the name exception costly, it may drop it (numbers only). That only refuses more, but the card
  asks for it, so keep it unless it fails the differential run.
- Everything else is not visible: stdin, a pipe, a file or fd redirect, process substitution, `$( )`, backticks, `$x`,
  globs, brace expansion, `$'…'`, here-doc bodies with expansions, and `for` without `in`.

The card's spec says "plain name that is not protected". These extra conditions only refuse more, and each one is
backed by a RAN line in 2.3. The card's allowed cases still pass: `declare -i n; read n <<< count`, `read n <<< 5`,
`printf -v n 5`, `for n in 1 2 3`.

### 4.4 What does not change

Plain assignments `n=VALUE`, `declare -i n=VALUE`, `n+=VALUE` and `arr=(…)` keep whatever verdict GWP-723/732/735 give
them (card requirement 4). `assignRefusal`, `commandVarRefusal`, `gitLoadVarRefusal`, `gitSessionWriter`,
`gitSessionArith`, `varWriteRefusal`, `writerTargets`, `namerefRefusal`, `bareExportRefusal`, `recordLineWrites` and
their messages stay as they are. The new checks are additions that run after them. Writers into names without the
integer attribute are untouched: `read -r line`, `mapfile -t lines < f`, `for f in *.log`, `printf -v out …`.

### 4.5 Size and risk

About 200 lines of product code for the integer rule, plus about 60 for sections 11 and 12, and about 400 lines of
tests. The change is in the security core and spreads over GWP-750's functions, so it stays recorded as **large**.

Risks:
- **The raw scan collects too much** (`echo "declare -i n"; read n` refuses `read n`). This is rare and documented.
  If a fixture line trips it, do not narrow the scan on your own: ask.
- **The name count refuses too much** (`x=1; declare -i n; read n <<< x`). This is acceptable. It is not in the
  normal-commands fixture (check it).
- **Here-doc bodies**: if a body cannot be tied to its segment, a here-doc into an integer name is refused. That is
  fine, because the AC only requires the refusal.

## 5. Tests

A new file, `apps/runner/test/devops-guard-integer-writers.test.ts`. Copy the setup (`off()`, `judge`, `WRAPPERS`,
`shq`) exactly as in `devops-guard-writers.test.ts` (lines 1–35). `WRAPPERS` covers alone, after `;`, `&&`, `||` and
`|`, after a newline, `( )`, `{ ; }`, `$( )` and `bash -c`. Add a function body `f(){ …; }; f` and
`if true; then …; fi` as extra positions in the new file only. No existing test or fixture line changes.
`P` = `'a[$(touch /tmp/x)]'` as literal text (never run).

1. **Card example × writer × position (AC 1, 2):** `declare -a a; declare -i n; read n <<< P`, and per writer:
   `read -r n <<< P`, `read -a n <<< P` (with `declare -ai n`), `mapfile n <<< P`, `readarray -t n <<< P`,
   `printf -v n %s P`, `for n in P; do :; done`, `select n in P; do break; done`, `declare -n r=n; read r <<< P`,
   `declare -i OPTARG; getopts a: o -a P`, `declare -i REPLY; read <<< P`, `declare -ai MAPFILE; mapfile <<< P`,
   each × every position: refused. Many of these are already refused by GWP-732/750 because `P` is visible; the
   **hidden-source rows (3) are the ones the new rule must catch**, so put them through the positions as well.
2. **Attribute forms (AC 1):** with `read n < f`: `declare -i n`, `typeset -i n`, `f(){ local -i n; read n; }`,
   `declare -ai n`, `-ia`, `-il`, `-li`, `-i -a`, `-a -i`, `-Ai`, `-gi`, `declare -i -- n`, `declare -i m n`,
   `declare -i m=1 n`, `declare -a a; declare -i n`, `declare -i 'n'`, `declare -i n[0]`, `eval 'declare -i n'`,
   `x=declare; $x -i n`, `declare -$F n` (flags built at run time), `declare -i $N` (`any`),
   `declare -n r=n; declare -i r`, `declare -i n; f(){ local -I n; read n; }`: all refused.
3. **Hidden sources (AC 3):** after `declare -i n`: `read n` (stdin), `read n < f`, `cat f | read n`,
   `read n < <(cat f)`, `read n <<E\nP\nE`, `read n <<< "$X"`, `read n <<< $(cat f)`, `mapfile n < f`,
   `printf -v n %s "$(<f)"`, `printf -v n %b P`, `for n in *.log`, `for n; do`, `for n in $X`, `select n; do`,
   `read n <<< 'GIT_CONFIG_COUNT=7'`, `read n <<< _`, `read n <<< REPLY`, `read n <<< OPTARG`,
   `read n <<< BASH_ENV` (protected): all refused. **The six lines of the 2.3 revision table** (`read x < f`,
   `eval "read x < f"`, `trap "read x < f" DEBUG`, `declare -n r=x; read r < f`, `f(){ read x < f; }; f`, and
   `read x < f; export x; bash -c "declare -i n; read n <<< x"`): all refused.
4. **Built-in integers:** `read OPTIND < f` (also alone: the `lone` path), `read RANDOM <<< P`,
   `printf -v SRANDOM %s P`, `for HISTCMD in P`, `mapfile OPTIND < f`: refused. `declare -i _; :`: refused.
5. **Allowed (AC 4, and the exceptions):** `declare -i n=5`; `declare -i n; n=7`; `read -r line`; `read -r a b`;
   `while IFS= read -r line; do echo "$line"; done < f`; `for f in *.log; do echo "$f"; done`; `mapfile -t lines < f`;
   `printf -v out %s x`; `getopts ab opt`; and with `declare -i n`: `printf -v n 5`, `printf -v n %s -5`,
   `for n in 1 2 3; do :; done`, `read n <<< 5`, `read n <<< ' 42 '`, `read n <<< count`, `getopts ab n`,
   `: ${n:=3}`. Pin each as allowed. Check each first on the base commit; if one is refused there, keep it refused and
   say so in the handoff.
6. **Message (AC 5):** one refusal. The text contains the writer word, the variable name, "integer attribute" and
   "arithmetic".
7. Sections 11 and 12 rows (below).
8. Run every `devops-guard*.test.ts` unchanged, the fixture replay of
   `apps/runner/test/fixtures/devops-normal-commands.txt`, the `apps/runner` unit suite, the type check and lint (AC 8).

## 6. Differential run before handoff (AC 6)

Use a throwaway generator in the builder's scratch folder (not committed). The old guard is `guard.ts` at the base
commit `4edcd086e`, copied next to the real file as an untracked module for the run and deleted afterwards. The new
guard is the card branch. Run both through `classifyCommand` with the `off()` config of the guard tests. A probe that
loads `guard.ts` this way works with `node --import tsx probe.mts <guard path> <lines file>`; the `tsx` CLI itself
cannot open its IPC pipe in the sandbox.

- **Grid:** attribute forms (5.2, plus "none" and `OPTIND`/`RANDOM` with no declaration) × writers (5.1, with `n` as
  target) × value sources (`<<< P`, `< f`, `| `, `<<E`, `< <(cat f)`, `"$X"`, `x=P; … <<< x`, the six 2.3 name forms,
  `_`, `REPLY`, `OPTARG`, `<<< 5`, `<<< count`, `for … in 1 2 3`, `for … in x*` with a file `x[$(>M)]`) × the
  `WRAPPERS` positions. Add benign variants: the same lines without the integer attribute. Add the section 11 and 12
  rows as well.
- **bash:** run each line with `bash --norc --noprofile -c "$line"` under `env -i PATH=/usr/bin:/bin`, with
  `timeout 5`, in a fresh temp folder per line (`mkdir` a numbered folder rather than deleting one). `f` holds the
  payload and stdin is `1`. The payload's command is only `>M`, which creates an empty file in that folder and is
  never a real command. "Ran" means `M` exists afterwards. `P` for bash is `x[$(>M)]` with no space, because `read -a`
  and multi-name `read` split on spaces; the guard gets the same text.

```bash
# probe.sh LINES_FILE  (each line runs in its own folder; prints RAN or ---)
root="${TMPDIR:-/tmp}/b752run"; i=0
while IFS= read -r line; do
  [ -z "$line" ] && continue; line="${line//\\n/$'\n'}"; i=$((i+1)); d="$root/$i"
  mkdir -p "$d"; printf '%s\n' 'x[$(>M)]' > "$d/f"
  ( cd "$d" && printf '1\n' | env -i PATH=/usr/bin:/bin timeout 5 bash --norc --noprofile -c "$line" >/dev/null 2>&1 )
  [ -e "$d/M" ] && r=RAN || r=---; printf '%s  %s\n' "$r" "${line//$'\n'/\\n}"
done < "$1"
```

- **Report** (attach to the card, with `bash --version`): lines run; lines that ran the marker;
  **ran ∧ new-allowed (must be 0)**; **old-refused ∧ new-allowed (must be 0)**; benign lines refused by the new guard
  (list them; they should only be lines that were also refused before); and every verdict that changed, grouped by
  writer.
- If a "ran ∧ allowed" line is a **plain assignment** (`n=$(<f)`), it is GWP-732's scope (section 7): list it, do not
  fix it here.

## 7. Out of scope, follow-ups

- **Plain assignment of a value built at run time into an integer variable** runs the payload too:
  `declare -i n; n=$(<f)`, `n=$X`, `n+=$(<f)`, `declare -i n=$(<f)`, `declare -ia n; n=($(<f))`, `OPTIND=$(<f)` (all RAN,
  2.1). The card keeps plain assignments as GWP-732/735 decide them (requirement 4), and those cards judge visible
  values. This is backlog item 53b26200. Section 13 covers the limits-document line the manager asked for.
- `PWD`/`OLDPWD` (via `cd`), `BASH_REMATCH` (`[[ =~ ]]`) and `COPROC` with `-i` did not run in bash 5.3.9 and are not
  tracked.

## 8. The limits document (`docs/security/devops-guard-limits.md`)

Add a new row to the table under "What it cannot see, and what holds then", placed after the "Other ways to set a
protected variable" row (line 119), following the document's format. In the same edit, change the words of row 119's
"Not covered" list that read "a writer into an integer variable that evaluates data from a file
(`declare -i n; read n < f`)" so they point to the new row. This is a doc change, not a test change, so it is allowed.

> **Writers into an integer variable.** bash evaluates a value stored into a variable with the integer attribute as
> arithmetic, and an array subscript in it runs a command (`declare -i n; read n < file` with `a[$(cmd)]` in the
> file). For each command line, the guard collects every name given the integer attribute by `declare`, `typeset` or
> `local` with `-i` (any flag order or word, also in `eval`/`trap` strings, function bodies, `$( )` and `bash -c`
> texts, and through a nameref). It also includes `OPTIND`, `RANDOM`, `SRANDOM` and `HISTCMD`, which bash starts with
> the attribute. It refuses `read`, `mapfile`/`readarray`, `getopts` (also `OPTARG`), `printf -v`, `for`, `select`
> (also `REPLY`), `${NAME=word}`/`${NAME:=word}` and a nameref into such a name, and it refuses `declare -i _`. The one
> exception is a value shown whole on the line that is a plain number, or a lower-case name that is not protected and
> occurs nowhere else on the line.
>
> Still open: the attribute set in an earlier command or another tool call, by a sourced file or profile, inherited
> from the environment, or by a function defined elsewhere; a plain name whose value comes from the environment; a
> declaration whose command word is built in a way the scan does not see; plain assignments with a value built at
> run time (section 13); and any case the differential run lists. What holds: the box and the egress allowlist; the
> push rules for every `git push` on the line; every command written on the line is judged.

## 9. Acceptance criteria → design

| AC | Where |
|---|---|
| 1. Each writer into a same-line integer name refused, any flag order, combined flags, after an array | 4.1 (scan rules 3–4), 4.2; tests 5.1, 5.2 |
| 2. The card's example refused in every GWP-723 position, for each writer | 4.1 (nested texts inherit through `Ctx`), tests 5.1 × `WRAPPERS` |
| 3. Allowed only for a visible plain number or plain non-protected name; every other source refused | 4.3; tests 5.3, 5.5 |
| 4. Normal use stays allowed | 4.4; tests 5.5, fixture replay 5.8 |
| 5. Message names writer, variable, reason | 4.2 message; test 5.6 |
| 6. Differential check, missed 0, nothing loosened | section 6 |
| 7. Limits document | sections 8, 13 |
| 8. Fixture, existing tests unchanged, type check, lint | 5.8 |
| Thread: glued protected names (b8af9b65) | section 11 |
| Thread: xargs input as command | section 12 |

## 10. Assumption review against the landed GWP-750 code (base `4edcd086e`)

| # | Assumption | Landed code | Verdict |
|---|---|---|---|
| A1 | `writerTargets(words,k)` with visible values, called from `writerVerdict` on real and fields words | `writerTargets(words, seg, k)` at 7170, returning `{targets, callback}`; called from `varWriterRefusal` (7350), which `writerVerdict` (8163) runs on the words as read and on the fields words. `value` is `null` for `read`/`mapfile`/`getopts`, and the here-string text is on `seg.herestrings` | **holds** (signature has `seg`; 4.2 updated) |
| A2 | a line-level record of written names (`lineWrites` on `Ctx`) | `Ctx.lineWrites` (1872), filled per judged text by `recordLineWrites` (7513) in `judgeParsed` (8687). It is cleared by `childShell` (3252), does not include `eval`/`trap`/function texts, and records a nameref's own name, not its target. bash RAN for all six such lines (2.3) | **does not hold for this use**: the name exception now uses a whole-line token count from the `integerNames` scan plus `!c.varsUnknown` (4.1 rule 6, 4.3) |
| A3 | `for`/`select` loop variable judged in `judgeSegment` | `writerTargets` handles `for`/`select` (7183); the `for` segment reaches `writerVerdict` (8351); a glob word gives `value: null` through `dynAt` | **holds** (the hook is in `varWriterRefusal`, not a separate spot) |
| A4 | `varWriteRefusal(target,value,c,seg)` is the single protected check | `varWriteRefusal(target, value, c, seg, how?, exported?)` at 7127 | **holds** |
| A5 | dynamic and valueless namerefs refused, `namerefRefusal` exists | `namerefRefusal(words, seg, k, c)` at 7396 refuses both; a literal target is judged at 7469 | **holds** (integer checks added in that loop) |
| A6 | `assignDefaults` scanner for `${N=}`/`${N:=}` | `assignDefaults(text)` at 7266, used by `assignDefaultRefusal(seg, c)` at 7322, called from `judgeSegment` (8226) | **holds** (hook after its `varWriteRefusal`) |

## 11. Thread addition: a protected name glued to an expansion in `export`/`declare` (backlog b8af9b65)

**Finding** (`classifyCommand` on `4edcd086e`): these are **allowed**, and bash sets the variable when `U` is empty:
`export PAG${U}ER='ssh h ls'`, `export BASH_${U}ENV=/tmp/x`, `export GIT_SSH_${U}COMMAND='ssh h'`,
`export LD_PRE${U}LOAD=/tmp/x.so`, `export GIT_ASK${U}PASS=/tmp/x`, `export E${U}NV=/tmp/x`.
`declare -x BASH_${U}ENV=/tmp/x` is already refused.

**Where.** `exportedCommandVars` (6093) calls GWP-737's reader
`gluedNameRefusal(cmd, rawWordAt(seg, offset + i), a, 'assign', GIT_LOAD_NAMES)` (6108) for the git load names only.
The reader (`wordPieces` → `gluedProtectedName(pieces, mode, names)`, 6289) is generic over a list of
`{ stem, n? }` entries.

**Design.**
1. Build one list, `PLAIN_PROTECTED_NAMES`, in the same `{ stem, n? }` shape, from every list a plain assignment or
   export refuses: `COMMAND_VARS` (6047), the `SHELL_ENV_VARS` names (3299: `BASH_ENV`, `ENV`, `LD_PRELOAD`, `LD_AUDIT`,
   `VALGRIND_OPTS`, `VALGRIND_LIB`, `PERF_CONFIG`, `PERF_EXEC_PATH`), `CODE_VARS` (`PS0`–`PS4`, `PROMPT_COMMAND`),
   `NAME_TABLES` (`BASH_ALIASES`, `BASH_CMDS`) and `DOCKER_HOST`, `DOCKER_CONTEXT`, `KUBECONFIG`. Keep the regexes as
   they are, and derive the list next to them (or build the regexes from the list, which keeps one source; either
   works, but do not change what the regexes match).
2. In `exportedCommandVars`, after the existing `gluedNameRefusal(…, GIT_LOAD_NAMES)` call (keep it first, so its
   message is kept), call `gluedProtectedName(wordPieces(raw), 'assign', PLAIN_PROTECTED_NAMES)`. Skip it when
   `RAW_ASSIGN` matches the raw word, as `gluedNameRefusal` does. On a hit `NAME`, return **the plain name's verdict**:
   `varWriteRefusal(NAME, value, c, seg)`. Here `value` is the literal text after the first literal `=` of the cooked
   word when the pieces after that `=` have no hole, and `null` otherwise. With a `null` value, `commandVarRefusal`
   refuses as "only known when the line runs", and `shellEnvRefusal` and `codeAssign` refuse too. If the plain verdict
   is `null` (`E${U}NV=foo`: `ENV=foo` is allowed), the line stays allowed, exactly like the plain name. That is "the
   same verdict as for the plain name", as asked.
3. `gluedProtectedName`'s label for a numbered family is `STEM<n>`. The new list has no numbered entries, so the hit is
   the plain name.

**Tests** (in the new file): refused rows `export PAG${U}ER='ssh h ls'`, `export BASH_${U}ENV=/tmp/x`,
`export E${U}NV=/tmp/x`, `export LD_PRE${U}LOAD=/tmp/x.so`, `export LD_AU${U}DIT=/tmp/x.so`,
`export GIT_ASK${U}PASS=/tmp/x`, `export GIT_SSH_${U}COMMAND='ssh h'`, `export ED${U}ITOR='ssh h'`,
`export PS${U}1='$(ssh h)'`, `declare -x BASH_${U}ENV=/tmp/x` (already refused; pin it). Also one row per remaining
`COMMAND_VARS` name. Allowed rows: `export PATH=$PATH:/x`, `export FOO${U}BAR=1`, `export "$NAME=1"` keeps its current
verdict (pin it), and `export E${U}NV=foo` (like `ENV=foo`).

## 12. Thread addition: `xargs` that runs its input as a command

**Finding** (bash 5.3.9 RAN; `classifyCommand` on `4edcd086e` **allowed**):
`echo '>M' | xargs -I{} sh -c {}`, `echo '>M' | xargs sh -c`, `echo '>M' | xargs -n1 bash -c`,
`echo 'touch M' | xargs -d '\n' sh -c`, `echo 'touch M' | xargs env`, `echo 'touch M' | xargs nice`,
`echo 'touch M' | xargs timeout 5`, `xargs -I{} bash -c {} <<< '>M'`, and also
**`echo 'x; >M' | xargs -I{} sh -c 'echo {}'`** (see the decision below). Not run:
`echo '$(>M)' | xargs -I{} sh -c 'echo "$1"' _ {}` (the input is an argument), `xargs -I{} env {}`, `xargs` alone (echo).

**Where.** The `xargs` branch of `judgeSegment` (8319): `parseWrapper` gives `p.next` and `p.seen`; the rest is judged
as a command, and `PIPE_DELETES` is checked. GNU `parallel` already has the same rule: `parallelVerdict` (5606) returns
`shellStdin('parallel')` when the arguments from the input are the commands.

**Design.** A helper `xargsInputCommand(rest, p): boolean`, checked in the xargs branch after `p.noCommand`, which
returns `shellStdin('xargs')`. That is the same rule (`shell_stdin`) and message as text piped into `sh`, as asked.
It returns true when:
1. the command after xargs's options, after unwrapping wrappers with no command of their own (`env`, `nice`,
   `nohup`, `timeout DURATION`, `stdbuf`, `setsid`, `time`, `command`, `builtin`, `exec`, `ionice`, `chrt`,
   `taskset`; use `parseWrapper` with `WRAPPER_SPECS` the way `unwrapStep` reads them), is **empty**: the input words
   become the command (`xargs env`, `xargs nice`, `xargs timeout 5`);
2. the command (after the same unwrapping) is a shell in `SHELLS` (1808) with a `-c` option (alone or in a cluster such
   as `-ec`, `-lc`), and the script word after it is **missing**: the input is the script (`xargs sh -c`,
   `xargs -n1 bash -c`, `xargs -d '\n' sh -c`);
3. xargs has a replace string (`-I R`, `-iR`, `-i` alone means `{}`, `--replace[=R]` with default `{}`), and the
   command word **or the shell's `-c` script word contains R**: `xargs -I{} sh -c {}`, `xargs -I{} {}`.

**Decision: the script contains the replace string.** The manager's note lists as "must stay allowed" "a script
`echo` plus the replace string". If that means `xargs -I{} sh -c 'echo {}'`, bash runs any command in the input
(`echo 'x; >M' | xargs -I{} sh -c 'echo {}'` RAN), so allowing it leaves the same hole open. **Recommendation:**
refuse it (rule 3 covers any script that contains R), and keep allowed the forms where the input stays an argument:
`xargs -I{} echo {}`, `xargs -I{} sh -c 'echo "$1"' _ {}`, `xargs wc`, `xargs grep x`, `xargs git add`, `xargs rm` of
build files as judged today. If the owner wants the narrower rule (script exactly R), rule 3 becomes "the script word
equals R", and the limits document lists `sh -c 'echo {}'` as open. A question is raised on the card. Build the
recommendation unless it is answered otherwise.

**Tests** (new file): refused, one row per form above (each with `echo 'ssh h' |` in front, and the here-string form),
plus `xargs -0 sh -c`, `xargs --replace sh -c {}` and `xargs -i bash -c {}`. Allowed: `echo a | xargs -I{} echo {}`,
`echo a | xargs -I{} sh -c 'echo "$1"' _ {}`, `echo a | xargs wc`, `echo a | xargs grep x`, `echo a | xargs git add`,
`echo a | xargs`, `xargs --help`. The `xargs rm` rows keep their current verdicts (pin them).

**Limits document:** extend the row "Input fed to a program that is not a shell or a session tool" (line 111): xargs
whose input becomes the command or a shell's script is judged like text piped into a shell.

## 13. Thread addition: the limits-document line for plain assignments (backlog 53b26200)

In the new row of section 8, under "Still open", state that **a plain assignment of a value built at run time into an
integer variable stays allowed**: `declare -i n; n=$(<f)`, `n=$X`, `declare -i n=$(<f)`, `OPTIND=$(<f)`. Also say what
protection holds. The guard still refuses such a value when it is written on the line (GWP-732/735), and it judges
every command written on the line, including the one in `$( )`. Beyond that, the hidden command runs only inside the
DevOps box, with its empty root, the egress allowlist, no root and no Docker socket, and the push rules still judge
every `git push` on the line. The open item is tracked as backlog 53b26200.
