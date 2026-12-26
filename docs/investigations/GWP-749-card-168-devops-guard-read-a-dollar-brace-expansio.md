# GWP-749: DevOps guard: read `${ … }` as one word, and refuse a `{NAME}` redirect into a protected variable

Design report. Repository GuildwiseHQ, `apps/runner/src/devops/guard.ts`, guard tests, `docs/security/devops-guard-limits.md`.
Replaces GWP-746. First written on the GWP-723 branch (40db23331) before GWP-723 and GWP-737 landed; **revised on
2026-12-26 against development a123de41b** (GWP-723, GWP-726, GWP-732, GWP-735 and GWP-737 merged). Section 0 is the
assumption review and lists every change; section 11 adds the three reader fixes asked for in the card thread.

Sources: development a123de41b (line numbers below are from it), the GWP-723 branch, bash 5.3.9 experiments, and the
real guard run read-only (`classifyCommand` with the `off()` config of `devops-guard-arithmetic.test.ts`), on the
GWP-723 branch for the first version and on a123de41b for the revision.

## 0. Assumption review (2026-12-26, development a123de41b)

| # | Assumption | Result | What changes in the design |
|---|---|---|---|
| 1 | GWP-723 lands as at 40db23331 | **Holds in substance, revised in detail.** `arithWrite` (6331), `gitSessionArith` (6439), `gitSessionArithArgs` (6527), `gitSessionArithSeg` (6597), `braceArith` (390), `matchClose` (362), `subscriptOf` (6453), `braceJoined` (6501), `redirectHidden` (6468), `unclosedBrace` (6240), `ShellSegment.arith` (209) are all there. Landed in addition: GWP-735's `arithWhat`/`pushArith` (`braceArith` returns `{ text, what }`), GWP-723's `let` rule for brace expansion and patterns (`braceExpands` 6273, which joins `seg.rawWords` across a `braceJoined` run), GWP-726's operator-glued rule in `nameWritten`. | 4.1: record the arithmetic parts with `pushArith(p.text, p.what)`. 4.2: the `let` branch reads `seg.rawWords[at]` (one word, no join); R4 reuses `braceExpands` instead of a new `braceExpand` (see 4.2). |
| 2 | GWP-737 lands as designed: `currentShellSubAt` plus a lexer failure path, and a glued-name check | **Holds in substance, mechanism differs.** `currentShellSubAt(t, i)` (3189) exists. It is not a `fail()` path: the lexer records the form with `sawShellSub(i)` (611) in strict *and* lenient reading, reads on character by character, and `judgeLine` (7756) and `scanVerdict` (8827) refuse `parsed.shellSub` after the other rules. The glued-name check is `gluedNameArgs` (6200, called from `gitSessionWriter`) and `gluedProtectedName`/`wordPieces` (inside `exportedCommandVars`). | 4.1: before `readBrace`, call `sawShellSub(i)` and do not call `readBrace` when `currentShellSubAt` is non-null (read on as today). Inside `readBrace` call `sawShellSub(j)` at **every** `$` it passes, quoted or not (a nested `${ cmd; }` runs, also inside `"…"`). 4.3: the writer rules already include the glued-name checks through `gitSessionWriter` and `exportedCommandVars`. |
| 3 | GWP-735/GWP-732 only add scanners and do not change where words end | **Holds.** `git blame` of `lexShell` (584–1403): GWP-735 adds only `arithWhat`/`pushArith`; GWP-732 touches no lexer line. **GWP-726 also landed** (the first version expected it later): it changes word ends for `(( E ))` (one word when `arithCommand` and `arithPieces` accept it, 1176) and reads `$(( E ))` pieces in `readSub` (891). | `readBrace` leaves both GWP-726 paths alone: `$((` inside `${ }` still goes through `readSub`, and a `(( ))` that GWP-726 takes whole never reaches `readBrace`. |

The rest of the design stands. The 2.1 table is refreshed below for the rows whose verdict changed with GWP-737.

## 1. The question

1. bash keeps an unquoted `${ … }` in one word, whatever it holds. `lexShell` ends the word at a blank, `|`, `&`, `;`,
   `<`, `>` inside it (and even reads `#` after a blank as a comment). GWP-723 patched over this with `braceJoined` and
   `redirectHidden`; forms still get through.
2. `{NAME}>file` (and the other redirect operators) stores a new descriptor number in `NAME`. The guard keeps
   `{NAME}` as an ordinary word and never judges it as a write.

## 2. Findings

### 2.1 Today's guard (development a123de41b, run for real)

