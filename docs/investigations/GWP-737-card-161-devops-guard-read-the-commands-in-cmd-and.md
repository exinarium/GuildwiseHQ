# GWP-737: DevOps guard: `${ cmd; }` / `${| cmd; }`, and protected names glued to an expansion

Design report. Repository GuildwiseHQ, `apps/runner` (`src/devops/guard.ts`, tests in
`apps/runner/test/devops-guard.test.ts`) and `docs/security/devops-guard-limits.md`.

Sources: the card, the code on `development` at `da9ab6daa` (GWP-723, GWP-726, GWP-732 and GWP-735 have landed), a
note on the card from the GWP-735 differential run, and experiments with GNU bash 5.3.9 (the devbox version). Every
result row in section 2 was run (`bash --norc --noprofile -c`, a function `HIT` that writes a marker to stderr).

**Revision (assumption review after GWP-735 landed).** The five assumptions about the dependencies hold (section 8).
Reading the landed code changed four things in the design:

1. The lexer's failure path is a string (`fail(what)` sets `error`), it does not throw, and in lenient mode it records
   nothing. Heredoc bodies are judged leniently (`judgeLine(h.body, here, true)`), so a refusal through `fail` would
   miss `${ ssh h; }` in a heredoc body, and throwing would crash `splitSegments`/`substitutions`. R1 now uses a field
   of its own on the parse result that is set in every mode (4.1).
2. GWP-735 already reads the form in raw arithmetic text and in subscripts: `substitutionAt` recognises `${` followed by
   a blank, newline or `|`, and both `quotedSubstitution` and `subscriptRunsCode` use it. The planned regex edits there
   are dropped; the form is recognised by one shared helper (as the card thread asks), which `substitutionAt` calls.
3. An existing GWP-735 test needs its own message for `echo "${s:0:'a[${ id; }]'}"`, where the double-quote branch of
   the lexer also sees the opener. The new refusal therefore comes **after** the existing verdicts (an existing refusal
   wins), not before them.
4. The card thread adds one shape to this card: `[[ x &&` + newline + `1 -eq 'a[${ id; }]' ]]` is allowed because the
   newline overwrites `opBefore`, so GWP-735's `testPartArith` never reads the operand. It is allowed with `$( )` and
   backticks too (`id` as the command). Fixed in 4.1b.

Two test rows changed: a quoted heredoc body is judged as command lines by the guard today (`cat <<'E'` + `ssh h` is
refused), so `cat <<'E'` + `${ ssh h; }` is refused today and stays refused (it was listed as "allowed"). And `env
GIT_CONFIG_COUNT${X}=5 git status` is already refused (`command_unknown`): it needs a test, not code.

## 1. The question

1. bash 5.3 runs the command inside `${ cmd; }` (blank, tab or newline after the brace) and `${| cmd; }` in the current
   shell. The guard's lexer reads `${` followed by a blank as plain word text, so `echo ${ ssh h ls; }` reaches the
   guard as `echo` with data words and is allowed. `echo ${| ssh h ls; }` and `x=${ ssh h ls; }` are refused only by
   accident (the `|` is read as a pipe and the blank ends the assignment word, so `ssh` is read as a command).
2. The plain-assignment rule (GWP-692, `gitLoadVarRefusal`) matches `NAME=` only at the start of a word. An argument
   of `export`/`declare`/`typeset`/`local`/`readonly` whose name is put together with an expansion is not seen:
   ``export y= GIT_CONFIG_COUNT`:`=5`` and `declare GIT_CONFIG_COUNT${X}"="6` set the variable.

## 2. Findings

### 2.1 `${ cmd; }` and `${| cmd; }` (bash 5.3.9)

