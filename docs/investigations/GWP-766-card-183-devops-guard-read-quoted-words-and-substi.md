# GWP-766: DevOps guard, read quoted words and substitutions as bash does in the integer scan

Repository GuildwiseHQ, target branch `development`. Follow-up of GWP-760. Closes backlog items 89adc0bf, 88eec255 and
10f8eef0.

## 1. Question

The integer scan (`integerNames` in `apps/runner/src/devops/guard.ts`, with `redirectionsOut` / `withoutRedirections`
from GWP-760) collects the names that `declare`, `typeset` or `local` give the integer attribute. Three forms still end
the scan too early or hide the declaration:

- (a) a quoted or escaped operator character among the operands (`declare -i ';' n`, `"a|b"`, `\(`, `$'{'`, …);
- (b) a command substitution, a process substitution, backticks or an array value among the operands
  (`declare -i $(echo x) n`, `declare $(echo -g) -i n`, `declare -i <(:) n`, `declare -i a=(1) n`);
- (c) ANSI-C text with escapes (`eval $'declare\x20-i\x20n'`).

bash gives `n` the attribute in each case, so a later `read n < f` runs a command hidden in an array subscript in `f`.
The card gives one rule for all three (R1-R5). Does that rule close them without new refusals of normal commands, and
what has to be added?

## 2. Method

All measurements below are from a copy of `apps/runner/src` and the guard tests in my scratch folder, on base
`8e7fb0ecc`. Nothing was run or changed in the worktree. bash is GNU bash 5.3.9.

1. **Hidden-command set (bash-verified).** A generator builds each form of the card as an operand of
   `declare`/`typeset`/`local`, after the `-i` flag, and (for the forms bash can still read as an option: a substitution
   that prints `-g` or nothing, a quoted `-g`, `$'-\x67'`) also before it and between two flags. Each declaration stands
   at top level, in `eval '…'`, in `trap '…' DEBUG`, in a function body, in `eval` inside a function and in `trap` inside a
   function (`local` only inside a function). The ANSI-C whole-declaration forms (`eval $'declare\x20-i\x20n'`,
   `trap $'…' DEBUG`, `\t`, `\040`, `\u0020`, `$"…"`) are added. Each line runs in bash in a temporary folder whose `f`
   holds `a[$(touch M)]`. A line is kept only when `M` appears. Result: **2,607 candidates, 2,556 really run the hidden
   command.** (The 51 others are syntax or arithmetic errors in bash: `a=(x;y)`, `a=( "(" )`, `m="a;b"`,
   `eval $'declare\n-i n'`, `eval $'declare -i \x3b n'`.) bash does not read an option after an operand
   (`declare ';' -i n` and `declare $(echo x) -i n` leave `n` plain), so "before the flag" only means forms that expand
   to an option or to nothing.
2. **Redirection set (GWP-760 equivalent, bash-verified).** 27 redirections (`2>&1`, `<'a;b'`, `<"$g"`, `<$(echo f)`,
   `` <`echo f` ``, here-strings, `{fd}<`, `&>`, `<>`, `<'a|b'`, `<"a(b"`, …) × 4 positions × 3 declarers × the contexts
   above plus `bash -c`: **1,512 candidates, 1,504 run the hidden command.** (The GWP-760 corpus of 2,304 lines is not in
   the repository; this is the stand-in, as GWP-760 section 6 already noted.)
3. **Normal loop lines.** 1,560 generated `while read` loops: 5 prefixes (none, `declare -i c=0;`, `c=0;`,
   `declare -a out=();`, `typeset -i total=0;`) × 13 bodies (quoted `|` and `;`, `$(( ))`, `c+=1`, `case`, `[[ ]]`,
   `"$(basename "$l")"`, `out+=("$l")`, `total+=$(wc -l < "$l")`, `${l%%|*}`, `>&2`) × 8 sources (`< f`, `< <(ls)`,
   `git log --format='%h|%s' |`, `git log --pretty=format:'%h|%an|%s' |`, `find`, `git status --porcelain`, `printf`,
   `ls`) × 3 read forms, plus the card's three allowed lines. 24 more hand-written lines with data strings that hold
   operator characters (`echo "$h | $s"`, `echo "$a $b;"`, `echo "$(date) $l"`, `echo "[$l]"`, `arr=($l)`,
   `x=$(case …)`, `$'\t'`, …).