| Line | Verdict on a123de41b | bash |
|---|---|---|
| `exec {GIT_CONFIG_COUNT}>/dev/null`, `: {GIT_CONFIG_COUNT}>/dev/null`, `let {GIT_CONFIG_COUNT}<<=1`, `exec {GIT_EXEC_PATH}</dev/null`, `exec {BASH_ENV}>/dev/null` | allowed (words `exec`, `{GIT_CONFIG_COUNT}`) | sets the variable (10) |
| `exec {fd}>/dev/null` | allowed | sets `fd` |
| `let ${X:-1&GIT_CONFIG_COUNT++}`, `declare -i n=${X:-1&GIT_CONFIG_COUNT++}` | allowed (split at `&`) | sets it (1) |
| `declare -a a; unset a[${X:- 1 GIT_CONFIG_COUNT[0] ^=8 }]` | allowed | unsets it |
| `declare -a a; [[ -v a[${X:-1&GIT_CONFIG_COUNT""--}] ]]` | allowed | sets it (-1) |
| `N=GIT_CONFIG_COUNT; let ${X:- $N\|=8 }`, the same with `declare -i n=`, `[[ … -lt 1 ]]` | allowed | sets it (8) |
| `N=GIT_CONFIG_COUNT; declare -ai a=(${X:- $N\|=8 })` (array value) | refused | sets it (8) |
| `declare -i n=1 m=${X:- ${!GIT_CONFIG_COU*}\<<=1 }` | allowed | sets it (0) |
| `declare -i n=1 m=${X:- ${!GIT_CONFIG_COUNT@}\<<=1 }`, `declare -i n=1 m=${X:- GIT_CONFIG_VALUE_${#X}\<<=1 }` | refused (since GWP-737) | sets it |
| `let ${X:-GIT_CONFIG_VALUE_${#X}\<<=1}` | allowed | sets `GIT_CONFIG_VALUE_0` |
| `export y=${X- $X""GIT_CONFIG_COUNT <<=1 }; : $((y))` | refused (GWP-723 value scan) | sets it |
| `declare -a a; unset a[GIT_CONFIG_COUNT{,=0}]` (problem 3) | allowed | sets it (0) |
| **`echo ${X:-a #}; ssh h ls`**, `echo ${X:-a #}; GIT_CONFIG_COUNT=0` | **allowed**: `#` after the blank is read as a comment, the rest of the line is dropped | runs `ssh`, sets the variable |
| **`echo ${X:-a # $(ssh h ls)}`** (revision) | **allowed**: the `$( )` sits in the "comment" and is never judged | runs `ssh` |
| `unset ${X:-GIT_CONFIG_COUNT}` | allowed | unsets it |
| `read -r ${X:- a GIT_CONFIG_COUNT} <<< "x 5"`, `read -r ${X:-GIT_CONFIG_COUNT}`, `printf -v ${X:-GIT_CONFIG_COUNT} 5`, `export ${X:-GIT_CONFIG_COUNT}=5` | refused (since GWP-737's glued-name checks) | set it |
| `declare -a a; unset a[${X:- 1 GIT_CONFIG_COUNT }]`, `export ${X:- a GIT_CONFIG_COUNT=5}`, `rm -rf ${X:- / }` | refused (because of the blank split) | unset / set / delete |
| `N=GIT_CONFIG_COUNT; export y=${X- $N <<=1 }; : $((y))` | allowed | sets it (target built at run time, plain value) |
| `echo ${X:-$(rm x)}` | allowed (the substitution is judged; `rm x` in the worktree is fine) | runs `rm x` |
| `echo ${X:-a b}`, `echo ${X:-a\|b}`, `echo {a,b}` | allowed | text |
| `echo ${X:-a > /etc/passwd}` | refused, `paths` | text, no redirect |
| `rm -rf ${X:-/}`, `rm -rf $X`, `ssh ${X:-h}`, `${X:-ssh} h ls` | refused | – |

The last row matters for the design: rules that see a dynamic word (`dyn`) already treat it conservatively, so keeping
`${ }` whole does not loosen them.

### 2.2 bash 5.3.9: where `${` ends

- The `${` ends at the first `}` that is not inside a quoted run, a `$( )`, `$(( ))`, `$[ ]`, a backtick run or a nested
  `${ }`. **A bare `{` is not counted**: `${X:-{}` ends at the first `}` (prints `{`), `${X:-{}}` prints `{}`.
- Inside it, a blank, `|`, `&`, `;`, `<`, `>`, `(`, `)`, `#` and a newline are plain text (`${X:-a | b ; c & d < e > f}`
  gives the words `a | b ; c & d < e > f` after splitting; no pipe, no redirect, no comment;
  `echo ${X:-a # $(echo RAN >&2)}` runs the substitution and prints `a #`).
- Single quotes are a quoted run both unquoted and inside `"…"`: `"${X:-'}'}"` prints `'}'`. Nested double quotes inside
  `"${ }"` nest: `"${X:-"a b"}"` is one word `a b`. `\}` is a literal `}`. `$'a b'` inside is decoded.
- `$( )`, backticks, `$(( ))`, `$[ ]` **and `<( )`** inside run (`${X:-<(cmd)}` gives `/dev/fd/63`).
- An unquoted `${ }` result is split at blanks: `${X:-a b}c d` gives `a`, `bc`, `d`. An assignment word is not split.
- Never closed (`p ${X`, `p ${X:-a`) is a syntax error: nothing runs.

### 2.3 bash 5.3.9: named descriptor redirects

- `{NAME}` written right before `>`, `>>`, `<`, `<>`, `>|`, `>&N`, `<&N`, `<<`, `<<-`, `<<<` sets NAME (to 10, 11, …):
  alone (`exec`), with any command in front or after (`: {X}>f`, `{X}>f echo hi`, `echo hi {X}>f`), after `;`/`&&`,
  in a subshell or pipe part (there only in that subshell).
- `{NAME}>&-` / `{NAME}<&-` close the descriptor NAME holds (a read; does not set it). `{NAME}&>f` is not this form.
- Not this form: `{NAME} >f` (blank), `"{NAME}">f`, `\{NAME}>f`, `{ NAME}`, `{a,b}>f`, `{$X}>f`.
- A subscript is evaluated as arithmetic: `declare -a a; exec {a[GIT_CONFIG_COUNT=7]}>x` sets `GIT_CONFIG_COUNT=7`;
  `{GIT_CONFIG_COUNT[0]}>x` sets the base name. A `$( )` in the subscript runs.
- `let {GIT_CONFIG_COUNT}<<=1` is `let` with a heredoc whose delimiter is `=1`: the variable gets the heredoc's fd.

### 2.4 The code (development a123de41b)

- `lexShell` (584): the unquoted branch appends `$`, `{` and what follows character by character (1382–1392);
  blanks (1377), `;` (1245), `|`/`&` (1261), `<`/`>` (1326), `(` (1150) and `#` (1123) act inside `${ }`. The
  double-quote branch (1010) keeps blanks but closes the quote at a nested `"`. `readDollarArith` (905) records the
  arithmetic parts of `${ }` with `matchClose`, which counts bare `{` (differs from bash). `readGroupWord` (932, array
  values `a=( … )`) does not skip `${ }`.
- GWP-737: `sawShellSub(i)` is called at every `$` the lexer reads (1031, 1056, 1065, 1130, 949); `parsed.shellSub` is
  refused in `judgeLine` (7756) after the other rules and in `scanVerdict` (8827).
- The `>` branch (1327) has no case for `>|`: the `|` is read as a pipe. The `<` branch drops a leading digit word;
  `{NAME}` stays a word.
- `judgeLine` (7743) refuses any `parsed.error` as `shell_syntax` before judging.
- The protected set of a plain assignment is not one list but these predicates: `assignRefusal` (3418:
  `codeAssign` = `NAME_TABLES`, `SHELL_ENV_VARS`, `CODE_VARS`; `commandVarRefusal` = `COMMAND_VARS`;
  `gitSessionEmptied` = `GIT_SESSION_VARS`; `DOCKER_HOST`/`DOCKER_CONTEXT`/`KUBECONFIG`) plus `gitLoadVarRefusal`
  (6832, `GIT_LOAD_VARS`, used for `export`/`declare`).
- `arithWrite` (6331) already refuses a write whose target is an expansion (`$N|=8`, `${!P*}<<=1`,
  `GIT_CONFIG_VALUE_${#X}<<=1`: the operator follows `}` or a `$NAME`) when it sees the whole text, and it reads a value
  (`expansions=false`) for a protected name written out. So once the word is whole, R3 needs no new scanner.
- `braceJoined` (6501) and `redirectHidden` (6468) only rebuild what the reader split. Call sites: `gitSessionWriter`
  `let` (6163, 6173), `gitSessionArithArgs` declare family (6541, 6546) and `[[` (6578–6585), `gitSessionArithSeg`
  (6613–6618).

## 3. Options

| | A. Keep the reader, extend `braceJoined`/`redirectHidden` | B. Bash-accurate reader only | C. Bash-accurate reader + a "fields" view for the rules that decide which variable a command writes (recommended) |
|---|---|---|---|
| Problem 2 lines | case by case, more guesses (what GWP-723 did over 12 commits) | yes, the arithmetic rules see the whole word | yes |
| `#` comment bypass, `\|`/`;` inside `${ }` | no | closed | closed |
| `unset a[${X:- 1 GIT_CONFIG_COUNT }]`, `export ${X:- a GIT_CONFIG_COUNT=5}` (refused today) | stay refused | **may become allowed** (the name rules see one word) | stay refused |
| `unset ${X:-GIT_CONFIG_COUNT}` (allowed today) | allowed | allowed | refused |
| Size | grows with each form | ~120 lines | ~200 lines |

**C.** B alone breaks the constraint "no line refused before that writes a protected variable may become allowed".

## 4. Design

All product code in `apps/runner/src/devops/guard.ts`. No exported signature changes (one new optional `ShellSegment`
field `fdVars`; no test compares whole segments).

### 4.1 Reader: `readBrace` (R2, R5)

A lexer-local function next to `readSub`/`readTick`, called where the reader meets `$` + `{` in the unquoted branch
(before the plain append at 1382), in the double-quote branch (1028), and in `readGroupWord` (so `a=(${X:-)})` keeps
its end). **First** call `sawShellSub(i)` as today; when `currentShellSubAt(text, i)` is non-null (`${ cmd; }` /
`${| cmd; }`), do not call `readBrace`: read on as today (GWP-737 refuses the line).

```ts
/**
 * GWP-749: `${ … }` with `$` at `dollar`, read the way bash reads it: it ends at the first `}` outside quoted runs,
 * `$( )`, `$(( ))`, `$[ ]`, backticks and nested `${ }` (a bare `{` is not counted). Blanks, `|`, `&`, `;`, `<`, `>`, `(`,
 * `)`, `#` and newlines inside are text. `$( )`, backticks and `<( )`/`>( )` inside are recorded in `subs` (readSub/readTick,
 * as today, so they are judged as commands). Returns the index of the closing `}`, or -1 when there is none.
 * `cooked` is the text with quotes and backslashes removed the way the current branch does it (`dq`: inside "…", where
 * single quotes stay as text but still protect a `}`).
 */