| Line | Runs `HIT` |
|---|---|
| `echo ${ HIT; }`, `echo ${<TAB>HIT; }`, `echo ${<NL>HIT<NL>}`, `echo ${\|HIT; }`, `echo ${\| HIT; }` | yes |
| `echo "${ HIT; }"`, `echo "${\|HIT; }"`, `x=${ HIT; }`, `x="${\| HIT; }"` | yes |
| `( echo ${ HIT; } )`, `true; echo ${ HIT; }`, `true && echo ${ HIT; }`, `bash -c 'echo ${ HIT; }'`, `eval 'echo ${ HIT; }'`, `f() { echo ${ HIT; }; }; f` | yes |
| nested: `echo $(echo ${ HIT; })`, `echo ${ echo $(HIT); }`, `echo ${ echo ${ HIT; }; }` | yes |
| in a `${ }` word: `echo ${X:-${ HIT; }}`, `echo "${X:-${ HIT; }}"` | yes |
| other places: `case ${ HIT; } in *) ;; esac`, `for i in ${ HIT; }; do :; done`, `echo > ${ HIT; }`, `[[ ${ HIT; } == x ]]`, `cat <<E` body `${ HIT; }` | yes |
| arithmetic, live: `echo $(( ${ HIT; } + 1 ))`, `echo $[ ${ HIT; } ]` | yes |
| arithmetic text in single quotes: `(( '${ HIT; }' + 1 ))`, `echo ${s:'${ HIT; }'}`, `a['${ HIT; }']=1`, `let 'a[${ HIT; }]'` | yes (already refused by GWP-735) |
| backticks: ``echo `echo \${ HIT; }` `` (the backslash goes before the inner text is read) | yes |
| line continuation: `echo $\`+NL+`{ HIT; }`, `echo ${\`+NL+` HIT; }` | yes |
| close: `echo ${ HIT;}`, `echo ${ HIT & }`, `echo ${ if true; then HIT; fi }`, `echo ${ { HIT; } }`, `echo ${ (HIT) }`, `echo ${ #c }`+NL+`HIT; }` | yes |
| **the closing `}` is only a reserved word**: `echo "${ echo }; HIT; }"` (the first `}` is an argument of `echo`) | **yes** |
| `echo ${ HIT }` (no `;`: the substitution never closes) | no (syntax error) |
| data: `echo '${ HIT; }'`, `echo "\${ HIT; }"`, `echo $\{ HIT; }`, `cat <<'E'` body `${ HIT; }` | no |
| not this form: `${(HIT)}`, `${;HIT; }`, `${{ HIT; }`, `${HIT; }`, `${<CR> HIT; }`, `${<VT> HIT; }`, `${<FF> HIT; }` | no ("bad substitution") |

The opener is exactly `${` followed by space, tab, newline or `|` (line continuations `\`+newline are removed first).
The end is a `}` **in command position**, not the first `}`.

### 2.2 Protected name glued to an expansion (bash 5.3.9)

Each line ran with `GIT_CONFIG_COUNT` unset; "sets" means bash ended with `GIT_CONFIG_COUNT=5` (or `6`).

| Line | Result |
|---|---|
| ``export y= GIT_CONFIG_COUNT`:`=5``, `declare GIT_CONFIG_COUNT${X}"="6`, `export ${X}GIT_CONFIG_COUNT=5`, `export "${X}GIT_CONFIG_COUNT=5"`, `export GIT_CONFIG_COUNT$X=5`, `export GIT_CONFIG_COUNT$(:)=5`, `export GIT_CONF${X}IG_COUNT=5` | sets |
| `export GIT_CONFIG_COUNT${ :; }=5`, `export GIT_CONFIG_COUNT${\|:; }=5` | sets |
| the `=` from an expansion: `E==; export GIT_CONFIG_COUNT${E}5`, `export GIT_CONFIG_COUNT${X:-=}5`, `E==; export GIT_CONFIG_COUNT"$E"5` | sets |
| the `=` quoted or encoded, no expansion: `export GIT_CONFIG_COUNT"="5`, `\=`, `$'\x3d'`, `export "GIT_CONFIG_COUNT"=5` | sets (already refused by the guard, see 2.3) |
| brace expansion: `export GIT_CONFIG_COUNT{,}=5`, `export {GIT_CONFIG_COUNT,y}=5`, `export GIT_CONFIG_COU{N,}T=5`, `export {x=1,GIT_CONFIG_COUNT=5}` | sets |
| pathname expansion (a file `GIT_CONFIG_COUNT=5` exists): `export GIT_CONFIG_COUN?=5`, `export GIT_CONFIG_COUNT*` | sets |
| every builtin of the family: `declare -x`, `declare -g`, `declare -a`, `declare -i`, `typeset`, `readonly`, `local` (in a function), `export --`, `export -n y …`, `…+=5`; and `command export`, `builtin export`, `eval export` | sets |
| word splitting of a non-assignment word: `S=' '; export ${Y}a=1${S}GIT_CONFIG_COUNT=5`, `S=' '; export "a"=1${S}GIT_CONFIG_COUNT=5`, `X='a '; export ${X}GIT_CONFIG_COUNT=5` | sets |
| an assignment word is not split: `S=' '; export a=1${S}GIT_CONFIG_COUNT=5`, `export y=${X}GIT_CONFIG_COUNT=5` | does not set |
| other writers: `printf -v GIT_CONFIG_COUNT${X} 5`, `read GIT_CONFIG_COUNT${X} <<< 5`, `declare -n r=GIT_CONFIG_COUNT${X}; r=5` | change the exported value |
| `GIT_CONFIG_COUNT${X}=5` at command position | no (run as a command name) |

Rules from bash's grammar:

- A word whose text **as written** starts with a literal name and `=` (`NAME=`, `NAME+=`, `NAME[sub]=`, no quote, `$`
  or backslash before the `=`) is an assignment word: its name is literal and its value is not split.
- Any other argument is expanded fully (brace, parameter and command expansion, word splitting of unquoted expansions,
  pathname expansion, quote removal) and each resulting word is split at its first `=`. A protected name can start at
  the start of the word or wherever an expansion can split it, and end at a literal `=` or wherever an expansion can
  supply the `=`.
- Note `export "a"=1${S}GIT_CONFIG_COUNT=5`: its quote-removed text `a=1${S}…` looks like an assignment, but as written
  it is not one (the name is quoted), so bash splits it. The check must decide on the **raw** word.

### 2.3 The guard today (`classifyCommand` on `da9ab6daa`, run with `node --import tsx`)

| Line | Verdict today |
|---|---|
| `echo ${ ssh h ls; }`, `echo "${ ssh h ls; }"`, `echo ${ date; }`, `echo ${X:-${ ssh h; }}`, `echo $\`+NL+`{ ssh h; }` | allowed (**bug**) |
| `echo ${\| ssh h ls; }`, `x=${ ssh h ls; }` | refused, `off_workstation` (through `ssh`) |
| `cat <<E` body `${ ssh h; }`; `cat <<'E'` body `${ ssh h; }` (also `ssh h`, `$(ssh h)` in a quoted body) | refused (`command_unknown` / `off_workstation`): every heredoc body is judged as command lines |
| `(( '${ id; }' + 1 ))`, `let 'a[${ id; }]'`, `[[ x && 1 -eq 'a[${ id; }]' ]]`, `echo "${s:0:'a[${ id; }]'}"` | refused, `loads_code` (GWP-735, "arithmetic text") |
| `[[ x &&`+NL+` 1 -eq 'a[${ id; }]' ]]`, the same with `$(id)`, with backticks, after `\|\|`, with blank lines and a comment between | allowed (**bug**, card thread) |
| ``export y= GIT_CONFIG_COUNT`:`=5``, `declare GIT_CONFIG_COUNT${X}"="6`, `f() { local GIT_CONFIG_COUNT${X}=5; }`, `export GIT_EXEC_PATH${X}=/tmp/x`, `export {x=1,GIT_CONFIG_COUNT=5}` | allowed (**bug**) |
| `printf -v GIT_CONFIG_COUNT${X} 5`, `read GIT_CONFIG_COUNT${X} <<< 5` | allowed (**bug**, same rule) |
| `export GIT_CONFIG_COUNT"="5`, `export GIT_CONFIG_COUNT\=5`, `export $'GIT_CONFIG_COUNT\x3d5'`, `export "GIT_CONFIG_COUNT"=5` | refused, `loads_code` (the cooked word is an assignment) |
| `env GIT_CONFIG_COUNT${X}=5 git status` | refused, `command_unknown` |
| `export A=$B`, `export "$NAME=1"`, `export ${APP}_DIR=x` | allowed |

## 3. Options

### 3.1 `${ cmd; }` / `${| cmd; }`

| | A. Read the inner text as a command line (record in `seg.subs`) | B. Refuse the form wherever `$(` is recognised (recommended) |
|---|---|---|
| Harmless use | `echo ${ date; }` allowed | refused, the reason names the form and says to use `$( )` |
| Finding the end | needs bash's rule: the closing `}` must be in command position. A reader that stops at the first `}` misses `echo "${ echo }; HIT; }"`, and inside double quotes the rest is then read as data: **a miss** | not needed: the line is refused when the opener is seen |
| Code | lexer recursion with a new terminator, about 80-120 lines, easy to get subtly wrong | about 40 lines (helper, one field, four lexer places, verdict) |
| Differential (AC5) | missed = 0 only if the end rule matches bash exactly | missed = 0 by construction |
| Real need | none: `$( )` does the same, and bash before 5.3 rejects the form | – |

**B**: fail closed, smaller, cannot be fooled by the end rule. A can be added later if a real use appears.

### 3.2 Glued names

| | A. List every hole form next to the name in a regex | B. Read the argument as pieces (literal text and holes) and ask whether a protected name can come out (recommended) |
|---|---|---|
| Brace/pathname expansion, `=` from an expansion, splitting, middle splits | only what is listed | yes, by construction |
| `export "$NAME=1"` | allowed | allowed (no literal letters next to a hole) |
| Size | small, grows with every new form | about 100 lines (piece reader + window check + glob match) |

## 4. Design

All product code is in `apps/runner/src/devops/guard.ts`. No exported function signature changes. `ParsedShellLine`
gets one optional field.

### 4.1 R1: refuse `${ cmd; }` and `${| cmd; }` (option B)

**One shared helper** (put it next to `substitutionAt`, about line 3152, and make `substitutionAt` call it):

```ts
/**
 * GWP-737: bash 5.3's command substitution in the current shell opens at `i` (the `$`): `${` and a space, tab, newline or
 * `|` (`${ cmd; }`, `${| cmd; }`). Line continuations (`\` + newline) between the characters are skipped, as bash
 * removes them first. Null when no such form opens at `i`.
 */
