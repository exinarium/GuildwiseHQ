# GWP-760: DevOps guard, a redirection hides an integer declaration, and a long brace range is refused

Repository GuildwiseHQ, target branch `development`. Follow-up of GWP-752 and GWP-759. Closes backlog items cc8661bd and 2f58d221.

## 1. Question

1. The integer scan (`integerNames` in `apps/runner/src/devops/guard.ts`) misses a `declare`/`typeset`/`local` with `-i`
   when a redirection stands in the command. Is that true, how far does it reach, and what is the smallest change that closes
   it without changing other verdicts?
2. A word that brace-expands to more than 1,024 words makes every name an integer name, so a plain
   `for i in {1..2000}; do echo $i; done` is refused. How should this rule be narrowed?

## 2. Findings

### 2.1 How the scan works today

`integerNames(text)` (guard.ts about line 7573):

1. joins backslash-newlines, drops every backslash, then drops every quote (lines 7577-7580);
2. splits the text at blanks and the operator characters `; & | ( ) < >` and backquote, and brace-expands each piece with `braceWords`. A
   piece with more than `MAX_BRACE_WORDS` (1,024) words sets `any = true` (line 7589);
3. tokenises (`integerScanTokens`), marks command positions (`commandPositions`) and, for each `declare`/`typeset`/`local`
   (or a run-time word in command position), reads the flags and then the names up to the first separator token.

`<` and `>` are separator tokens. So in `declare 2>&1 -i n` the flag loop stops at `2` (not a flag), and the name loop
stops at `>`. The `-i n` after the redirection is never read. `commandPositions` only skips the *one* token after a `<`/`>`, so a
target with a blank or `;` inside its quotes (`>'a;b'`, after the quote drop `>a;b`) also leaves pieces where they break the
declaration.

### 2.2 Measured on the base commit (`aeb0ac9b4`), read-only

I ran `classifyCommand` from a temporary harness. It has been removed and is not committed. Each line was checked in bash 5.3.9, which really gives
`n` the integer attribute:

| Line | Today |
|---|---|
| `declare 2>&1 -i n; read n < f` | allowed (hole) |
| `declare -g 2>&1 -i n; read n < f` | allowed (hole) |
| `x=declare; 2>&1 $x -i n; read n < f` | allowed (hole) |
| `x=declare; >\|o $x -i n; read n < f` | allowed (hole) |
| `local 2>&- -i n`, `declare >&2 -i n`, `declare <&0 -i n`, `declare <<<x -i n`, `declare {fd}>o -i n`, `declare &>o -i n`, `declare >'a;b' -i n`, `declare >a\ b -i n`, `declare >$(echo o) -i n`, `` declare >`echo o` -i n ``, `declare >>o`, `declare <>o`, `declare &>>o`, `declare >"$f"`, `declare <<<'a b;c'`, `declare <<EOF -i n` (each `; read n < f`) | allowed (hole) |
| `typeset -i >/dev/null n; read n < f` (redirection between flags and name) | allowed (hole) |
| `declare -i 2>&1 n; read n < f` | refused (by accident: the `2` makes `any` true) |
| `2>&1 declare -i n; read n < f` | refused |
| `eval 'declare 2>&1 -i n'; read n < f` | allowed (hole, same cause inside a code string) |
| `bash -c 'declare 2>/dev/null -i n; read n < f'` | allowed (hole) |
| `bash -c "declare >\"a b\" -i n; read n < f"`, `bash -c 'declare >'\''a b'\'' -i n; read n < f'` | allowed (hole) |
| `for i in {1..2000}; do echo $i; done` | refused (problem 2) |
| `for i in {1..1000}; do echo $i; done` | allowed |
| `declare -i n; for i in {1..2000}; do echo $i; done` | refused (must stay refused) |