const readBrace = (dollar: number, dq: boolean): { end: number; cooked: string } => { … }
```

Rules inside (one loop, recursive for nested `${`):
- At **every** `$` it passes (in quoted runs too): `sawShellSub(j)` (revision, assumption 2). A nested
  `${ cmd; }` / `${| cmd; }` is not entered with `readBrace`; skip it by `matchClose` (the line is refused anyway).
- `\` + newline: dropped (line continuation, `rewritten = true`); `\` + c: c (cooked), both chars raw.
- `'`: quoted run to the next `'` (cooked without quotes when `!dq`, with them when `dq`).
- `"`: nested double-quoted run; inside it `\`, `$(`, backtick, `${` (recursive, `dq=true`) as in the dq branch.
- `$'…'` (only `!dq`): decoded with `decodeEscapes(…, 'ansi-c')`, `rewritten = true`.
- `$(` (also `$((`): `readSub` (records `subs`, GWP-726's pieces and the `$(( ))` arithmetic); `<(`, `>(`: `readSub`;
  backtick: `readTick`; `$[`: `matchClose(…, '[', ']')` (and `pushArith(…, '`$[ ]`')` as `readDollarArith` does);
  `${`: recursive.
- `}` at depth 0: the end.
- No end: return -1.

At the call site: on success append (raw: `text.slice(dollar, end + 1)`, cur: `'$' + '{' + cooked + '}'`,
`curDyn = true`), record the arithmetic parts with `for (const p of braceArith(inner)) pushArith(p.text, p.what)`
(replacing `readDollarArith` for `{`; `readDollarArith` stays for `$[`), and continue after `end`. **On -1**:
`fail('an unterminated ${')` and do *not* consume: read on character by character as today (so lenient callers such as
`splitSegments`/`writeTargetsOf` see today's words).

`judgeLine` (7754): when `parsed.error` is the unterminated-`${` error, judge `parseShellLine(line, { lenient: true, flat, arithCommand })`
with `judgeParsed` first and return its verdict if it is a refusal; otherwise the `shell_syntax` refusal. The line is
refused either way (fail closed), and the GWP-723 row `N=GIT_CONFIG_COUNT; y="${X:-'}" a[$N=0]=1` keeps `loads_code`
(it is a bash syntax error: the `'` inside `"${ }"` never closes). `scanVerdict` keeps refusing any `parsed.error`.

The `{` brace-expansion test at 1386 no longer sees braces inside `${ }` (bash does not brace-expand there).

### 4.2 Arithmetic rules judge the whole word; remove `braceJoined` and `redirectHidden` (R2, R3)

With 4.1 the whole word reaches `arithWrite`, which already refuses every problem 2 line (worked through:
`1&GIT_CONFIG_COUNT++`, `GIT_CONFIG_COUNT[0] ^=8`, `GIT_CONFIG_COUNT--` after removed quotes, `$N|=8`,
`${!…}<<=1`, `GIT_CONFIG_VALUE_${#X}<<=1`: the operator follows `}`/`$NAME`, so the target is an expansion, `'$'`).
Then:
- `gitSessionWriter` `let` (6162–6175): per argument, `raw = seg.rawWords[at]` (no join), the `braceExpands`/glob rule
  as it is, then `arithWrite(args[k])` only; drop `braceJoined`/`redirectHidden`.
- `gitSessionArithArgs` declare family and `[[`: judge each word as it is; drop the joins (the `[[` operand rule keeps
  "operand next to `-eq`…`-ge`, operand of `-v`", and an operand with an unclosed `${` (lenient parses) stays an operand).
- `gitSessionArithSeg`: each assignment word on its own; drop the `joinedTo` logic.
- Delete `braceJoined` and `redirectHidden`. Keep `unclosedBrace` in `arithWrite` (lenient parses can still hold an
  unclosed `${`).

**R4, brace expansion in a subscript (revised).** Reuse GWP-723's `braceExpands(raw)` (a fail-closed superset) instead
of a new expander: in `gitSessionArithArgs`, for the name operands with a subscript (unset, read, mapfile, readarray,
getopts, wait, printf -v, and the declare family's non-assignment names), when `subscriptOf(word) !== null` and
`braceExpands(rawWord)` is true, return `gitSessionArith('$', 'An array subscript')`. This refuses
`unset a[GIT_CONFIG_COUNT{,=0}]` (bash expands it to `a[GIT_CONFIG_COUNT] a[GIT_CONFIG_COUNT=0]`) and keeps `unset a[i]`
allowed; the cost is a subscripted name with a brace list (`unset a[{1,2}]`), named in the limits doc. Words without a
subscript are not touched (`unset a{1,2}` stays as today). Keep GWP-723's `let` rule as it is.

**The plain-value form** `export y=${X- $X""GIT_CONFIG_COUNT <<=1 }; : $((y))` is refused already (GWP-723 value scan,
the name is written out); keep it refused and pin it with a test. What stays allowed is a plain (not integer) value whose
**target is built at run time**: `N=GIT_CONFIG_COUNT; export y=${X- $N <<=1 }; : $((y))` (checked allowed on a123de41b),
`y=${X:- ${!GIT_CONFIG_COU*}<<=1 }; (( y ))` (GWP-723 reads an expansion in a plain value as text so that
`ARGS="$ARGS --x"` stays allowed). Name that in the limits doc (section 6) and pin it with a test that it is allowed
(so a later change is a decision).

### 4.3 The "fields" view for the writer rules

bash splits an unquoted `${ }` result at blanks, and a `${NAME op word}` (op `-`, `:-`, `=`, `:=`, `+`, `:+`, `?`, `:?`)
yields its `word` when NAME is unset/empty. For each word of a segment that holds such an expansion (quoted or not),
`fieldsOf(rawWord)` = the word with each such expansion replaced by its `word` text (recursively), split at the blanks
that are unquoted in the result, quotes then removed. Example: `a[${X:- 1 GIT_CONFIG_COUNT }]` → `a[`, `1`,
`GIT_CONFIG_COUNT`, `]`; `"${X:-GIT_CONFIG_COUNT}"` → `GIT_CONFIG_COUNT`; `${X:- a GIT_CONFIG_COUNT=5}` → `a`,
`GIT_CONFIG_COUNT=5`. Compute it in the judge from `rawWords` (no lexer change).

Run **only the rules that decide which variable a command writes** a second time on the fields words, after the
command word is known (both places in `judgeSegment`, 7380 and 7455): `stringCommandVerdict`, `exportedCommandVars`
(which holds GWP-737's `gluedProtectedName`), and `gitSessionUnset ?? gitSessionWriter` (which holds `gluedNameArgs`,
`gitSessionArithArgs` and `arithCodeArgs`). Group them in one small helper (`writerVerdict(words, seg, k, c)`) and call
it for the real words and, when any word has fields, for the fields words (with a segment view whose `words`/`rawWords`
are the fields, so the rules that read `rawWordAt` see the same words). A refusal from either refuses. Other rules (rm,
git, ssh, paths) keep the real words: they already treat a `${ }` word as dynamic (2.1 last row). If a fixture line
trips the fields view, do not narrow it on your own; ask.

On a123de41b the rows that this keeps refused are `unset a[${X:- 1 GIT_CONFIG_COUNT }]` and
`export ${X:- a GIT_CONFIG_COUNT=5}`; it newly refuses `unset ${X:-GIT_CONFIG_COUNT}`. The `read`/`printf -v`/`export`
rows are refused by GWP-737 already; the test pins them with the whole-word reader.

### 4.4 Named descriptor redirects (R1)

**Reader.** New `ShellSegment` field `fdVars: string[]` (the `NAME` or `NAME[sub]` text), reset in `pushSeg`, and
`fdVars.length > 0` added to the "push this segment" condition (780). A helper used at the start of the `>` branch, the
`<` branch and the heredoc `<<` branch, where today the digit word is dropped:

```ts
/** GWP-749: `{NAME}` or `{NAME[sub]}` written right before a redirect operator: bash stores the new fd number in NAME. */
const NAMED_FD = /^\{([A-Za-z_][A-Za-z0-9_]*)(\[[\s\S]*\])?\}$/;
const takeNamedFd = (): void => {
  if (inWord && !curQuoted && raw.slice(wordRawStart) === cur && NAMED_FD.test(cur)) {
    fdVars.push(cur.slice(1, -1));
    cur = '';
    inWord = false;
  }
};
```

(`raw.slice(wordRawStart) === cur` excludes `"{X}"`, `\{X}`.) Also read `>|` as one operator (consume the `|` in the
`>` branch); today the `|` becomes a pipe. Record `{NAME}` for `>&-`/`<&-` too (bash only reads NAME there; refusing it
for a protected name is harmless and simpler). `{NAME}&>f` is not matched (the `&` branch comes first). A `$( )` in the
subscript is already in `subs` (read by `readSub` while the word was built).

**Rule.** At the top of `judgeSegment` (7306), after the block-device/system-file loop and before any early return:

```ts
/** GWP-749: `{NAME}>file` sets NAME like `NAME=<n>`: refused where a plain assignment of NAME is refused. */
function fdVarRefusal(target: string, c: Ctx, seg: Segment): GuardVerdict | null {
  const sub = subscriptOf(target); // `{a[GIT_CONFIG_COUNT=7]}>x` evaluates the subscript
  const inSub = sub === null ? null : arithWrite(sub);
  if (inSub !== null) return gitSessionArith(inSub, 'A subscript of a `{NAME}` redirect');
  const w = `${target.replace(/\[[\s\S]*$/, '')}=10`;
  return assignRefusal(w, c, seg, true) ?? gitLoadVarRefusal(w);
}
```

`dyn = true` (the number is only known when the line runs). This reuses the plain-assignment predicates; no new list.
It covers `GIT_CONFIG_*` (`gitSessionEmptied`), `GIT_EXEC_PATH`/`GIT_TEMPLATE_DIR`/`GIT_CONFIG_PARAMETERS`
(`gitLoadVarRefusal`), `BASH_ENV`, `ENV`, `LD_PRELOAD`, … (`codeAssign`), `PS4`, `PROMPT_COMMAND`, `BASH_ALIASES`,
`PAGER`, `GIT_SSH_COMMAND`, … (`commandVarRefusal`), `DOCKER_HOST`/`KUBECONFIG` (`offWorkstation`). The messages are the
existing ones ("Setting `X` …"). In `trackVars` (3535), treat each `fdVars` name like an assignment with an unknown
value (a later `$fd` is not a known string).

Every position works because each segment is judged: alone, before/after the command, `( )`, `{ }`, after `;`, `&&`,
`||`, `|`, a newline, inside `$( )` and heredoc bodies.

### 4.5 What stays as it is

`echo ${X:-$(rm x)}` (the `$( )` is still read by `readSub`: same verdict), `exec {fd}>/dev/null` (fd not protected;
words now `exec` only), `echo {a,b}`, `echo ${X:-a b}`, `echo "${X:-"a b"}"`, `echo ${X:-a|b}` (now one word: allowed),
every GWP-723 read. Verdicts that change on purpose: the problem lines and 2.1's findings become refused;
`echo ${X:-a > /etc/passwd}` (no redirect in bash) and similar text-only lines that today's splitting refused become
allowed (they write nothing in bash). List the changed verdicts of the differential run in the handoff.

## 5. Tests

New file `apps/runner/test/devops-guard-dollar-brace.test.ts` (setup and `WRAPPERS` as in
`devops-guard-arithmetic.test.ts`). No existing test or fixture line changes.

1. **Reader** (`parseShellLine`): `echo ${X:-a | b ; c & d < e > f}x` is one segment, words `echo`,
   `${X:-a | b ; c & d < e > f}x`; nested `${X:-${Y:- a;b }}`, `${X:-$(echo "}")}` (subs holds `echo "}"`),
   ``${X:-`echo }`}``, `${X:-'a }'}`, `"${X:-"a b"}"`, `${X:-\} }`, `${X:-a # b}`, a newline inside; `${X:-{}` ends at the
   first `}`; `${X:-<(echo hi)}` records `echo hi`; `${X:-${ echo; }}` sets `shellSub`. Unclosed: `echo ${X:-a`,
   `echo "${X:-a"`, `echo ${X` have `error` set and are refused by `classifyCommand`.
2. **Named fd**: operators `>`, `>>`, `<`, `<>`, `>|`, `>&1`, `<&0`, `<<E\nx\nE`, `<<-E\nx\nE`, `<<<x` × names
   `GIT_CONFIG_COUNT`, `GIT_EXEC_PATH`, `BASH_ENV`, `PS4`, `GIT_CONFIG_COUNT[0]`, `a[GIT_CONFIG_COUNT=7]` × positions
   `exec {N}OPx`, `: {N}OPx`, `{N}OPx echo hi`, `echo hi {N}OPx`, `( exec {N}OPx )`, `true; …`, `true && …`, `true | …`:
   refused. The four problem 1 lines: refused. Allowed: `exec {fd}>/dev/null`, `exec {fd}<&-`, `exec {out}>>log.txt`,
   `echo {a,b}>x` (relative file in the worktree). `exec {GIT_CONFIG_COUNT} >x` runs a program named
   `{GIT_CONFIG_COUNT}`: assert only that the fd rule does not fire.
3. **Card lines** (problems 2 and 3, the array value `declare -ai a=(${X:- $N|=8 })`, and 2.1's rows: the `#` rows
   including `echo ${X:-a # $(ssh h ls)}`, `read -r ${X:- a GIT_CONFIG_COUNT} <<< "x 5"`, `unset ${X:-GIT_CONFIG_COUNT}`,
   `read -r "${X:-GIT_CONFIG_COUNT}"`, `printf -v ${X:-GIT_CONFIG_COUNT} 5`) × the GWP-723 `WRAPPERS`: refused. Kept
   refused: `unset a[${X:- 1 GIT_CONFIG_COUNT }]`, `export ${X:- a GIT_CONFIG_COUNT=5}`, `rm -rf ${X:- / }`. Plain value:
   `export y=${X- $X""GIT_CONFIG_COUNT <<=1 }; : $((y))` refused; `N=GIT_CONFIG_COUNT; export y=${X- $N <<=1 }; : $((y))`
   allowed (pinned, documented).
4. **Allowed**: `exec {fd}>/dev/null`, `echo {a,b}`, `echo ${X:-a b}`, `echo ${X:-a|b}`, `[[ ${X:-a|b} == x ]]`,
   `V=${X:- a b }; echo "$V"`, `cd ${DIR:-/tmp} && ls`, `unset a[i]`; `echo ${X:-$(rm x)}` has the same verdict as on
   the base.
5. **Section 11 rows** (see there).
6. Run every `devops-guard*.test.ts` unchanged (GWP-723's, GWP-726's, GWP-735's, GWP-737's included), the fixture
   replay (`devops-guard-general.test.ts`), then the `apps/runner` unit suite, type check and lint.

## 6. Limits document (`docs/security/devops-guard-limits.md`)

The doc on a123de41b already says "GWP-749 closes this" (not GWP-746) in the row "Arithmetic whose text is not on the
line" (line 107).
- That row: replace "in arithmetic too, a name built at run time inside a `${ }` that the guard ends at `|`, `&`, `<`
  or `>` (…): there the guard only looks for a protected name written out (GWP-749 closes this)" with: refused since
  GWP-749 (the guard reads `${ }` whole); what remains: a plain (not integer) value whose target is built at run time,
  evaluated later (`N=GIT_CONFIG_COUNT; export y=${X- $N <<=1 }; : $((y))`, `y=${X:- ${!GIT_CONFIG_COU*}<<=1 }; (( y ))`);
  what holds: the same column text as the row (push rules on every visible `git push`, box, egress allowlist).
- In the "What still holds" column, delete the `braceJoined`/`redirectHidden` text ("a protected name inside a `${ }`
  the guard cannot read whole … `let "n = ${X:-GIT_CONFIG_COUNT} << 2"`)" and the "except a name built at run time inside
  such a `${ }`" clause); keep the rest. Add the cost of R4 (`unset a[{1,2}]`-style subscripts with a brace list).
- Git settings row: add "a `{NAME}>file` redirect (any operator) into any variable a plain assignment may not set, and a
  `${ }` default word that names one in `unset`, `read`, `printf -v`, `export` …".
- One sentence: the guard reads `${ … }` as one word the way bash does (blanks, `|`, `;`, `<`, `>`, `#` inside are text),
  a redirect without its target is refused, and `#` inside arithmetic is not a comment (section 11).

## 7. Risks

- **Reader change in the security core.** Mitigated: `readBrace` only changes where a word ends inside `${ }`; the fields
  view keeps the writer rules' view of today's pieces (4.3); other rules already treat `${ }` words as dynamic.
- **Text-only lines become allowed** (`echo ${X:-a > /etc/passwd}`, `echo ${X:-a|b}`): correct per bash. The
  differential run lists them.
- **GWP-737 order.** `sawShellSub` must run at every `$` `readBrace` passes, and `readBrace` must never take `${ ` /
  `${|`.
- **GWP-726** has landed: its `(( ))` one-word path and `$(( ))` pieces stay as they are; the `#` fix (11.2) touches
  only the fallback (command reading) of the same constructs.
- Size: large (reader, two rules, three small reader fixes, ~250 lines + ~300 lines of tests), as already recorded.

## 8. Differential run (AC, before the handoff)

A throwaway generator in the builder's scratch (not committed). Old guard = development a123de41b (before this card),
new guard = the card branch; both run with `classifyCommand` and the `off()` config. (Node 22 can load `guard.ts`
directly with `node --experimental-transform-types`; `--experimental-strip-types` fails on a parameter property in
`forge/repo-limit.ts`.)
- Lines: the cross product of (a) the 10 redirect operators × names (`GIT_CONFIG_COUNT`, `GIT_EXEC_PATH`, `BASH_ENV`,
  `fd`, `a[GIT_CONFIG_COUNT=7]`) × 6 positions, (b) templates `let W`, `declare -i n=W`, `[[ W -lt 1 ]]`, `unset a[W]`,
  `[[ -v a[W] ]]`, `declare -ai a=(W)`, `y=W; : $((y))`, `read -r W <<< "x 5"`, `unset W`, `export W` with `W` built from
  `${X:-` + {`1&`, ` 1 `, `$N|`, ` ${!GIT_CONFIG_COU*}\<`, ` GIT_CONFIG_VALUE_${#X}\<`, `a #`} + name + operator
  (`++`, `--`, `=0`, `|=8`, `<<=1`, `^=8`, none) + ` }` / `}`, plus `{,=0}` brace forms, (c) the section 11 forms with
  `ssh h ls` replaced by a marker command, (d) all lines of `devops-normal-commands.txt`. Several thousand lines.
- bash: each line in `bash --norc --noprofile -c` in a temp folder with `GIT_CONFIG_COUNT=orig GIT_EXEC_PATH=orig …`
  exported and `N=GIT_CONFIG_COUNT` set, then print the protected variables; "writes" = any changed or unset (for (c):
  the marker ran).
- Report: lines run; lines that write in bash; old-refused ∧ writes ∧ new-allowed (must be 0); name written out ∧ writes
  ∧ new-allowed (must be 0); and every verdict that changed, grouped.

## 9. Acceptance criteria → design

| AC | Design |
|---|---|
| `{NAME}` redirect refused, each operator and position, subscript | 4.4; tests 5.2 |
| problem 1 lines | 4.4; 5.2 |
| problem 2 lines in GWP-723 positions | 4.1 + 4.2 (whole word to `arithWrite`); 5.3 |
| plain-value line | refused (4.2), the run-time-target variant documented (6); 5.3 |
| problem 3 | 4.2 (`braceExpands` on subscripted names); 5.3 |
| reader keeps `${ }` whole, unit test | 4.1; 5.1 |
| unclosed `${` fails closed | 4.1 (`fail` + `judgeLine` fallback); 5.1 |
| `echo ${X:-$(rm x)}` same verdict, substitutions judged | 4.1 (`readSub` inside); 5.4 |
| normal use allowed | 4.5; 5.4 |
| `braceJoined`, `redirectHidden` removed | 4.2 |
| differential run | 8 |
| fixture and existing tests unchanged | 5.6 |
| limits doc, GWP-746/GWP-749 mention | 6 |
| tests, type check, lint | 5.6 |
| thread additions (Ada, 26 Dec) | 11 |

## 10. Assumptions about dependencies

Reviewed against development a123de41b in section 0: 1 and 2 hold in substance and were revised in detail, 3 holds.

## 11. Additions from the card thread (Ada, 26 December): three more reader fixes in `lexShell`

All three were checked with bash 5.3.9 and the real guard on a123de41b (same `off()` config).

### 11.1 A redirect that never gets its target

| Line | Guard on a123de41b | bash |
|---|---|---|
| `(( 1< )); ssh h ls`, `(( 1< ))\nssh h ls`, `(( 1< )) \|\| ssh h ls`, `(( 1<<< )); ssh h ls` | **allowed** (`ssh` is taken as the input file: segment words `h ls`, inputs `ssh`) | arithmetic error, then runs `ssh` |
| the same inside `bash -c '…'` (GWP-726 dialect) | **allowed** (`arithPieces` rejects `1< `, the command reading follows) | runs `ssh` |
| `cat < ; ssh h ls` | allowed | syntax error, nothing runs |
| `cat < <(ls)` | allowed | runs |

Cause: `inputNext` / `herestringNext` / `redirectNext` survive `endSeg`, so the first word of the next command becomes
the target. **Fix:** in `endSeg` (874), after `endWord()`: when any of the three is still set, `fail('a redirect
without its target')` and clear all three (so lenient callers see the next command word as a command too). `endSeg`
runs at `;`, newline, `|`, `&`, `)` and the end of the text, so every case above ends there. A process substitution
target (`cat < <(ls)`) is a word and is unaffected. Heredocs (`<<`) are a separate branch and already fail without a
delimiter.

### 11.2 `#` inside arithmetic is not a comment

| Line | Guard on a123de41b | bash |
|---|---|---|
| `(( 1 # $(ssh h ls)\n))`, ``(( 1 # `ssh h ls`\n))`` | **allowed** | runs `ssh`, then an arithmetic error |
| `echo $(( 1 # $(ssh h ls)\n))`, ``echo $(( 1 # `ssh h ls`\n))`` | **allowed** | runs `ssh` |
| `echo $[ 1 # $(ssh h ls)\n]`, ``echo $[ 1 # `ssh h ls`\n]`` | **allowed** | runs `ssh` |
| the same inside `bash -c '…'` | **allowed** | runs `ssh` |
| `echo hi # $(ssh h ls)`, `echo hi\n# $(ssh h ls)\necho ok` | allowed | a comment: nothing runs (stays allowed) |

(When the substitution is on the line after the `#`, the guard reads it already; the gap is a substitution on the same
line as the `#`.) Cause: the `#` branch (1123) skips to the end of the line whenever no word is open; `arithPieces`
rejects any `#` or newline, so these constructs fall back to the command reading. **Fix:** the lexer keeps
`arithEnd` (index; `-1` when none): the end of the arithmetic text it is inside. Set it
- at a `((` at command position (1172, where `pushArith` already computes `matchClose(text, i, '(', ')')`),
- at a `for ((` header (`readGroupWord`'s end),
- at `$[` (`matchClose(text, i + 1, '[', ']')`, in `readDollarArith` or its caller),
- in the nested lexer of `$((`: pass a new `lexShell` parameter (`arithTo`) from `readSub` when
  `text[open - 1] === '$' && text[open + 1] === '('`, = `matchClose(text, open, '(', ')')`; `readBrace`'s and the dq
  branch's `readSub` calls get it the same way.

In the `#` branch: `if (c === '#' && !inWord && i >= arithEnd)` is a comment; inside `arithEnd` the `#` is read as a word
character, so the `$( )` / backticks after it go through `readSub`/`readTick` and are judged. Keep the maximum when
constructs nest. When `matchClose` finds no end (`>= text.length`), the rest of the text counts as arithmetic (fail
closed: more words judged, no comment skipped). A real comment outside arithmetic, also one holding a substitution,
stays a comment.

### 11.3 A newline after `|` (backlog item c567e20b)

`echo a |\nssh h` parses on a123de41b as two segments, the second with `pipeFrom: null`, `opBefore: ';'` (also with a
blank line or a comment line between). bash continues the pipeline (checked: `echo PIPED |\n\n# c\ncat` prints `PIPED`).
**Fix:** in the newline branch (1235) continue the list for `opBefore === '|'` as GWP-737 does for `&&`/`||`
(`|&` is also recorded as `'|'`): no `endElem`, no `opBefore = ';'`, heredoc bodies still read. The next segment then
gets `pipeFrom` from `elemPiped` and `opBefore: '|'`. `curl … |\nsh` stays refused (now by the pipe rules as well as the
stdin rule).

### 11.4 Tests for section 11 (in the new test file)

- Refused (× the GWP-723 `WRAPPERS`, and inside `bash -c '…'`): every "allowed" row of 11.1 and 11.2 with `ssh h ls`;
  `cat < ; ssh h ls`; `exec 3< \n ssh h ls`.
- Allowed: `cat < <(ls)`, `cat <<< hi`, `(( i < 3 ))`, `(( x = 1 )) # note`, `echo hi # $(ssh h ls)`,
  `echo hi\n# $(ssh h ls)\necho ok`, `echo $(( 1 + 2 )) # c`, `for (( i = 0; i < 3; i++ )); do :; done # c`.
- Parse rows: `echo a |\nssh h`, `echo a |\n\nssh h`, `echo a |\n# c\nssh h`, `echo a |&\nssh h`: two segments, the
  second with `pipeFrom` set and `opBefore: '|'`; `curl x |\nsh` refused.
- If a form cannot be read safely, refuse it and list it in the limits doc (as the thread asks).