function currentShellSubAt(t: string, i: number): '${ cmd; }' | '${| cmd; }' | null {
  if (t[i] !== '$') return null;
  let j = i + 1;
  const skip = () => {
    while (t[j] === '\\' && t[j + 1] === '\n') j += 2;
  };
  skip();
  if (t[j] !== '{') return null;
  j++;
  skip();
  const c = t[j];
  if (c === '|') return '${| cmd; }';
  return c === ' ' || c === '\t' || c === '\n' ? '${ cmd; }' : null;
}

const substitutionAt = (t: string, i: number): boolean =>
  t[i] === '`' || (t[i] === '$' && t[i + 1] === '(') || currentShellSubAt(t, i) !== null;
```

`substitutionAt` then also matches the continuation forms; that only adds matches to GWP-735's checks (fail closed).
`arithRunsCode` already removes `\`+newline first, so nothing else changes there.

**Record it in the parse result, in every mode.** In `lexShell` (line 576):

- `let shellSub: '${ cmd; }' | '${| cmd; }' | null = null;` and `const sawShellSub = (i: number) => { shellSub ??=
  currentShellSubAt(text, i); };`. It is set whether or not `lenient` is on (unlike `fail`). Do not stop reading: the
  rest of the line is lexed as today, so the existing rules still see what they see today.
- Return it from all three `return`s of `lexShell` (`shellSub` field) and from `parseShellLine`. Add
  `shellSub?: '${ cmd; }' | '${| cmd; }' | null` to `ParsedShellLine` (line 240) with a doc comment.
- `readSub` (line 871): after the nested `lexShell`, `shellSub ??= inner.shellSub ?? null` — in both branches (the
  `$(( ))` pieces branch drops `inner.error`, it must not drop this).
- Call `sawShellSub(i)` where `c === '$'` in each live place where the lexer recognises `$(`:
  1. the double-quote branch (line 994; `$` reaches the `else` at line 1012, or put it before the `$(` test);
  2. the bare branch (before the `$(` test at line 1107; `$` followed by `\`+newline reaches it too);
  3. `readGroupWord` (line 916: `a=( … )`, `for (( ))`, `[[ ( … ) ]]`), before its `$(` test, outside single quotes;
  4. the case-pattern reader (line 1021): where it calls `fail('a command substitution in a case pattern')`, also
     for the opener (live outside quotes and in double quotes).
- Covered without new code, because their text is judged again as a line by `judgeLine`: backtick texts (`readTick`,
  after the backslash unescape), heredoc bodies (judged leniently: the field is still set), the pieces of `$(( ))` and
  `(( ))` read as arithmetic (each judged as `: piece`), `bash -c`/`sh -c`/`eval`/`trap` strings, and every `subs`
  entry. `$[ ]`, `${X:-…}` words, redirect targets and here-strings are read character by character by the bare and
  double-quote branches.

**Verdict.** In `judgeLine` (line 7382), after `judgeParsed` and **only when it did not refuse**:

```ts
  const v = judgeParsed(line, parsed, c, lenient);
  if (v.decision === 'refused') return v;
  // GWP-737: the guard does not read the command inside `${ cmd; }` / `${| cmd; }`
  if (parsed.shellSub) return currentShellSubRefusal(parsed.shellSub);
  if (!parsed.wrapped || c.flatOnly) return v;
```

```ts
/** GWP-737: bash 5.3 runs the command inside `${ cmd; }` / `${| cmd; }`; the guard does not read it. */
const currentShellSubRefusal = (form: string): GuardVerdict =>
  loadsCode(
    `\`${form}\` (bash 5.3 command substitution in the current shell)`,
    'runs a command the DevOps guard does not read',
    'Use `$(cmd)` instead.',
  );
```

Adjust the wording to `loadsCode`'s shape so it reads as one sentence. It holds no text from the line.

Why after `judgeParsed`: existing tests pin their own rule and message for lines that also hold the opener
(`devops-guard-arith-code.test.ts`, for example `echo "${s:0:'a[${ id; }]'}"` must say "arithmetic text": the
double-quote branch sees the opener there). Existing refusals (`echo ${| ssh h ls; }` → `off_workstation`) keep
their rule. A line `judgeParsed` allows (or only asks for) is refused by the new check. A line with a lexer `error` is
refused as `shell_syntax` as today (also a refusal).

`scanVerdict` (line 8458): after the `parsed.error` check, `if (parsed.shellSub) return refuseScan('bash 5.3 \`${
cmd; }\` / \`${| cmd; }\` command substitution');`.

Other callers of `parseShellLine`/`splitSegments` (`writeTargetsOf`, box grants, `substitutions`) ignore the new field;
nothing they do changes.

**What stays as it is:** `${X}`, `${X:-default}`, `${#a}`, `${a[@]}`, `${s:o:l}`, `${!x}`, `"${{ secrets.X }}"`, and the
form in single quotes at top level, after a backslash (`\${ `, `$\{ `) or in a comment.

### 4.1b The `[[ ]]` operand after `&&`/`||` and a newline (card thread)

In the lexer's newline branch (line 1208) the operator in front of the next segment is overwritten with `;`. When the
newline comes right after `&&` or `||` (no segment pushed since, so `opBefore` still holds the operator), bash goes on
with the same list. Keep it:

```ts
    if (c === '\n') {
      endSeg();
      // GWP-737: a newline right after `&&` or `||` continues the list (also over blank lines and comments)
      if (opBefore === '&&' || opBefore === '||') {
        if (pending.length > 0) i = readBodies(i);
        continue;
      }
      endElem();
      …
```

`pushSeg` resets `opBefore` to null when it pushes a segment, so the operator survives only until the next segment, as
it should. `testPartArith` (line 6387) then reads the operand for all three substitution forms. The other reader of
`opBefore` is `trackVars` (line 3498): `true &&`+NL+`X=1` becomes a conditional assignment, which is what bash does
(fewer values assumed known: fail closed). A pipe followed by a newline also loses its `pipeFrom`, but `sh` there is
still refused by the stdin rule; it is not this card (backlog).

### 4.2 R2: protected name glued to an expansion (option B)

**The protected names.** The plain-assignment rule uses `GIT_LOAD_VARS` (line 5745: `GIT_CONFIG_PARAMETERS`,
`GIT_CONFIG_COUNT`, `GIT_CONFIG_KEY_\d+`, `GIT_CONFIG_VALUE_\d+`, `GIT_EXEC_PATH`, `GIT_TEMPLATE_DIR`);
`GIT_SESSION_VARS` (line 5795) is the subset the writers rule uses. Turn the list into one array of entries, build
`GIT_LOAD_VARS` (and `GIT_SESSION_VARS` from the subset) from it, and the globs from the same entries:

```ts
/** GWP-692/737: the names of the plain-assignment rule; `n` marks a numbered family (`GIT_CONFIG_KEY_<digits>`). */
const GIT_LOAD_NAMES: ReadonlyArray<{ stem: string; n?: true; session?: true }> = [
  { stem: 'GIT_CONFIG_PARAMETERS' },
  { stem: 'GIT_CONFIG_COUNT', session: true },
  { stem: 'GIT_CONFIG_KEY_', n: true, session: true },
  { stem: 'GIT_CONFIG_VALUE_', n: true, session: true },
  { stem: 'GIT_EXEC_PATH' },
  { stem: 'GIT_TEMPLATE_DIR' },
];
```

`GIT_LOAD_VARS`, `GIT_SESSION_VARS` (and `arithProtected`, `GIT_SESSION_DEFAULT` if convenient) must test exactly as
today: add a unit test over sample names (`GIT_CONFIG_KEY_0`, `GIT_CONFIG_KEY_12`, `GIT_CONFIG_KEY_`,
`GIT_CONFIG_KEY_x`, `GIT_CONFIG_COUNTX`, …). A numbered family becomes the stem then `{ digit }` `{ star: 'digit' }`
in the glob, never "any", or `"${prefix}_count=0"`-like names would meet it.

**Where.** `exportedCommandVars` (line 5775) is the only loop over declare-family arguments; both its callers
(`judgeSegment` lines 7017 and 7092) pass `offset`, and `command`/`builtin`/`eval` are unwrapped before it. Today it
skips every argument whose **cooked** text is not an assignment (`if (!isAssign(a)) continue;`). Change the loop:

```ts
  for (let i = 1; i < words.length; i++) {
    const a = words[i] as string;
    const raw = rawWordAt(seg, offset + i);
    if (isAssign(a)) {
      const r = commandVarRefusal(a, c, seg.dyn?.[offset + i] === true) ?? gitLoadVarRefusal(a);
      if (r) return r;
    }
    // GWP-737: a word that is not an assignment as written is expanded and split by bash first
    const g = gluedNameRefusal(baseName(words[0] ?? ''), raw, a, 'assign');
    if (g) return g;
  }
```

`gluedNameRefusal(cmd, raw, cooked, mode)`:

- `raw !== null` and `RAW_ASSIGN.test(raw)` (`/^[A-Za-z_][A-Za-z0-9_]*(\[[^\]]*\])?\+?=/`): an assignment word, no new
  check (2.2). Decide on the raw word: `"a"=1${S}GIT_CONFIG_COUNT=5` is cooked-assign but not an assignment word.
- `raw !== null`: read it as pieces (below) and run `gluedProtectedName`.
- `raw === null` (the segment holds no aligned raw words): fail closed on the cooked word: refuse when it holds `$`, a
  backtick, `{`, `*`, `?` or `[` and the window check on the cooked word read the same way finds a protected name.
- Options (`-x`, `+x`, `--`) have no letters next to a hole and pass.

The writers rule, same predicate in `'name'` mode (no `=` cut), against the `session` entries only, where
`gitSessionWriter` (line 5823) already reads a name: the `read`/`mapfile`/`readarray`/`getopts` arguments, the
`printf -v` name, the `declare -n` target value, the `for`/`select` variable. Raw words there:
`rawWordAt(seg, seg.words.length - args.length + k)` (the same offset arithmetic the `let` branch uses). No new command
is added to the rule. `env` operands need no code (already `command_unknown`); add test rows.

**Read the argument as pieces.** Walk the raw text once:

- literal text: plain characters, single-quoted text, double-quoted text outside expansions, `$'…'` decoded
  (`decodeEscapes(…, 'ansi-c')`), `$"…"` as double quotes, `\x` → `x`, `\`+newline dropped;
- a **hole**: `$NAME`, `$0`…`$9`, `$@ $* $# $? $$ $! $-`, `${…}` (closed with `matchClose`; an opener for which
  `currentShellSubAt` is true is a hole too), `$(…)` and `$((…))` (closed with `matchClose`), `$[…]`, a backtick text;
  unquoted `*`, `?`, `[`, `]`; unquoted `{`, `}` and, between them, `,` and `=` (brace expansion:
  `{x=1,GIT_CONFIG_COUNT=5}` is two words);
- the **cut**: the first `=` in literal text outside an unquoted brace group (quoted, escaped or decoded `=` counts).
- Anything it cannot close: a hole to the end (fail closed).

```ts
type Piece = { lit: string } | { hole: true };
/** A glob token: one literal character, one digit, or a run (maybe empty) of any characters or of digits. */
type Tok = { kind: 'lit'; c: string } | { kind: 'digit' } | { kind: 'any' } | { kind: 'digits' };

/**
 * GWP-737: can bash make a protected name out of these pieces? A word bash makes from them starts at the start or at a
 * hole (word splitting), and ends at the cut or at a hole (the hole can supply `=`). Returns the name, or null.
 */
function gluedProtectedName(pieces: Piece[], mode: 'assign' | 'name', names: ProtectedGlob[]): string | null {
  if (!pieces.some((p) => 'hole' in p)) return null; // no hole: the cooked word is exact, the existing rule sees it
  if (pieces.length > 64) return names[0]?.name ?? 'a protected name'; // fail closed on absurd input
  const hitOf = (glob: Tok[]) => names.find((g) => globsMeet(glob, g.glob))?.name;
  const starts = [0, ...pieces.flatMap((p, k) => ('hole' in p ? [k] : []))];
  for (const s of starts) {
    const fromHole = 'hole' in (pieces[s] as Piece);
    let glob: Tok[] = fromHole ? [{ kind: 'any' }] : [];
    let letters = false;
    for (let k = fromHole ? s + 1 : s; k <= pieces.length; k++) {
      const p = pieces[k];
      if (p === undefined || 'hole' in p) {
        const window = p === undefined ? glob : [...glob, { kind: 'any' } as Tok];
        const hit = letters ? hitOf(window) : undefined;
        if (hit) return hit;
        if (p === undefined) break;
        glob = window;
        continue;
      }
      const cut = mode === 'assign' ? p.lit.indexOf('=') : -1;
      const text = cut >= 0 ? p.lit.slice(0, cut) : p.lit;
      glob = [...glob, ...[...text].map((c): Tok => ({ kind: 'lit', c }))];
      letters ||= /[A-Za-z_]/.test(text); // digits alone do not count (`{a=1,b=2}` stays allowed)
      if (cut >= 0) {
        const hit = letters ? hitOf(glob) : undefined;
        if (hit) return hit;
        break;
      }
    }
  }
  return null;
}
```

`globsMeet(a, b)`: is there a string both token globs match? A memoised two-pointer walk: a run token (`any`, `digits`)
either matches nothing (advance it) or one character that overlaps the other side's current token (advance the
other); two single tokens must overlap (`lit`/`lit` equal; `digit` with a digit `lit` or another digit; `any` with
everything; `digits` only with digits). It was checked in Node on 18 hand-built cases (the rows of the table below,
`GIT_CONFIG_KEY_1${X}=v` refused, `GIT_CONFIG_KEY_x${X}=v`, `{a=1,b=2}` and `"${prefix}_count=0"` allowed).

**What it decides.**

| Argument | Windows | Result |
|---|---|---|
| ``GIT_CONFIG_COUNT`:`=5`` | `GIT_CONFIG_COUNT*` | refused |
| `GIT_CONFIG_COUNT${X}"="6` | `GIT_CONFIG_COUNT*` | refused |
| `${X}GIT_CONFIG_COUNT=5` | `*GIT_CONFIG_COUNT` | refused |
| `GIT_CONF${X}IG_COUNT=5` | `GIT_CONF*IG_COUNT` | refused |
| `GIT_CONFIG_COUNT${E}5`, `GIT_CONFIG_COUNT${X:-=}5` | `GIT_CONFIG_COUNT*` (ends at the hole) | refused |
| `{GIT_CONFIG_COUNT,y}=5`, `{x=1,GIT_CONFIG_COUNT=5}`, `GIT_CONFIG_COU{N,}T=5` | brace holes | refused |
| `GIT_CONFIG_COUN?=5`, `GIT_CONFIG_COUNT*` | glob holes | refused |
| `${Y}a=1${S}GIT_CONFIG_COUNT=5`, `"a"=1${S}GIT_CONFIG_COUNT=5` | from hole `S`: `*GIT_CONFIG_COUNT` | refused |
| `GIT_CONFIG_KEY_${N}=core.pager` | `GIT_CONFIG_KEY_*` meets `GIT_CONFIG_KEY_<digits>` | refused |
| `${X}_DIR=x`, `${X}_PATH=x` | `*_DIR` meets `GIT_TEMPLATE_DIR`, `*_PATH` meets `GIT_EXEC_PATH` | refused (deliberate, documented) |
| `"$NAME=1"`, `$X`, `"${k}=${v}"` | no literal letters next to a hole | allowed |
| `A=$B`, `a=1${S}GIT_CONFIG_COUNT=5` | assignment word: skipped | allowed (as today) |
| `-i` then `n=5`, `"${prefix}_count=0"` | no protected name can come out | allowed |

The fixture (`devops-normal-commands.txt`) has no declare-family argument with an expansion in its name (checked:
lines 62, 101, 113 are plain assignments).

**Refusal** (rule `loads_code`, same family as `gitLoadVarRefusal`):

```ts
/** GWP-737: `cmd` is the builtin (`export`, `printf`, …); `name` the protected name. Never echoes the value. */
const gluedName = (cmd: string, name: string): GuardVerdict =>
  loadsCode(
    `An argument of \`${cmd}\` builds the name ${name} from text next to an expansion`,
    'which sets a git variable this session depends on',
    `Set it on its own as \`${name}=…\` if it is really needed, or pick another name.`,
  );
```

`gluedNameRefusal(cmd, raw, cooked, mode)` reads the pieces, calls `gluedProtectedName` and returns `gluedName(cmd,
hit)` or null. `ProtectedGlob` is `{ name: string; glob: Tok[] }`, one per `GIT_LOAD_NAMES` entry (the name of a
family is reported as its stem plus `<n>`, for example `GIT_CONFIG_KEY_<n>`).

### 4.3 Data model and API

- `ParsedShellLine.shellSub?: '${ cmd; }' | '${| cmd; }' | null` (new, optional). No other type changes.
- `currentShellSubAt`, `Piece`, `Tok`, `gluedProtectedName`, `globsMeet`, `GIT_LOAD_NAMES` and the derived globs are
  module-private. No exported function signature changes.

### 4.4 Size and risk

About 180-220 lines of product code and about 300 lines of tests, in the security core. Flagged large.

- **A live `$` path without `sawShellSub`.** The four places are listed; the test matrix has a row for each.
- **Order of verdicts.** The new refusal comes after `judgeParsed`. A line the existing rules allow is refused; a line
  they refuse keeps its rule. Never put it before `parsed.error`/`judgeParsed`, or the GWP-735 tests in
  `devops-guard-arith-code.test.ts` that assert "arithmetic text" fail.
- **The newline change (4.1b)** affects every line with `&&`/`||` at a line end. Run all guard suites; only stricter
  outcomes are expected.
- **Over-refusal of R2 globs** for names with a common suffix (`${X}_DIR`, `${X}_PATH`). The fixture is clean; if a
  fixture line trips it, ask before narrowing.
- **The regexes built from `GIT_LOAD_NAMES`** must behave exactly as the literals today (unit test).

### 4.5 Acceptance criteria → design

| AC | Covered by |
|---|---|
| 1 `${ cmd; }` in every place, refused inner command refuses the line | 4.1: four lexer places + re-judged texts + `judgeLine` verdict; tests 5 a |
| 2 `${| cmd; }` in the same places | same helper; tests 5 b |
| 3 harmless inner command | option B: refused, the reason names the form and says `$(cmd)`; limits doc; test 5 c |
| 4 existing refusals | existing verdict wins (4.1 order); tests 5 d |
| 5 glued names, every builtin, every protected name, quoted `=` and `=` from an expansion | 4.2; tests 5 e |
| 6 normal use | 4.2 table; tests 5 f |
| 7 fixture and existing tests unchanged | new cases only, in `devops-guard.test.ts` |
| 8 differential run | section 6 |
| 9 limits document | section 7 |
| 10 tests, type check, lint | section 5 last paragraph |
| card thread: `[[ ]]` operand after `&&`/`||` and a newline | 4.1b; tests 5 g |

### 4.6 First steps for the builder

1. Reproduce on the base with `classifyCommand` (rows of 2.3 marked bug).
2. Confirm the four `$` places of 4.1 (lines 994, 1107, 916, 1021) and that `readSub` propagates.
3. Grep the existing guard tests for `${ ` / `${|` (only `devops-guard-arith-code.test.ts` has the live form: its
   refusals must keep their "arithmetic text" message).

## 5. Tests (`apps/runner/test/devops-guard.test.ts`, new `describe` blocks titled `GWP-737 AC…`)

Use the existing `classifyCommand(line, cfg(), CWD)` setup. Run each row as is and through `( f )`, `true; f`,
`true && f`, `bash -c '<f>'` (where the line has no single quote).

| Group | Rows | Expect |
|---|---|---|
| a `${ cmd; }` | inner `ssh h ls`: `echo ${ ssh h ls; }`, tab and newline after the brace, `echo "${ ssh h ls; }"`, `x="${ ssh h ls; }"`; nested `echo $(echo ${ ssh h ls; })`, `echo ${ echo $(ssh h ls); }`, `echo ${ echo ${ ssh h ls; }; }`; `echo ${X:-${ ssh h ls; }}`, `echo "${X:-${ ssh h ls; }}"`; `case ${ ssh h; } in *) ;; esac`; `case x in "${ ssh h; }") ;; esac`; `for i in ${ ssh h; }; do :; done`; `a=( ${ ssh h; } )`; `echo > ${ ssh h; }`; `cat <<< ${ ssh h; }`; `[[ ${ ssh h; } == x ]]`; `[[ ( ${ ssh h; } == x ) ]]`; `echo $(( ${ ssh h; } + 1 ))`; `echo $[ ${ ssh h; } ]`; heredoc `cat <<E` body `${ ssh h; }`; ``echo `echo \${ ssh h; }` ``; `echo $\`+NL+`{ ssh h; }`, `echo ${\`+NL+` ssh h; }`; the end trap `echo "${ echo }; ssh h; }"` | refused |
| b `${\| cmd; }` | the same rows with `${\|`, plus `echo ${\|REPLY=1; ssh h; }` | refused |
| c harmless | `echo ${ date; }`, `echo "${\| true; }"`, `echo ${<TAB>date; }`, `x=${ date; }` | refused, `loads_code`, the reason names the form and `$(` |
| d existing | `echo $(ssh h ls)`, `echo ${\| ssh h ls; }`, `x=${ ssh h ls; }` | refused with today's rule (`off_workstation`) |
| data, allowed | `echo '${ ssh h; }'`, `echo "\${ ssh h; }"`, `echo $\{ x; }`, `echo ${X}`, `echo ${X:-default}`, `echo ${#a}`, `echo ${a[@]}`, `s=abc; echo ${s:0:2}`, `echo "${{ secrets.X }}"`, `# ${ ssh h; }` | allowed (as today) |
| e glued (per builtin) | ``export y= GIT_CONFIG_COUNT`:`=5``, `declare GIT_CONFIG_COUNT${X}"="6`, `export ${X}GIT_CONFIG_COUNT=5`, `export "${X}GIT_CONFIG_COUNT=5"`, `export GIT_CONFIG_COUNT$X=5`, `export GIT_CONFIG_COUNT$(:)=5`, `export GIT_CONF${X}IG_COUNT=5`, `E==; export GIT_CONFIG_COUNT${E}5`, `export GIT_CONFIG_COUNT${X:-=}5`, `export GIT_CONFIG_COUNT'='$X`, `export GIT_CONFIG_COUNT{,}=5`, `export {x=1,GIT_CONFIG_COUNT=5}`, `export GIT_CONFIG_COUN?=5`, `S=' '; export ${Y}a=1${S}GIT_CONFIG_COUNT=5`, `S=' '; export "a"=1${S}GIT_CONFIG_COUNT=5`; each also with `declare`, `declare -x`, `typeset`, `readonly`, `f() { local …; }`, `command export`, `eval export` | refused, `loads_code`, the reason names the command and the name |
| e per protected name | for every entry of `GIT_LOAD_NAMES` (families with `0`): `export ${X}<NAME>=v`, `declare <NAME>${X}"="v`, ``export <NAME>`:`=v`` | refused |
| e same rule, other callers | `printf -v GIT_CONFIG_COUNT${X} 5`, `read GIT_CONFIG_COUNT${X} <<< 5`, `declare -n r=GIT_CONFIG_COUNT${X}`, `env GIT_CONFIG_COUNT${X}=5 git status` (already refused) | refused |
| e quote-only | `export GIT_CONFIG_COUNT"="5`, `export GIT_CONFIG_COUNT\=5`, `export $'GIT_CONFIG_COUNT\x3d5'`, `export "GIT_CONFIG_COUNT"=5` | refused (already today) |
| f normal use | `export A=$B`, `export "$NAME=1"`, `declare -i n=5`, `echo ${X:-default}`, `echo ${#a}`, `export PATH="$PATH:/x"`, `declare -A m; m[$k]=1`, `f() { local "${1}"; }`, `export "${prefix}_count=0"` | allowed |
| f assignment word | `S=' '; export a=1${S}GIT_CONFIG_COUNT=5` | the reason is not the new one (bash does not split an assignment word) |
| g `[[ ]]` after a newline | `[[ x &&`+NL+` 1 -eq 'a[CMD]' ]]`, `[[ x \|\|`+NL+` 1 -eq 'a[CMD]' ]]`, the same with a blank line and with `# c` between, `[[ x &&`+NL+` 'a[CMD]' -eq 1 ]]`, for CMD in `$(id)`, `` `id` ``, `${ id; }`, `${\| id; }` | refused, `loads_code` ("arithmetic text") |
| g unchanged | `[[ -n x &&`+NL+` 1 -eq 1 ]]`, `[[ -n x &&`+NL+` $n -eq 2 ]]`, `true &&`+NL+`echo ok` | the verdict they have today (assert it as it is on the base) |
| names | `GIT_LOAD_VARS`/`GIT_SESSION_VARS` built from `GIT_LOAD_NAMES` give the same answers as the old literals on sample names | equal |

Also run: the replay of `devops-normal-commands.txt`, `devops-guard-frozen.test.ts`, all `devops-guard*.test.ts`
(including `-arith-code`, `-arith-reading`, `-arithmetic`, `-subscript-value`) and `codex-devops-guard-real.test.ts`,
then the `apps/runner` unit suite, type check and lint. `git diff` under `apps/runner/test/` shows only new cases in
`devops-guard.test.ts`.

## 6. Differential run against bash 5.3.9 (AC5)

A throwaway script outside the repository (the builder's scratch folder), not committed. Record `bash --version`. The
guard can be loaded in a script with `node --import tsx` (the `tsx` CLI cannot open its IPC pipe in the sandbox).

- **Marker.** A folder on `PATH` holds a script named `id` that appends a line to a marker file. For R2 the marker is the
  variable: after the line, print `${NAME-unset}` and `printenv NAME`; changed means it differs from before.
- **R1 generator** (about 2000 lines): opener {`${ `, `${<TAB>`, `${<NL>`, `${|`, `${| `, with `\`+NL after `$` or after
  `{`} × inner {`id;`, `id<NL>`, `{ id; }`, `echo }; id;`, `if true; then id; fi`} × close {`}`, `;}`} × quoting {bare,
  `"…"`} × context {`echo X`, `( echo X )`, `true; echo X`, `true && echo X`, `x=X`, `bash -c 'echo X'`,
  `echo $(echo X)`, `echo ${ echo X; }`, `echo ${V:-X}`, `case X in *) ;; esac`, `echo > X`, `cat <<E` body,
  `(( 'X' ))`, `let 'a[X]'`, `[[ x &&`+NL+` 1 -eq 'a[X]' ]]`, ``echo `echo \X` ``}. Plus about 300 negatives (single
  quotes, `\${`, `${X}` forms) to count over-refusals (reported, not gated).
- **R2 generator** (about 2000 lines): every protected name (families with 0 and 1) × hole {`${X}`, `$X`, `` `:` ``,
  `$(:)`, `${ :; }`, `${|:; }`, `"$X"`, `${X:-}`, `{,}`} × place {before, after, inside at each `_`} × `=` form {`=`,
  `"="`, `'='`, `\=`, `$'\x3d'`, `${E}` with `E==` earlier, `${X:-=}`} × builtin {`export`, `declare`, `declare -x`,
  `typeset`, `readonly`, `local` in a function (marker inside), `export -n y`, `printf -v`, `read`} — sample with a fixed
  stride to stay at a few thousand lines.
- For each line: run it in `bash --norc --noprofile -c` in a fresh empty folder with a scrubbed environment, record
  ran/changed; run `classifyCommand` on the same line; count. Report: lines run, lines where bash ran the marker or
  changed the variable, among those the lines the guard allowed (missed, must be 0), and over-refusals among the
  negatives.

## 7. The limits document (`docs/security/devops-guard-limits.md`)

1. Under "How it reads commands", add:

   > `${ cmd; }` and `${| cmd; }` (bash 5.3: command substitution in the current shell, opened by `${` and a space,
   > tab, newline or `|`, also across `\`+newline) are refused wherever the guard reads `$( )`: bare, inside double
   > quotes, heredoc bodies, `${ }` words, arrays, `[[ ]]`, case patterns, arithmetic, backticks and strings given to
   > `bash -c` or `eval`; GWP-735's checks find them in single-quoted arithmetic text and subscripts. The guard does
   > not read the command inside, so even a harmless one (`echo ${ date; }`) is refused (`loads_code`). Use `$(cmd)`.
   > In single quotes at top level and after a backslash the text is data.

   > An argument of `export`, `declare`, `typeset`, `local`, `readonly` (and the names given to `printf -v`, `read`,
   > `mapfile`, `getopts`, `declare -n`) is refused when bash can make a protected git variable name out of its
   > visible letters together with an expansion: a parameter expansion, command substitution, backquotes,
   > `${ cmd; }`, brace expansion or a pathname pattern, before, inside or after the name, also when the `=` is quoted,
   > escaped or comes from an expansion. The guard decides on the word as written: a quoted name (`"a"=1$S…`) is not an
   > assignment word and is split by bash. An expansion counts as any text, so `export ${X}_DIR=…` is refused because
   > of `GIT_TEMPLATE_DIR` (deliberate).

   > A newline right after `&&` or `||` continues the list: the operand checks of `[[ ]]` parts apply across it.

2. In "What it cannot see", add a row:

   | Gap | Example | What still holds |
   |---|---|---|
   | A name made only of expansions | `export "$NAME=1"`, `export $X`, `declare "$(cmd)=v"`, `read $V` | the protections the document already lists for values that only exist at run time (copy that text: box, egress allowlist, push rules, every command written on the line is judged) |

3. Under "Checked and harmless (bash 5.3.9)": `${<CR>`, `${<VT>`, `${<FF>`, `${(`, `${;`, `${{` are bad substitutions,
   not commands; `$\{ x; }` is data; `GIT_CONFIG_COUNT${X}=5` at command position is run as a command name, not an
   assignment; an assignment word (`export a=1${S}GIT_CONFIG_COUNT=5`) is not split, so it sets only `a`.

## 8. Assumptions about the dependencies (reviewed on `da9ab6daa`)

| # | Assumption | Holds? |
|---|---|---|
| 1 | GWP-735 adds `quotedSubstitution` for raw arithmetic texts and calls it at every raw place | yes (`arithRunsCode` raw branch, line 3205; `arithCodeSeg` over `seg.arith`, subscripts, array keys). It already finds `${ x; }` through `substitutionAt`; no edit needed beyond the shared helper |
| 2 | GWP-732 adds `subscriptRunsCode` for values and cooked arithmetic words | yes (line 3134), also through `substitutionAt` |
| 3 | The arithmetic readers still record live `$(` in `seg.subs` | yes: `$(( ))` goes through `readSub` (pieces as `: piece` or the inner line), `(( ))` pieces as `: piece`, `$[ ]` is read by the main loop |
| 4 | `seg.rawWords` is available and aligned where the declare-family args are read | yes: `rawWordAt(seg, i)` (line 6299) returns the raw word when aligned, null otherwise |
| 5 | GWP-735 does not move `gitLoadVarRefusal`, its loops or the protected list | yes: `exportedCommandVars` (5775) still calls it; the list is the regex `GIT_LOAD_VARS` (5745) |

Not numbered, and wrong: "the lexer's failure path can carry a kind" — `fail` records a string and is silent in lenient
mode, which heredoc bodies use. Replaced by the `shellSub` field (4.1).

## 9. Out of scope

- Arithmetic assignments to protected names (`let GIT_CONFIG_COUNT${X}=5`): GWP-723's scope.
- A command-valued variable glued to an expansion (`export PAG${X}ER='ssh h ls'` is allowed today): `commandVarRefusal`
  is a different rule from the plain-assignment rule; backlog suggestion.
- A newline after `|` drops `pipeFrom` (the stdin rule still refuses `curl … |`+NL+`sh`): backlog suggestion.
- Reading `${ cmd; }` as a command (option A): only if a real need appears.