4. **Existing guard suite.** `vitest run test/devops-guard test/codex-devops-guard-real` (17 files): 15,060 passed,
   3 skipped on the base. The everyday-commands fixture is part of it (`devops-guard.test.ts`).

## 3. Findings

### 3.1 Today (base `8e7fb0ecc`)

| Set | Result |
|---|---|
| Hidden-command set | **795 of 2,556 allowed** (about 700 quoted operator forms, 30 ANSI-C whole forms, 30 process substitutions, 15 `$( )`, 15 array values) |
| Redirection set | 0 of 1,504 allowed |
| Normal loop lines | 1,566 of 1,566 allowed |
| Guard suite | 15,060 passed |

### 3.2 The card's rule exactly as written (R1-R5)

Built as written (filler `_`, placeholder `$_`, the `case` exception for the whole text level, braces kept when the value
holds `${`):

| Set | Result |
|---|---|
| Hidden-command set | 0 of 2,556 allowed |
| Redirection set | 0 of 1,504 allowed |
| Normal loop lines (generated) | 1,566 of 1,566 allowed |
| Guard suite | 15,060 passed, no test changed |

This confirms the card's trial. Three problems show up outside the generated sets:

1. **New refusals of normal lines (blocks acceptance).** `while read -r l; do echo "$(date) $l"; done < f`,
   `while read -r a b; do echo "$a $b;"; done < f` and `while read -r l; do echo "$cmd $l;"; done < f` are allowed today
   and refused by the rule. The extra line of a quoted value starts with the value's first word, so `$_ $l` (or `$a $b`)
   stands where bash looks for a command word, and GWP-752's rule "a run-time command word followed by a run-time
   argument may be `declare` with run-time flags" makes every name an integer name. A data string is never run as a
   command unless `eval`, `trap` or `bash -c` runs it. Today the value is read in place, where its first word is an
   argument.
2. **The `case` exception leaves holes.** With `case` anywhere on the same text level, every substitution keeps today's
   reading. Then `case a in a) declare -i <(echo x) n;; esac; read n < f` and
   `case a in a) declare -i a=(1 2) n;; esac; read n < f` stay allowed (bash runs the command). Narrowing the exception
   to a substitution whose own text holds `case` still leaves `declare -i <(case a in a) echo x;; esac) n; read n < f`.
3. **The brace exception is not needed by any existing test** with the `_` filler. Masking braces always also passes
   all 15,060 tests. It does no harm with the design below (a `${…}` in an operand is a `$` word there, which already
   makes every name count), so I keep it as the card asks.

### 3.3 The recommended rule (section 4)

The card's rule plus three changes: (1) the extra line of a quoted value or an array value is the argument of `:`, like
the moved redirection targets; (2) a substitution ends at its real `)`, read past the `)` of a case pattern, instead of
the `case` exception; (3) `trap` is read like `eval`: its next word is a command word. Also the quoted value is walked
once, and that walked text is both masked in place and used as the extra line.

| Set | Result |
|---|---|
| Hidden-command set | **0 of 2,556 allowed** |
| Redirection set | **0 of 1,504 allowed** |
| Normal loop lines (generated, 1,566) | 0 newly refused |
| Data-string lines (24) | the same verdict as today on every line |
| 70 more hand-written lines that bash runs (case forms, `${x:-;}`, `"{${x}"`, `x+=(1)`, `$((1))`, `trap "$x -i ';' n"`, `eval "true; $x -i ';' n"`, nested `eval`, `bash -c` strings, `"$(printf declare)" -i ';' n`, …) | 0 allowed; 14 of them are allowed today |
| Guard suite | **15,060 passed, no test changed** |

This was measured on exactly the code in section 4.

## 4. Design

All changes are in `apps/runner/src/devops/guard.ts`, in the block from `wordEnd` to `redirectionsOut` (about line
7566-7717) and one word in `INT_SCAN_WRAPPERS` (line 7505). `integerNames`, `integerScanTokens`, `commandPositions`,
`matchClose`, `decodeEscapes` and `braceWords` stay as they are. About 110 changed lines in guard.ts.

### 4.1 The rule

A quoted word and a substitution are one word where they stand. What they hold is read once more as a line of its own,
at the end of the scanned text:

| At `i` in `withoutRedirections` | In place | Extra line (`walk.extra`) |
|---|---|---|
| `$(`, `<(`, `>(` (end found by `substitutionEnd`) | `$_` (a run-time word) | the walked commands inside, as they are |
| backtick run | `$_` | the walked commands inside |
| `(` right after `NAME=`, `NAME+=`, `NAME[sub]=` (an array value) | `$_` | `: ` + the walked words inside |
| `${ … }` | copied as today | none |
| a quoted or escaped word (`'`, `"`, `\`, `$'`, `$"`) | its value (`wordValue`), walked; when the walked value holds `; & \| ( ) < > [ ] { }`, a backtick or a newline, each of those is replaced by `_` (braces kept when it holds `${`) | only in that case: `: ` + the walked value |
| a redirection | as today; a process-substitution target ends at `substitutionEnd` | the target, `: target`, as today |

`wordValue` (R1): `$'…'` is decoded with `decodeEscapes(…, 'ansi-c')` and loses its `$`; `$"…"` is read as `"…"`.

`trap` joins `INT_SCAN_WRAPPERS`, so the first word of a trap string stands in a command position (like `eval`):
`x=declare; trap "$x -i ';' n" DEBUG; read n < f` is refused. Today it is allowed. bash runs a trap string as a
command, so this is the same reading as `eval`.

Why each choice:

- **`$_` as the placeholder.** It starts with `$`, so the existing rules give it the meaning "built at run time":
  as a command word (`$(echo declare) -i n`) or an operand after the flags (`declare $(echo -g) -i n`,
  `declare -i $(echo n)`) it makes every name count. As `n=$_` it stays an assignment of `n` (`ASSIGNMENT_WORD`), so
  `declare -i n=$(wc -l < f); read -r line < f` keeps `n` as the only integer name and stays allowed.
- **`_` as the filler.** It keeps the masked value one word (`'a;b'` becomes `a_b`), so no new word gets between the
  flags and the names, and an operand `_` is still found (`declare -i ';' n` gives the names `_` and `n`; the `_`
  check of `judgeLine` refuses it anyway, which is correct because bash gives `n` the attribute). Name counts in
  `tokens` only grow (masked value plus extra line), so `plainIntegerName` can only refuse more.
- **Backtick in the mask.** Without it, `declare -i "\`:\`;" n` leaves a backtick in place, which ends the operands in
  `integerScanTokens`.
- **`: ` in front of a value's extra line.** A data string is read as a script, as the card asks, but its first word
  is an argument, as it is today in place. Commands after an operator inside it (`eval "true; $x -i ';' n"`) still
  stand in a command position in that line. `eval "…"` and `trap "…"` put the value's first word in a command position
  in place (wrapper rule). Without the `:` the rule refuses `echo "$(date) $l"` in a read loop (3.2.1).
- **Walk the quoted value once.** The walked value already has its substitutions replaced by `$_` and its redirections
  moved, so the masked in-place text reads `"$(printf declare)" -i ';' n` as `$_ -i _ n`, not as `$_printf declare_`.
  Walking twice would also push the inner extra lines twice.
- **`substitutionEnd` instead of the `case` exception.** `matchClose` stops at the first `)` that balances the `(`; in
  `$(case a in a) …;; esac)` that is the pattern's `)`. `substitutionEnd` takes that end and, while the text up to it
  holds more `case` than `esac` words (outside quotes), moves on to the next unmatched `)`. With the real end, the
  existing test `x=declare; echo $(case a in a) $x -i n;; esac); read n < f` stays refused: the extra line
  `case a in a) $x -i n;; esac` holds `case`, so `commandPositions` lets every `)` start a command and `$x` is a command
  word. The card's constraint ("keep today's reading for text containing case") exists only to keep that test green.
  This keeps it green and also closes the holes in 3.2.2. If no end is found, the rest of the text becomes the
  substitution: it is still scanned, in place a `$_` makes every following name count (fail closed).

### 4.2 Code (measured as it stands here)

Replace the block from the doc comment of `wordValue` (line 7604) to the end of `redirectionsOut` (line 7717) with the
following, put after `closingQuote`. `wordEnd`, `closingQuote`, `REDIRECT_OP`, `REDIRECT_FD` and `WORD_END` stay.

```ts
/** GWP-766: `case` and `esac` as whole words. */
const CASE_WORD = /(?<![A-Za-z0-9_])case(?![A-Za-z0-9_])/g;
const ESAC_WORD = /(?<![A-Za-z0-9_])esac(?![A-Za-z0-9_])/g;

/** GWP-766: whether `s` holds more `case` than `esac` words outside quotes: a case is still open. */
function openCase(s: string): boolean {
  const bare = s.replace(/\\[\s\S]|'[^']*'|"(?:\\[\s\S]|[^"\\])*"/g, ' ');
  return (bare.match(CASE_WORD)?.length ?? 0) > (bare.match(ESAC_WORD)?.length ?? 0);
}

/**
 * GWP-766: the `)` that ends the substitution whose `(` is at `open`. The `)` of a case pattern is not its end: while the
 * text up to the `)` found holds an open `case`, the next unmatched `)` is taken. No end: the text's length (fail closed).
 */
function substitutionEnd(s: string, open: number): number {
  let end = matchClose(s, open, '(', ')');
  while (end < s.length && openCase(s.slice(open + 1, end))) {
    let d = 0;
    let next = s.length;
    for (let j = end + 1; j < s.length; j++) {
      const ch = s[j] as string;
      if (ch === '\\') j++;
      else if (ch === "'" || ch === '"') j = closingQuote(s, j + 1, ch, ch === '"');
      else if (ch === '(') d++;
      else if (ch === ')' && d-- === 0) {
        next = j;
        break;
      }
    }
    end = next;
  }
  return end;
}

/**
 * GWP-760: quote removal for one level of a word: `'…'` gives its content, `"…"` gives its content with its escapes
 * taken out (`$( )` and backticks inside are copied raw), `\x` gives `x`. The value is shorter than the word.
 * GWP-766: `$'…'` gives its content decoded as bash decodes it (`$'decl\x61re'` is `declare`), `$"…"` is read as `"…"`.
 */
function wordValue(span: string): string {
  let out = '';
  for (let j = 0; j < span.length; ) {
    const c = span[j] as string;
    if (c === '\\') {
      out += span[j + 1] ?? '';
      j += 2;
    } else if (c === "'") {
      const e = closingQuote(span, j + 1, "'", false);
      out += span.slice(j + 1, e);
      j = e + 1;
    } else if (c === '$' && span[j + 1] === "'") {
      const e = closingQuote(span, j + 2, "'", true);
      out += decodeEscapes(span.slice(j + 2, e), 'ansi-c');
      j = e + 1;
    } else if (c === '"' || (c === '$' && span[j + 1] === '"')) {
      const from = c === '$' ? j + 2 : j + 1;
      const e = closingQuote(span, from, '"', true);
      out += span.slice(from, e).replace(/\\(["\\`$])/g, '$1');
      j = e + 1;
    } else {
      out += c;
      j++;
    }
  }
  return out;
}