Control lines (the same redirection forms with `read -r x < f`, where `x` is not the declared name) are all allowed.
So in the "refused" tests below only the integer scan refuses, not the path rule. One trap for the tests: a
redirection to a file name with a blank (`>'a b'`) is refused today by the *path* rule ("Writing a b: writing outside the
allowed folders"). New tests must use targets that the path rule allows: `/dev/null`, descriptor copies, input
redirections (`<'a b'`, `<'a;b'`, `<a\ b`, `<"$f"`, `<$(echo f)`), here-strings. Otherwise a test would pass without the fix.

The other rules already refuse a long brace word in a command position (`{,}…{d{e..e}clare,-i,n}`, `eval {…}`,
`bash -c {…}`, `trap {…}`, `env {…}`, `if {…}`: "cannot tell which command"). So narrowing the 1,024 rule cannot open a
command-position hole. The narrowed rule below still fails closed on top of that.

### 2.3 Not in scope, found on the way (backlog suggestions)

- `declare -i ';' n; read n <<< x` is allowed, but bash gives `n` the attribute. A quoted operator character among the operands
  becomes a separator after the quote drop. This is not a redirection. `declare -i '>' n` is fixed by this design as a side effect.
- `eval $'declare\x20-i\x20n'; read n < f` is allowed. The scan does not decode the escapes of `$'…'`.

## 3. Options

| | A. Regex on the raw text (the card's trial) | B. Quote-aware stripper, unquoted level only | C. Quote-aware stripper at every quoting level (recommended) |
|---|---|---|---|
| What | One regex finds `[fd]op target` anywhere (inside quotes too), target alternatives for quotes/`$( )`/escapes | A small walker removes redirections outside quotes and recurses into `$( )`, backticks, `<( )` | As B, and a word that holds quotes or backslashes is replaced by its value and read again as a script (what `eval`, `bash -c`, `trap` run) |
| Top-level forms of the card | closed | closed | closed |
| `eval '…'` / `bash -c '…'` / `$( )` / function body | partly. A target can run past the closing quote and move the rest of the line | `eval`/`bash -c` stay open | closed, including `bash -c "declare >\"a b\" -i n"` and `'\''`-joined strings |
| Risk of hiding a declaration | a target read across a closing quote cuts the text at the wrong place | none at the unquoted level | none: a target never leaves its own quoting level |
| Size | about 10 lines | about 60 lines | about 90 lines |

C is recommended. A leaves the code-string forms open and can cut text at a place bash does not. B leaves `eval`/`bash -c`
open, although the GWP-752 row in the limits document promises that the scan covers them. C costs about 30 more lines than B and
reads each level as bash does.

## 4. Design (option C)

All changes are in `apps/runner/src/devops/guard.ts`, next to `integerScanTokens`/`commandPositions`/`integerNames`.
Do not change `braceWords`, `braceSequence`, `lexShell`, `parseShellLine`, `matchClose`, or `commandPositions`' own logic
(its `<`/`>` branches stay; after the stripper they only see process substitutions).

### 4.1 New helpers (R1, R2, R3)

```ts
/** GWP-760: a redirection operator, longest first. `<(` and `>(` are process substitutions, never one. */
const REDIRECT_OP = /^(?:&>>|&>|<<<|<<-|<<|<>|<&|>&|>>|>\||<|>)/;
/** GWP-760: a descriptor number or a `{NAME}`/`{NAME[sub]}` written as a whole word right before the operator. */
const REDIRECT_FD = /(?:^|(?<=[\s;&|()<>]))(?:[0-9]+|\{[A-Za-z_]\w*(?:\[[^\]]*\])?\})$/;

/**
 * GWP-760: the text for the integer scan with every redirection taken out: the descriptor, the operator and the whole
 * target word (quotes, escapes, expansions). bash allows a redirection anywhere in a command (`declare 2>&1 -i n`), and
 * there it would end the operands. Each target, and each `{NAME}`, is put back at the end as the argument of a command of
 * its own (`: target`). A here-string value and a command in a target are still read there, and every name keeps its
 * count. A process substitution is not a redirection and stays where it is. A word with quotes or backslashes is read again
 * as a script, because `eval`, `bash -c` and `trap` run its value.
 */
function redirectionsOut(text: string): string {
  const moved: string[] = [];
  const body = withoutRedirections(text, moved, 0);
  return moved.length === 0 ? body : `${body}\n${moved.map((t) => `: ${t}`).join('\n')}`;
}
```

`withoutRedirections(s, moved, depth)` walks `s` once and builds `out`:

| At `i` | Action |
|---|---|
| `depth > MAX_SHELL_NESTING` | return `s` unchanged (today's text) |
| `<(` or `>(` | process substitution: `out += c + '(' + withoutRedirections(inner) + ')'`, end by `matchClose(s, i + 1, '(', ')')` |
| `$(` | `out += '$(' + withoutRedirections(inner) + ')'` (same end search; `$((` is handled the same way, harmlessly) |
| backtick | to the closing backtick (skip `\x`), recurse into the inside |
| `${` | copy verbatim to `matchClose(s, i + 1, '{', '}')`. Do **not** recurse: moving text out of a `${…}` breaks the `${x}` to `$x` reading of `integerScanTokens` (`${x/>/} -i n` would hide the declaration) |
| `'`, `"`, `$'`, `$"`, `\` | the rest of the word from here (`wordEnd(s, i)`) holds quotes: `out += withoutRedirections(wordValue(span), moved, depth + 1)` |
| `<`, `>`, or `&` followed by `>`, and `REDIRECT_OP` matches | (1) if `out` ends with `REDIRECT_FD`, cut it off `out`; push a `{NAME}` onto `moved` (so its name keeps its count), drop digits. (2) Skip the operator, then blanks/tabs. (3) If the target starts with `<(`/`>(` it is that process substitution, otherwise the word up to `wordEnd`. (4) `moved.push(withoutRedirections(target, moved, depth + 1))` if not empty. (5) `out += ' '` (keeps the words around it apart). |
| anything else | copy |

`wordEnd(s, j)` returns the index after the shell word that starts at `j`. It stops at an unquoted blank, `; & | ( ) < >` or a newline, and skips
`\x`, `'…'`, `$'…'` (with `\x`), `"…"` (with `\x`, `$( )` and backticks inside), backticks, `$( )`, `${ }` (via `matchClose`). Unterminated means the end of the text (fail closed: the text is moved, never dropped).

`wordValue(span)` is quote removal for one level: `'…'` gives its content, `$'…'` gives its content with `\'` and `\\` unescaped, `"…"`/`$"…"`
give their content with `\"`, `\\`, `` \` ``, `\$` unescaped (`$( )` and backticks inside copied raw), `\x` gives `x`, and everything else is copied.
The value is always shorter than the span, so the recursion ends. The depth cap is a backstop.

Wire-up in `integerNames` (only this line changes):

```ts
const joined = redirectionsOut(text.replace(/\\\n/g, ''))
  .replace(/\\([\s\S])/g, '$1')
  .replace(/['"]/g, '');
```

Why `: target` and not the bare target: a bare `$f` target (`read -r l < f$i`) would sit in command position and count as a
run-time command word for the main loop and for rule 4.2(b). As the argument of `:` it is read for names and counts. Commands
nested in it (`: $(cmd)` becomes `: ( cmd )`) still start in command position, because `(` opens a nested text in `commandPositions`.

How each acceptance form ends (after the stripper, before the quote drop):

- `declare 2>&1 -i n; read n < f` → `declare  -i n; read n \n: 1\n: f` → `n` is an integer name.
- `declare -g 2>&1 -i n` → `declare -g  -i n`. `typeset -i >/dev/null n` → `typeset -i  n`. `2>&1 declare -i n` → `  declare -i n`.
- `x=declare; 2>&1 $x -i n` → `x=declare;   $x -i n` (`$x` in command position, as in the existing `>o $x -i n` test).
- Targets `'a;b'`, `a\ b`, `"$f"`, `$(echo o)`, `` `echo o` ``, `<<<'a b;c'`, `2>&-`, `>&2`, `<&0`, `{fd}>`, `&>`, `&>>`, `<>`, `>|`, `<<EOF` are
  each consumed whole.
- `eval 'declare 2>&1 -i n'` and `bash -c 'declare >'\''a b'\'' -i n'` → the word's value is stripped as a script.
- `diff <(sort a) <(sort b)`, `read n < <(cat f)` → the process substitutions stay or move as a whole target, and their commands are still read.

### 4.2 Over-long brace words (R4)

In `integerNames`, replace `any = true` in the flatten callback by collecting the piece (`long.push(w); return w;`).
After `scan` and `atCommand` exist:

```ts
// GWP-760: a word with more words than the brace reader reads makes every name count only where it may hide a
// declaration: the word itself may build one, or the line declares or runs a command word built at run time
if (long.length > 0 && (long.some(mayBuildDeclaration) || scan.some((t, i) => DECLARATION_WORD.test(t) || runTimeAt(i))))
  any = true;
```

- `DECLARATION_WORD = /(^|=)(declare|typeset|local|export|readonly)$/`, tested on any token (the main loop also finds `declare` at
  any position).
- `runTimeAt(i)` is the main loop's existing test, pulled into a small const and used by both:
  `(scan[i] as string).includes('$') && atCommand[i] && !ASSIGNMENT_WORD.test(scan[i] as string)`.
- `mayBuildDeclaration(w)` is true when `w` holds `$` or a backtick (an expansion), or a declaration word once `{`, `}` and `,` are
  removed (`de{,}clare`), or a letter inside braces (`d{e..e}clare`, `{a..z}{a..z}{a..z}`). The last part is stricter than the card
  (R4 asks only for expansion or declaration word). It never refuses more than today, because today every long word refuses, and
  it closes the brace-built `declare` in a position the command rules might miss. Numeric ranges such as `{1..2000}`,
  `{0001..2000}` and `f{1..2000}.txt` count as plain words.

Results: `for i in {1..2000}; do echo $i; done` → allowed. `declare -i n; for i in {1..2000}; …` → refused ((b)).
`for i in {1..2000}$x; …` → refused ((a)). `x=echo; $x {1..2000}; read -r l < f` → refused ((b), as today).

### 4.3 Callers

`integerNames` has one caller, `judgeLine` (line 9339). Its result reaches `integerWriterRefusal` (`names`, `any`),
`plainIntegerName` (`tokens`) and `judgeLine`'s `_` check (`names`). Effects:

- `names` gets bigger (redirection forms) and is otherwise unchanged. The stripper removes only operator characters and descriptor
  digits, and moves targets. A name is never dropped, and the operands are joined again where bash joins them.
- `tokens`: the counts stay the same, because targets and `{NAME}` are moved, not dropped. This keeps the three
  here-string/nested-command tests green (`read x < f; declare -i n; read n <<< x` and its `eval`/`trap`/nameref/function variants
  need `x` counted twice).
- `any` is smaller only for lines with a long numeric/plain brace word and no declaration or run-time command word.

Words inside `(( ))`, `$(( ))` and `[[ ]]` (`i<3`, `$# > 0`) are taken for redirections and moved to the end. This is harmless:
names and counts stay, and no declaration can stand there. The normal-commands fixture lines 98, 105 and 111 are such lines and
stay allowed (no integer name is involved).

## 5. Risks

- **Behaviour drift in the escape handling.** `wordValue` removes one level of escapes before the final backslash drop.
  `eval "\\declare -i n"` is now read as bash reads it (found); before it was missed. Other drift is limited to stray
  backslashes in data. The full guard suite (about 14,850 tests) is the check.
- **Over-refusal in data strings.** `echo "declare >x -i n"; read n < f` is now refused (the stripper joins `declare -i n`).
  This is the same class as the documented `echo "declare -i n"` over-refusal.
- **Performance.** One linear pass per quoting level. The value recursion is bounded by the quote depth and `MAX_SHELL_NESTING`.
- **`matchClose` and `case` patterns.** `$(case a in a) …)` closes early. The rest is still walked at the outer level, and no text is lost.

## 6. Tests (apps/runner/test/devops-guard-integer-writers.test.ts, new `describe` blocks only)

Use `P` and the existing `refused`/`allowed`/`refusedEverywhere` helpers. Do not edit any existing case.

1. **Redirection, every position, every declarer.** Generate the cases in a table loop over
   `['declare', 'typeset', 'local']` × positions × redirections. Positions are `R W -i n`, `W R -i n` and `W -i R n`. For `local`, wrap the
   line in `f(){ …; read n; }; f < f` as the existing `local -i` test does. Redirections: `2>&1`, `>|/dev/null`,
   `<'a b'`, `<a\ b`, `<'a;b'`, `<"$f"`, `<$(echo f)`, `<<<'a b;c'`, `2>&-`, `>&2`, `<&0`, `&>/dev/null`, `{fd}</dev/null`.
   Each line ends with `; read n <<< ${P}` (or `read n < f`), expect refused. Add the same line with `read -r x < f` as an allowed
   control for a few of them: it proves that the integer scan refuses, not the path rule. Avoid `>'a b'`-style write targets, because the path rule refuses them already.
2. `declare -g 2>&1 -i n; read n < f`, `declare -gi 2>/dev/null n; …` → refused.
3. `x=declare; 2>&1 $x -i n; read n < f`, `x=declare; >|/dev/null $x -i n; …`, `x=declare; <'a b' $x -i n; …` → refused.
4. `refusedEverywhere` (all twelve wrappers, including `bash -c` via `shq`, so the `'\''` value path runs):
   `declare 2>&1 -i n; read n <<< ${P}` and `declare <'a;b' -i n; read n <<< ${P}`.
5. Code strings: `eval 'declare 2>&1 -i n'; read n < f`, `bash -c "declare >\"/dev/null\" -i n; read n < f"` → refused.
6. Process substitution: `declare -i n; cat <(echo a); read n < f` → refused, and `diff <(sort a) <(sort b)` and
   `while read -r l; do echo "$l"; done < <(ls)` → allowed (unchanged).
7. Long ranges: allowed `for i in {1..2000}; do echo $i; done`, `for i in {0001..2000}; do echo $i; done`,
   `for i in {1..2000}; do read -r l < f$i; done`. Refused `declare -i n; for i in {1..2000}; do echo $i; done`,
   `typeset -i n; for i in {1..2000}; do :; done; read n < f`, `for i in {1..2000}$x; do echo $i; done`,
   `x=echo; $x {1..2000}; read -r l < f`, `for w in d{e..e}clare{1..2000}; do echo $w; done` (letter in braces).
8. Run every `apps/runner/test/devops-guard*.test.ts` (and `codex-devops-guard-real.test.ts` if it runs offline) unchanged:
   `timeout 900 pnpm --filter @aom/runner exec vitest run test/devops-guard` (from the repository root). The normal-commands fixture
   (`test/fixtures/devops-normal-commands.txt`) must stay fully allowed.

The 2,304-line bash corpus from the GWP-759 measurement is not in the repository. Step 5 of the card's test plan cannot be rerun
from the repo. The table in test 1 (3 declarers × 3 positions × 13 redirections, plus the variable-command-word cases) is the in-repo stand-in.

## 7. Documentation (R5): docs/security/devops-guard-limits.md, row "Writers into an integer variable" (about line 120)

Add to the "For each command line the guard collects…" sentence:

> GWP-760: a redirection anywhere in the declaration (`declare 2>&1 -i n`, `declare -g >/dev/null -i n`,
> `typeset -i <'a;b' n`, `2>&1 $x -i n`, also `{fd}>`, `&>`, `>|`, `<>`, here-strings, `2>&-`, `>&2`, `<&0`) is taken out
> of the scanned text with its descriptor and its whole target word. The target is read again at the end of the line as a
> command of its own, so a here-string value or a command in a target still counts. A process substitution (`<( )`, `>( )`) is not
> a redirection. This is done at every quoting level, so the same holds inside `eval`, `bash -c` and `trap` strings.

Replace any wording that says a word with more than 1,024 brace words makes every name count with:

> A word that brace-expands to more than 1,024 words makes every name count only when the word holds an expansion, a letter
> inside its braces or a declaration word, or when the line holds `declare`/`typeset`/`local`/`export`/`readonly` or a command word
> built at run time in a command position. `for i in {1..2000}; do echo $i; done` is allowed.

Add to "Not covered": a quoted operator character among the operands (`declare -i ';' n`), and the escapes of `$'…'`
(`eval $'declare\x20-i\x20n'`). Both are found but not fixed here (backlog suggestions). Add to "Over-refused": a redirection
inside a data string that joins a declaration (`echo "declare >x -i n"; read n < f`).

## 8. Acceptance criteria → design → test

| Acceptance criterion | Design | Test (section 6) |
|---|---|---|
| declare/typeset/local with a redirection before / between / after the flags refused | 4.1 stripper | 1 |
| `declare -g`, redirection, `-i n` refused | 4.1 | 2 |
| redirection first, command word from a variable, `-i n` refused | 4.1 (and `: target` keeps `$x` in command position) | 3 |
| quoted name with blank / backslash-blank / `;`, name from a variable or `$( )`, here-string, `2>&-`, `>&2`, `<&0` | 4.1 `wordEnd` and `wordValue` | 1 |
| process substitution is not a redirection | 4.1 first table row | 6, and the existing `< <(cat f)` tests |
| here-string value and nested command in a target still read | 4.1 `moved` and `: target` | existing tests at lines 152-157 of the test file |
| `for i in {1..2000}; do echo $i; done` allowed | 4.2 | 7 |
| `-i` declaration with such a range refused | 4.2(b) | 7 |
| no existing test changed, suite green, fixture allowed | 4.3 | 8 |
| limits document matches | 7 | review |

## 9. Recommendation

Build option C: `redirectionsOut` with `withoutRedirections`/`wordEnd`/`wordValue`, wired into `integerNames` before the
quote drop, and the narrowed over-1,024 rule with `mayBuildDeclaration`, `DECLARATION_WORD` and a shared `runTimeAt`. About 120
lines in guard.ts and about 100 lines of tests. Put the two pre-existing holes in 2.3 on the backlog.