/** GWP-760: what the redirection walker moves out of a text, and whether it gave up on a level nested too deep. */
interface RedirectionWalk {
  moved: string[];
  /** GWP-766: the commands of each substitution, and each quoted value or array value, read as a line of its own. */
  extra: string[];
  deep: boolean;
}

/** GWP-766: a character that ends a word or a command where it stands unquoted (a quoted value is masked there). */
const VALUE_OPERATOR = /[;&|()<>[\]{}`\n]/;
const VALUE_MASK = /[;&|()<>[\]{}`\n]/g;
/** GWP-766: the same without braces, for a value that holds a `${ }` (it keeps its reading as a run-time word). */
const VALUE_MASK_KEEP_BRACES = /[;&|()<>[\]`\n]/g;
/** GWP-766: what stands in place of a substitution or an array value: a word known only at run time. */
const RUN_TIME_WORD = '$_';
/** GWP-766: the name and `=` of an array value (`a=(`, `a[1]+=(`) right before its `(`. */
const ARRAY_VALUE = /(?:^|(?<=[\s;&|()<>]))[A-Za-z_]\w*(?:\[[^\]]*\])?\+?=$/;

/**
 * GWP-760: `s` with every redirection taken out (see `redirectionsOut`); each target, and each `{NAME}`, is pushed onto
 * `walk.moved`. Past `MAX_SHELL_NESTING` levels the text is kept as it is and `walk.deep` is set (fail closed). `${ }` is
 * copied as it is, so `${x}` keeps its reading as a run-time word.
 * GWP-766: a quoted word and a substitution are one word where they stand, and what they hold is read once more as a line
 * of its own (`walk.extra`). A `$( )`, `<( )`, `>( )`, backtick run or array value `a=( )` becomes a run-time word in
 * place, and its text goes to `walk.extra`. A quoted word becomes its value, walked again as a script; when the value
 * holds an operator character or a newline, each of those is masked in place and the value goes to `walk.extra` too, as
 * the argument of `:` (it is data, unless `eval`, `trap` or `bash -c` runs it).
 */
function withoutRedirections(s: string, walk: RedirectionWalk, depth: number): string {
  if (depth > MAX_SHELL_NESTING) {
    walk.deep = true;
    return s;
  }
  const moved = walk.moved;
  let out = '';
  let i = 0;
  const aside = (open: number, end: number, lead: string) => {
    walk.extra.push(lead + withoutRedirections(s.slice(open, end), walk, depth + 1));
    out += RUN_TIME_WORD;
  };
  while (i < s.length) {
    const c = s[i] as string;
    const n = s[i + 1];
    if ((c === '<' || c === '>' || c === '$') && n === '(') {
      // a process substitution or a command substitution: its commands are a line of their own
      const end = substitutionEnd(s, i + 1);
      aside(i + 2, end, '');
      i = end + 1;
    } else if (c === '`') {
      const end = closingQuote(s, i + 1, '`', true);
      aside(i + 1, end, '');
      i = end + 1;
    } else if (c === '(' && ARRAY_VALUE.test(out)) {
      // an array value: its words are read as the arguments of a command of their own
      const end = matchClose(s, i, '(', ')');
      aside(i + 1, end, ': ');
      i = end + 1;
    } else if (c === '$' && n === '{') {
      const end = Math.min(matchClose(s, i + 1, '{', '}') + 1, s.length);
      out += s.slice(i, end);
      i = end;
    } else if (c === "'" || c === '"' || c === '\\' || (c === '$' && (n === "'" || n === '"'))) {
      // a quoted word: bash may run its value (`eval`, `bash -c`, `trap`), so its value is read as a script
      const end = Math.max(wordEnd(s, i), i + 1);
      const value = withoutRedirections(wordValue(s.slice(i, end)), walk, depth + 1);
      if (VALUE_OPERATOR.test(value)) {
        out += value.replace(value.includes('${') ? VALUE_MASK_KEEP_BRACES : VALUE_MASK, '_');
        walk.extra.push(`: ${value}`);
      } else out += value;
      i = end;
    } else if ((c === '<' || c === '>' || (c === '&' && n === '>')) && REDIRECT_OP.test(s.slice(i))) {
      const fd = REDIRECT_FD.exec(out);
      if (fd !== null) {
        out = out.slice(0, fd.index);
        if (fd[0].startsWith('{')) moved.push(fd[0]);
      }
      i += (REDIRECT_OP.exec(s.slice(i)) as RegExpExecArray)[0].length;
      while (s[i] === ' ' || s[i] === '\t') i++;
      // the target: a process substitution as a whole, otherwise the word
      const end = (s[i] === '<' || s[i] === '>') && s[i + 1] === '(' ? substitutionEnd(s, i + 1) + 1 : wordEnd(s, i);
      const target = s.slice(i, Math.min(end, s.length));
      if (target !== '') moved.push(withoutRedirections(target, walk, depth + 1));
      out += ' ';
      i = Math.max(end, i);
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

/**
 * GWP-760: (keep today's doc comment) …
 * GWP-766: the lines of `walk.extra` (substitutions, array values, quoted values with an operator character) are put at
 * the end too, so a quoted `;` or a `$( )` among the operands no longer ends a declaration (`declare -i ';' n`).
 */
function redirectionsOut(text: string): { text: string; deep: boolean } {
  const walk: RedirectionWalk = { moved: [], extra: [], deep: false };
  const body = withoutRedirections(text, walk, 0);
  const lines = [...walk.extra, ...walk.moved.map((t) => `: ${t}`)];
  return { text: lines.length === 0 ? body : `${body}\n${lines.join('\n')}`, deep: walk.deep };
}
```

And at line 7505:

```ts
/** GWP-752: commands that run the next word as a command, possibly a builtin, after their own flags. GWP-766: `trap` too. */
const INT_SCAN_WRAPPERS = new Set(['command', 'builtin', 'eval', 'trap', 'exec', 'time', 'nohup', 'env', 'nice']);
```

Builder notes:

- The `nested` helper of today's `withoutRedirections` is no longer used; remove it.
- Update the doc comment of `integerNames` (it says "The scan reads the raw text with quotes and backslashes dropped")
  with one sentence: quoted values and substitutions are read in place as one word and again as lines of their own.
- `integerNames` itself does not change: it still drops backslashes and quotes from the walked text. The in-place
  masked value may still hold quotes of an inner level; dropping them is harmless.

### 4.3 Callers

`integerNames` has one caller, `judgeLine` (line 9517). Its result goes to `integerWriterRefusal` (`names`, `any`),
`plainIntegerName` (`tokens`) and the `_` check in `judgeLine`. `redirectionsOut` and `withoutRedirections` have no
other callers. Effects:

- `names` and `any` only grow. A name is never dropped: substitutions and array values move to an extra line, and a
  masked value is copied to an extra line.
- `tokens` counts only grow: a masked value is counted in place and again in its extra line. `plainIntegerName` needs
  a count of 1, so it can only allow less.
- The `INT_SCAN_WRAPPERS` change affects only `commandPositions` (one caller, `integerNames`).
- `decodeEscapes` is reused unchanged (its callers `echo`/`printf` handling are not touched).

## 5. Risks and limits that remain

- **Over-refusal, same class as today.** A data string with an operator character is read again as a script (behind
  `:`). After an operator inside it, a run-time command word with a run-time argument makes every name count:
  `echo "x; $cmd $arg"; read -r l < f` is refused. Today the same is true of `echo x; $cmd $arg` after the quote drop,
  and `echo "declare -i n"; read n < f` is already a documented over-refusal. No generated or hand-written normal line
  changed verdict.
- **`case`/`esac` written as data inside a substitution** (`$(echo case)`) makes `substitutionEnd` look for a later
  `)`. The extra text is still scanned and the in-place `$_` makes the following names count. This can only refuse more.
- **Arithmetic `$(( ))` and `$[ ]`.** `$((` takes the `$(` branch: the arithmetic text becomes an extra line and `$_`
  stands in place, which is fail closed (`declare -i $((1)) n` is refused; bash gives `n` the attribute). No normal-line
  verdict changed.
- **Performance.** One linear pass per quoting level as before. `openCase` runs only while a found end leaves a case
  open.
- **Still not covered (unchanged from today's limits document):** the attribute set in an earlier command, a sourced
  file or the environment; a plain lower-case name whose value comes from the environment; a plain assignment of a run-time
  value into an integer variable.

## 6. Tests

Add new `describe` blocks to `apps/runner/test/devops-guard-integer-writers.test.ts` only. Use the existing `P`,
`refused`, `allowed`, `refusedEverywhere` and `shq` helpers. Do not edit, remove or skip any existing case.

1. **Generated form table (AC 1-3).** Build the table in the test file (no bash at test time) from these lists, all
   bash-verified above:
   - `OPS = [';', '&', '|', '(', ')', '[', ']', '{', '}', '<', '>']`, and for each `c`: `'c'`, `"c"`, `\c`, `'acb'`,
     `"acb"`, `a\cb`, `$'c'`, `$"c"`.
   - `SUBST = ['$(echo x)', '$(echo ";")', '"$(echo x)"', '$( : ; echo x )', '<(echo x)', '>(cat >/dev/null)',
     '`echo x`', '"`echo x`"', 'a=(1 2)', "$'\\x3b'", "$'a\\x20b'", "$'\\x29'", "$'\\x7c'", "$'\\x0a'", "$'\\n'",
     "$'\\x26'", "'a\\nb'" (a real newline), 'm=$(echo 1)', "m='a|b'"]`.
   - `OPTION = ['$(:)', '$(echo -g)', '$(echo -g; :)', '$(echo -g | cat)', '$(echo -g & wait)', '`echo -g`', '`:`',
     "$( : ')' )", '$(echo "-g")', '"$(echo -g)"', "$'-g'", '$"-g"', "'-g'", '"-g"', "$'-\\x67'", '$( (echo -g) )',
     '$(echo -g)$(:)', '`echo -g; :`', '${x:-$(echo -g)}', '$(echo -g)`:`']` (forms bash can still read as an option).
   - Declarations per declarer: `D -i X n` for every X in OPS forms, SUBST and OPTION; `D X -i n` and `D -i X -g n` for
     every X in OPTION.
   - Contexts: `${d}; read n < f`, `eval ${shq(d)}; read n < f`, `trap ${shq(d)} DEBUG; read n < f` (not for `local`),
     and for every declarer `f(){ ${d}; read n; }; f < f`, `f(){ eval ${shq(d)}; read n; }; f < f`,
     `f(){ trap ${shq(d)} DEBUG; read n; }; f < f`.
   - Whole ANSI-C forms, each at top level and in a function, also with `local`: `eval $'declare\x20-i\x20n'`,
     `eval $'typeset\x20-i\x20n'`, `trap $'declare\x20-i\x20n' DEBUG`, `eval $'declare\t-i\tn'`,
     `eval $'declare\x20-\x69\x20n'`, `eval $'\x64eclare -i n'`, `eval $"declare -i n"`, `eval $'declare -i\x20n'`,
     `eval $'declare\040-i\040n'`, `eval $'declare\u0020-i n'`, `eval $'declare\x20-i\x20\x27;\x27\x20n'`,
     `trap $'typeset\x20-i\x20n' DEBUG`.
   - Leave out `a=(x;y)`, `a=( "(" )`, `m="a;b"`, `eval $'declare\n-i n'` and `eval $'declare -i \x3b n'`: bash does not
     run the hidden command with them (syntax or arithmetic error).
   - Expect every line refused. That is about 2,550 cases. Loop with plain `it`, as the GWP-760 table does.
2. **Case forms (AC 1, 8).** Refused: `case a in a) declare -i <(echo x) n;; esac; read n < f`,
   `case a in a) declare -i a=(1 2) n;; esac; read n < f`, `case a in a) declare -i ';' n;; esac; read n < f`,
   `case a in a) declare $(:) -i n;; esac; read n < f`, `declare -i <(case a in a) echo x;; esac) n; read n < f`,
   `declare -i $(case a in (a) echo x;; esac) n; read n < f`.
3. **Trap and eval with a run-time command word.** Refused: `x=declare; trap "$x -i ';' n" DEBUG; read n < f`,
   `x=declare; trap "true; $x -i ';' n" DEBUG; read n < f`, `x=declare; eval "true; $x -i ';' n"; read n < f`,
   `bash -c "declare -i ';' n; read n < f"`, `eval "eval \"declare -i ';' n\""; read n < f`.
4. **Redirection set stays refused (AC 4).** Extend the GWP-760 table with the three new redirections `<'a|b'`,
   `<"a(b"` and `<<<$'a\x3bb'` and the contexts `eval`, `trap` and function (the existing `REDIRECTIONS` table is not
   edited; add a second constant).
5. **Allowed (AC 5, 7).** `declare -i count=0; while read -r line; do count+=1; done < f; echo "$count"`,
   `declare -i count=0; git log --format='%h|%s' | while read -r line; do count+=1; done`,
   `declare -i n=$(wc -l < f); read -r line < f`, `declare -i n=$(git rev-list --count HEAD); read -r first < f`, and the
   data-string lines `while IFS='|' read -r h s; do echo "$h | $s"; done < f`,
   `while read -r a b; do echo "$a $b;"; done < f`, `while read -r l; do echo "$(date) $l"; done < f`,
   `while read -r l; do echo "$cmd $l;"; done < f`, `while read -r l; do echo "[$l]"; done < f`,
   `while read -r l; do arr=($l); echo "${arr[0]}"; done < f`,
   `x=$(case $y in a) echo 1;; *) echo 2;; esac); while read -r l; do echo "$x $l"; done < f`,
   `while read -r l; do echo $'\t'"$l"; done < f`, `while read -r l; do echo "${l//;/,}"; done < f`.
6. **Whole suite (AC 6, 7, 8).** Run every guard test file unchanged, one run, in the foreground:
   `timeout 900 pnpm --filter @aom/runner exec vitest run test/devops-guard test/codex-devops-guard-real`. Expect the
   15,060 existing tests green plus the new ones. The everyday-commands fixture
   (`test/fixtures/devops-normal-commands.txt`) is read by `devops-guard.test.ts` and must stay fully allowed. The
   existing test that needs the case reading is `x=declare; echo $(case a in a) $x -i n;; esac); read n < f`. No
   existing test failed when braces were always masked (3.2.3), but keep the brace exception as the card asks.

## 7. Documentation (R6): docs/security/devops-guard-limits.md, row "Writers into an integer variable" (line 120)

1. Replace the sentence "A `$'…'` or `$"…"` word keeps its `$` and its escapes are not decoded, so it still counts as a
   word built at run time (`$'decl\x61re' -i n`, `declare $'-\x69' n` make every name count)." with:

   > GWP-766: a quoted word and a substitution are read as one word where they stand, and what they hold is read once
   > more as a line of its own. A quoted or escaped operator character among the operands (`declare -i ';' n`,
   > `declare -i "a|b" n`, `declare -i \( n`), a command or process substitution, backticks and an array value
   > (`declare -i $(echo x) n`, `declare $(echo -g) -i n`, `declare -i <(:) n`, `declare -i a=(1) n`) no longer end the
   > declaration, also inside a `case` branch and in `eval` and `trap` strings. A substitution ends at its real `)`, also
   > after the `)` of a case pattern inside it. `$'…'` is decoded as bash decodes it (`eval $'declare\x20-i\x20n'`,
   > `$'decl\x61re' -i n`), and `$"…"` is read as `"…"`. A `trap` string's first word counts as a command word, like an
   > `eval` string's.

2. In "Over-refused", add: a data string that holds an operator character is read again as a script, so a run-time
   command word with a run-time argument after an operator inside it makes every name count
   (`echo "x; $cmd $arg"; read -r l < f`), and `$((…))` among the operands of a declaration makes every name count.

3. In "Not covered", remove "a quoted operator character among the operands (`declare -i ';' n`); the escapes of `$'…'`
   (`eval $'declare\x20-i\x20n'`);".

## 8. Acceptance criteria → design → test

| Acceptance criterion | Design | Test (section 6) | Measured |
|---|---|---|---|
| every form refused (quoted/escaped operator, quoted value holding one, `$( )`, `<( )`, `>( )`, backticks, `a=( )`, `$'…'` with `\x20`) | 4.1 rows 1-3 and 5, R1 in `wordValue` | 1, 2 | 0 of 2,556 allowed |
| each for declare/typeset/local, before and after the flag, top level, function, eval, trap | 4.1, `trap` wrapper | 1, 3 | included above |
| 943-line set (or equivalent) refused in full | 4.1 | 1 (about 2,550 generated, bash-verified shapes) | 0 allowed |
| 2,304 redirection lines stay refused | redirection branch unchanged, process-substitution target via `substitutionEnd` | 4, existing GWP-760 tests | 0 of 1,504 allowed |
| while-read counter, git log `--format` with a quoted pipe, integer from a substitution then a read stay allowed | `: ` before a value's extra line; `n=$_` stays an assignment | 5 | allowed |
| no existing guard test changed, all pass | — | 6 | 15,060 passed |
| everyday fixture and normal loop lines: no new refusal | `: ` before a value's extra line | 5, 6 | 0 of 1,590 newly refused |
| braced-expansion test and case-pattern test pass unchanged | braces kept when the value holds `${`; `substitutionEnd` | 6 | pass |
| limits document matches | 7 | review | — |
| backlog 89adc0bf, 88eec255, 10f8eef0 closed | — | the BA at finalize | — |

## 9. Deviations from the card's text, and why

- **R3, the `case` exception.** It is replaced by `substitutionEnd`, which finds the real end of a substitution that
  holds a case. The constraint "keep today's reading for text containing case" exists to keep the existing case test
  green; it stays green. The card's exception leaves `case a in a) declare -i <(echo x) n;; esac; read n < f` and two
  other bash-verified lines allowed (3.2.2), and the ledger rule for this group is "missed = 0".
- **R2/R4, the extra line of a quoted value or array value starts with `: `.** Without it, three normal loop lines
  allowed today are refused (3.2.1), which the acceptance criteria forbid.
- **`trap` in `INT_SCAN_WRAPPERS`.** One word, on the integer-scan path. It closes `x=declare; trap "$x -i ';' n" DEBUG`
  (allowed today, bash runs it) and changes no other measured verdict.
- **Backtick in the mask.** The card lists `; & | ( ) [ ] { }` and newline. A backtick left in place ends the operands
  the same way.

## 10. Recommendation

Build section 4.2 as written. It is the card's rule with three small changes, and each change has a measured reason.
About 110 lines change in guard.ts, about 200 lines of tests are added in one test file, and one table row of the
limits document changes. No other package changes.
