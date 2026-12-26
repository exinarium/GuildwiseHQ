# GWP-726: DevOps guard: read `(( ))` and `$(( ))` as arithmetic, not as subshells

Design report. Repository GuildwiseHQ, `apps/runner` (guard, tests, fixture) and `docs/security/devops-guard-limits.md`.

**Revision 2 (assumption review after GWP-723 landed, base `ec68af642`).** The first version was written before GWP-723
landed and without a checkout. This version is checked against the landed code: every line number below is from
`ec68af642`, and the verdicts quoted as "today" were produced by running `classifyCommand` on that commit. What
changed from revision 1 is listed in section 11. The most important change: six existing `SUBSHELL_FORMS` `((cmd))`
rows are valid arithmetic (`((su - root))`, `((fdisk /dev/sda))`, …), so a pure arithmetic reading of a bare `((`
would break them. A bare `(( ))` read as arithmetic now also keeps every refusal of its command reading that names a
program (4.4b).

## 1. The question

The guard lexes `(( expr ))` and `$(( expr ))` as nested subshells and judges the inside as a command. Normal
arithmetic is refused as a result. Checked on `ec68af642`:

| Line | Today |
|---|---|
| `if (( $# > 0 )); then echo y; fi` | refused, `command_unknown` (`$#`) |
| `echo $(( (1+2)*3 ))` | refused, `command_unknown` (`*3`) |
| `echo $(( a[1] + 2 ))` | refused, `command_unknown` (`a[1]`) |
| `x=$(( ${#arr[@]} - 1 ))` | refused, `command_unknown` (`${#arr[@]}`) |
| `echo $((a)+(b))` | refused, `shell_syntax` (an unexpected `(`) |
| `(( x >= 3 ))` under the `off()` config | refused, `paths` (a redirect to the file `=`) |

How can the guard read real arithmetic as arithmetic, without ever letting through a command that a shell would run?

## 2. Findings

### 2.1 How the shells read these forms (checked with bash 5.3.9 and dash)

| Text | bash | dash |
|---|---|---|
| `$(( (1+2)*3 ))`, `$(((1)+(2)))`, `$(( (1) ))` | arithmetic | arithmetic |
| `$((echo hi))` | arithmetic error, nothing runs | arithmetic error |
| `$((echo ran) )` | **command substitution**: prints `ran` | |
| `$(( (1)) )` | **command substitution**: runs the command `1` | |
| `$((a)+(b))` | command substitution whose text `(a)+(b)` is a syntax error: nothing runs | error, nothing runs |
| `$((printf X)\|(cat))` | **command substitution**, a pipeline: `printf` runs | |
| `$((printf X)+(cat))`, also `*`, `,`, `==`, `?:`, ` -` after the `)` | syntax error, nothing runs | |
| `((printf RAN))` at command position | arithmetic error, nothing runs | **runs `printf`** |
| `((echo a); (echo b))` | nested subshells: prints `a`, `b` | |
| `(( 1 > 0 )) foo` | syntax error; the `-c` line does not run | |
| `x='a[$(printf RAN)]'; (( x ))` | **runs `printf`** (a value is evaluated as an expression, its subscript expanded) | |

Bash's rule for both forms: after `$((` or a bare `((`, the **second** `(` must be matched by a `)` that is
**immediately** followed by the final `)`. Then it is arithmetic; otherwise bash re-reads the text as a command
substitution or as nested subshells. `$((a)+(b))` is therefore not arithmetic in bash, but no shell runs a command
from it (rule R2 in 4.3).

### 2.2 The guard on `ec68af642` (GWP-723 landed)

- `matchClose(text, from, open, close)` (guard.ts:347): counts nested pairs, skips backslash pairs and quoted runs,
  returns `text.length` when there is no match. No side effects. It does **not** skip backticks.
- `lexShell(text, start, nested, lenient, depth, flat = false)` (387): positional parameters. `parseShellLine(line,
  opts: { lenient?, flat? })` (1155) already takes an options object.
- `readSub(open)` (670): runs a nested `lexShell` from `open + 1` to find the closing `)`, calls `fail(inner.error)`
  **first**, then `subs.push(text.slice(open + 1, inner.end))`; GWP-723 adds `arith.push(…)` for `$((` (675). Called
  for unquoted `$(` (896), `$(` in double quotes (793), `<(`/`>(` (909) and inside `readGroupWord` (723, 735).
- `${ … }` is plain word text, scanned character by character, so a `$(` inside it reaches `readSub` (checked:
  `: ${a[$(ssh h)]}` is refused `off_workstation`). `readDollarArith` (679) records `$[ ]` and `${ }` arithmetic.
- The `atCommand()` branch for `(` (933): `endSeg()`, then GWP-723's capture for `((`
  (`arith.push(text.slice(i + 1, matchClose(text, i, '(', ')')))`, 936-937), then `openFrame(true)`. A recorded
  arithmetic text stays for the next segment pushed (604).
- `for ((…))` is one word (`spacedOk`, 947-956) and captured by GWP-723. Not changed here.
- `judgeParsed` (6810) does, for **every** segment and before `judgeSegment`: `gitSessionArithSeg(seg)` (6838), then
  `judgeLine(inner, here, lenient)` for each `seg.subs` entry (6841), then the heredoc bodies. `here` is a spread of
  the incoming `Ctx`, so anything on it (such as a dialect) reaches the substitutions unchanged.
- `judgeSegment` (6375): redirect checks, `CODE_VAR_DEFAULT`, `SHELL_ENV_DEFAULT`, then
  `gitSessionWriter([], seg) ?? gitSessionArithSeg(seg)` (6392), then the assignments in front, then
  `if (k >= seg.words.length)` (6403: no command word, redirects judged as those of `:`), then the command-word rules
  (6431 on; 6436 refuses a command word holding `(`, `)` or a backtick).
- `judgeLine` (6788) parses twice when the line is wrapped: `parseShellLine(line, { lenient, flat })` (6795) and the
  flat pass (6803).
- `sameShell` (2743) / `childShell` (2750) as before GWP-723. `childShell` resets vars and traps; neither knows a
  shell dialect. `classifyCommand` (6909) builds the top `Ctx` at 6954 (and at 6928, 6969 for the install and
  approval passes).
- The real shell: Claude Code's Bash tool runs the user's shell (bash, or zsh on macOS); the opencode guard shell
  execs the box's bash (`box/guard-shell.ts`); `realShellPath()` (`sandbox/harness-sandbox.ts:609`) falls back to
  `/bin/sh` only on a host with no bash at all. Section 4.4b removes the risk of that edge.

### 2.3 The existing `((cmd))` rows (checked)

`SUBSHELL_FORMS` (`apps/runner/test/devops-guard.test.ts:235`) has `['((cmd))', (cmd) => \`((${cmd}))\`]`, run with
every refused row of `rows` (31-174), expecting the **same rule and reason** as the plain command. Six of those rows
are valid arithmetic with an operator (names separated by `-` and `/`):

`su - root`, `fdisk /dev/sda`, `wipefs -a /dev/sdb`, `rmdir /home/u/Documents`, `rm -rf /tmp`,
`rm -rf /home/u/src/my-repo`.

Bash evaluates `((su - root))` as arithmetic, so a pure arithmetic reading at the top level (dialect bash) would
allow these and break six rows. The card's decision is to keep the rows exactly as they are. Revision 1 assumed no
row was valid arithmetic; that is wrong. Section 4.4b keeps them refused with the same rule and reason. All other
refused rows are not arithmetic (two operands side by side, quotes, `.`, `~`, a trailing operator) or are a lone word
(`passwd`, `visudo`), which keeps today's reading by rule 5 of 4.2.

## 3. Options compared

| | A. Regex the line for `$((`…`))` and blank it out | B. Lexer decides per form, strict arithmetic check, dialect for bare `((`, inside's command parts judged by the existing judge (recommended) | C. Judge both readings always, refuse if either refuses |
|---|---|---|---|
| Matches bash's rule (`$((cmd) )`, `((a); (b))`, `$(( (1)) )`) | no | yes, second-paren rule | yes |
| Shell dependence of bare `((` | no | yes, `Ctx.dialect` | n/a |
| Fixes the five false refusals | partly | yes | no: the command reading still refuses them |
| Keeps the `((cmd))` rows | n/a | yes, with 4.4b | yes |
| Commands inside (`$( )`, backticks, `a[$(cmd)]`, any depth) | must re-implement | the existing lexer and judge (`: <piece>` lines) | yes |

B. For a bare `((` it borrows from C only the part that matters: a refusal of the command reading that names a
program is kept (4.4b); refusals that are only an artefact of reading arithmetic as a command (`command_unknown` for
`$#`, `shell_syntax`, a "redirect" made by `>`) are not.

## 4. Design

All product code is in `apps/runner/src/devops/guard.ts`. No exported signature changes: `parseShellLine` gets one
more optional key in its existing options object; `lexShell` is internal.

### 4.1 The dialect (`Ctx.dialect`)

```ts
interface Ctx {
  …
  /**
   * GWP-726: the shell that runs this line, when the guard knows it is bash, zsh or ksh. Only these read a bare
   * `(( … ))` as arithmetic; undefined (sh, dash, any other or unknown shell) keeps the command reading.
   */
  dialect?: 'bash' | 'zsh' | 'ksh';
}

/** GWP-726: the dialect of a shell program named by `prog` (a base name), or undefined. */
const dialectOf = (prog: string): Ctx['dialect'] =>
  prog === 'bash' || prog === 'zsh' || prog === 'ksh' ? prog : undefined;
```

- `classifyCommand`: the three `Ctx` literals (6928, 6954, 6969) get `dialect: 'bash'`. `switchRefusal`'s literal
  (6945) does not judge a line; leave it.
- `sameShell(c)` keeps it (spread). `childShell(c)` sets `dialect: undefined`, so every launcher, stdin-fed shell,
  `watch`, `script -c`, `su -c`, `env -S`, unknown launcher (GWP-692) keeps today's reading.
- `shellVerdict`: where the `-c` string is judged with `childShell(c)`, pass
  `{ ...childShell(c), dialect: dialectOf(baseName(prog)) }` (the program name it already resolved). So `bash -c`,
  `/bin/bash -c`, `env bash -c`, `command bash -c`, `capsh -- -c` (judged as a synthetic `bash`) get `bash`;
  `zsh -c` → `zsh`; `ksh -c` → `ksh`; `sh -c`, `dash -c`, `busybox sh -c`, `mksh -c`, `ksh93 -c`, `rbash -c` →
  undefined. Exact base names only (fail closed).
- Substitutions: nothing to do. `judgeParsed` judges `seg.subs` with `here`, a spread of the incoming `Ctx`, so the
  dialect reaches them (2.2). Heredoc bodies also use `here`; a heredoc fed to a shell goes through the stdin rule
  (`childShell`, undefined).

### 4.2 The arithmetic check (new, pure, next to GWP-723's `arithWrite`)

```ts
/**
 * GWP-726: the command texts that the arithmetic expression `expr` runs (its `$( )`, backticks, `${ }` and nested
 * `$(( ))`, as written), or null when `expr` is not clearly arithmetic. Then the caller keeps the command reading.
 */
function arithPieces(expr: string): string[] | null
```

`expr` is the text **between** `((`/`$((` and the final `))`. It is clearly arithmetic only when all of this holds;
anything else returns null:

1. Anywhere in `expr`, **also inside pieces**: no newline, no `;`, no quote `'` `"`, no backslash, and no `#` except
   right after `$` or `${`, or right after a digit or letter (`16#ff`), so no comment can start. These are the
   characters where the guard's `matchClose`/lexer and bash could disagree about where a piece or the expression
   ends; a text with one keeps today's reading.
2. Outside pieces, only `[A-Za-z0-9_]`, space, tab, `( ) [ ]` and the operator characters
   `+ - * / % < > = ! ~ ^ & | ? : ,`.
3. Pieces, each skipped as one unit and counted as an **operand**: `$(…)` (also `$((…))`, end by `matchClose`), a
   backtick run (to the next backtick; an unterminated run → null), `${…}` (end by `matchClose` on `{ }`), `$name`, and
   `$` followed by one of `# ? $ ! - 0-9 * @`. A piece directly followed by `\w` or another piece is the same operand
   (`1$x`, `$a$b`). The texts of `$(…)`, backtick runs, `${…}` (it may hold `$(`) and nested `$((…))` are collected;
   `$name` and `$#` are not.
4. Tokens: numbers `[0-9][\w#]*`, identifiers `[A-Za-z_]\w*`, pieces; operators by longest match:
   `**= <<= >>= ** << >> <= >= == != && || ++ -- += -= *= /= %= &= ^= |=` and the single characters of rule 2.
5. Grammar, a two-state loop (`want operand` / `want operator`) with a paren stack and a `?` counter:
   - want operand: prefix `! ~ + - ++ --` (stay); `(` push (stay); operand → want operator.
   - want operator: postfix `++ --` (stay); `[`…`]` right after an operand (a subscript; its text must itself pass
     `arithPieces`, recursively, and its pieces are collected); any binary or assignment operator, `,` → want operand;
     `?` (count +1) → want operand; `:` (count −1, must stay ≥ 0) → want operand; `)` pop (must be non-empty) → want
     operator.
   - At the end: want operator, empty paren stack, `?` count 0.
6. At least one operator token. A lone operand (`(( x ))`, `((passwd))`, `$(( $n ))`) keeps today's reading.

Examples: `$# > 0` → `[]`; `(1+2)*3` → `[]`; `a[1] + 2` → `[]`; `${#arr[@]} - 1` → `['${#arr[@]}']`;
`a[$(ssh h)] + 1` → `['$(ssh h)']`; `` `ssh h` > 0 `` → `` ['`ssh h`'] ``; `a[ b[$(ssh h)] ] + 1` → `['$(ssh h)']`;
`su - root` → `[]` (see 4.4b); `ssh h` → null; `x; y` → null; `"n" > 1` → null; `$(echo ')') + 1` → null (quote).

### 4.3 `$((` in `readSub` (every shell)

`readSub` today runs the nested lexer, then `fail(inner.error)`, then records the text. Change it to:

```ts
const readSub = (open: number): number => {
  const inner = lexShell(text, open + 1, true, lenient, depth + 1, flat, arithCommand);
  const C = text.slice(open + 1, inner.end);
  // GWP-726: `$((E))` is arithmetic expansion; only the command texts inside it are judged
  const pieces =
    text[open - 1] === '$' && C.startsWith('(') && matchClose(text, open, '(', ')') === inner.end ? arithOf(C) : null;
  if (pieces) for (const p of pieces) subs.push(`: ${p}`);
  else {
    if (inner.error) fail(inner.error);        // today's reading, unchanged
    subs.push(C);
  }
  // GWP-723: `$(( ))` is also arithmetic (unchanged, in both readings)
  if (text[open - 1] === '$' && text[open + 1] === '(') arith.push(C);
  return inner.end;
};
```

```ts
/** GWP-726: the pieces of `C` = the text of `$( … )`, when bash (R1) or no shell (R2) reads it as arithmetic. */
function arithOf(C: string): string[] | null {
  // R1, bash's rule: `(` E `)` where the first `(` closes at the last character.
  if (matchClose(C, 0, '(', ')') === C.length - 1) return arithPieces(C.slice(1, -1));
  // R2: a command substitution that cannot run anything: every top-level group `( … )` of C is followed (after
  // spaces) by one of `+ - * / % ^ , ? : = ! ~` or ends C, and C is valid arithmetic. In bash the text after the
  // group is a syntax error (nothing runs); dash reports an arithmetic error; zsh/ksh evaluate it.
  if (C.endsWith(')') && groupsFollowedByArithOnly(C)) return arithPieces(C);
  return null;
}
```

- The nested lexer's error is dropped **only** when the text is arithmetic: `echo $((a)+(b))` fails there today with
  "an unexpected (" (the `shell_syntax` of AC1.5). Revision 1 missed this.
- The `matchClose(...) === inner.end` check makes sure the guard's lexer and the plain paren count agree on where
  `$((` ends; when they do not, today's reading stays.
- R2 exists only for `echo $((a)+(b))`. It excludes `| & ; < >`, digits and words after a group, so `$((cmd)|(x))`,
  `$((a); (b))`, `$((a)&(b))`, `$((a)>(f))`, `$((cmd) )` and `$(( (1)) )` keep today's reading.
- `: <piece>` is a synthetic line; `judgeLine` re-lexes it with the full lexer, so a `$( )` or backtick in the piece,
  a `$(` inside `${ }`, a nested `$(( ))` and an `a[$(cmd)]` at any depth are judged as anywhere else. Checked on
  `ec68af642`: `: $(echo hi)` and `` : `echo hi` `` are allowed, `: $(ssh h)` and `: ${a[$(ssh h)]}` are refused
  `off_workstation`.
- Callers of `seg.subs` outside `judgeParsed`: `substitutions()` (1176), `writeTargetsOf`'s walk (1777) and
  `stdinText` (3142). With arithmetic, they now see `: piece` lines (or none) instead of `(E)`: fewer false write
  targets, real ones inside pieces still found. `stdinText` still returns null for `echo $((1+2))` because the word
  is `dyn` (`take` marks a `$` word). `substitutions('… $((b) ) …')` (test at devops-guard.test.ts:454) is not
  arithmetic (R1 and R2 fail) and stays `(b) `.

### 4.4 Bare `((` at command position (only for a known bash, zsh or ksh)

`lexShell` gets a 7th positional parameter `arithCommand = false`, passed on to the nested `lexShell` in `readSub`.
`parseShellLine`'s options get `arithCommand?: boolean`. `judgeLine` passes `arithCommand: c.dialect !== undefined` in
**both** of its `parseShellLine` calls (6795 and the flat pass 6803). `scanVerdict`, `writeTargetsOf`,
`splitSegments`/`substitutions` keep the default (today's reading: it only finds more).

In the `atCommand()` branch (933), after `endSeg()` and GWP-723's capture (936-937), before `openFrame(true)`:

```ts
if (arithCommand && text[i + 1] === '(' && text[i - 1] !== '(') {
  const m = matchClose(text, i + 1, '(', ')');            // the `)` of the second `(`
  const E = text.slice(i + 2, m);
  const pieces = text[m + 1] === ')' ? arithPieces(E) : null;
  if (pieces) {
    take(i, m + 1);                                       // one word `(( E ))`, like `for ((…))`
    endWord();
    arithCmd = E;                                         // new segment field, reset in pushSeg
    for (const p of pieces) subs.push(`: ${p}`);
    i = m + 1;                                            // the loop's i++ moves past the final `)`
    continue;
  }
}
// otherwise: today's subshell reading, unchanged
```

New field (set from a lexer-local `let arithCmd: string | undefined`, copied into the segment in `pushSeg` and reset
there with the other fields):

```ts
export interface ShellSegment extends Segment {
  …
  /** GWP-726: the segment is a bash/zsh/ksh arithmetic command `(( E ))`; this is E. Its only word is `(( E ))`. */
  arithCmd?: string;
}
```

The rest of the line (redirections, `;`, `&&`, `|`, `)`, `then`, `do` …) is lexed as today. `atCommand()` is
`words.length === 0 && !inWord && …`, true after `if`, `while`, `then`, `do`, `!`, `{`, `(`, `;`, `&&`, `||`, `|`
and a newline (the reserved word is dropped from `words` in `endWord`, 628), as for a subshell today.

### 4.4b Judging an arithmetic-command segment

In `judgeSegment`, right after GWP-723's `gitWriter` check (6392-6393), before the assignments and the command-word
rules:

```ts
if (seg.arithCmd !== undefined) {
  // `(( 1 > 0 )) foo` is a syntax error in bash
  if (seg.words.length > 1)
    return refuse('shell_syntax', shellSyntaxText('a word after an arithmetic command `(( ))`'));
  // GWP-726: a program the command reading would start stays refused (the `((cmd))` rows, and a shell that is not
  // bash after all); what only comes from reading arithmetic as a command (`$#` as a command word, `>` as a
  // redirect, a parse error) does not count
  const asCommand = judgeLine(seg.arithCmd.replace(/[<>]/g, ' '), c);
  if (asCommand.decision === 'refused' && asCommand.rule !== 'command_unknown' && asCommand.rule !== 'shell_syntax')
    return asCommand;
  // its redirects as those of `:` (as 6403-6406 do for a segment without a command word)
  return seg.redirects.length === 0
    ? ok()
    : judgeSegment({ ...seg, arithCmd: undefined, words: [':'], rawWords: [':'], dyn: [false], glob: [false] }, c);
}
```

- `c` as it is (not `sameShell`/`childShell`): today's reading judges the inside with the same `here`, so the rule
  **and reason** equal the plain command's, as the `((cmd))` rows require. `E` is shorter than the line, so the
  recursion ends.
- `<` and `>` become spaces: in valid arithmetic they are operators, and as redirects they would only yield artefact
  refusals (`paths` "Writing 2" for `(( x > 2 ))` under `off()`, checked). `E` holds no quotes, so the replacement
  cannot change a quoted text; a `<`/`>` inside a piece only changes this extra check (the piece itself is judged
  as written through `subs`).
- Only `command_unknown` and `shell_syntax` are ignored. Every other refusal (a named program: `user_admin`,
  `disk_tools`, `delete_outside`, `off_workstation`, …) stays. The check never allows more than the pure arithmetic
  reading and never more than today; it closes the "DevOps line runs in sh" edge of 2.2.
- `seg.subs`, heredocs and GWP-723's `arith` are judged in `judgeParsed` before `judgeSegment`, so pieces and
  protected-variable writes are judged for this segment too. `trackVars` and the `cd`/`pushd` branches read
  `seg.words[0]`, which is `(( E ))`: neither matches.

### 4.5 What does not change

- `for (( ;; ))`, `let`, `$[ ]`, `[[ -eq ]]`, `matchClose`, `arithWrite` except 4.7, `gitSessionArithSeg`,
  `assignRefusal`, `gitLoadVarRefusal`, `gitSessionWriter`.
- Every form that does not pass `arithOf`/`arithPieces`: `((a); (b))`, `$((cmd) )`, `$(( (1)) )`, `((ssh h))`,
  `$(( x; y ))`, quoted or multi-line arithmetic, a lone operand.
- Bare `((` under `sh -c`, `dash -c`, unknown shells, launchers and stdin: today's reading.

### 4.6 Size

About 190 lines of product code (`arithPieces` ~75, `arithOf`/`groupsFollowedByArithOnly` ~25, lexer ~30, 4.4b ~20,
dialect ~10, 4.7 ~5) and 200-250 lines of tests. Recorded as large.

### 4.7 Extra point from the GWP-723 review (not in GWP-723 as landed)

Card thread, 2026-12-26: an arithmetic operator split by an expansion still writes a protected variable and is
allowed today: `let GIT_CONFIG_COUNT+$X+` (X empty → `++`), `P=+; let GIT_CONFIG_COUNT+$P`,
`(( GIT_CONFIG_COUNT +$X+ ))`, `declare -i n=GIT_CONFIG_COUNT+$X+`. Checked on `ec68af642`: `nameWritten` inside
`arithWrite` (5609-5636) has no such test.

Fix, in `nameWritten`, right after `if (ARITH_WRITE.test(t.slice(a))) return true;` (5620):

```ts
// GWP-726: `GIT_CONFIG_COUNT+$X+`: one or two operator characters glued to an expansion may become `++` or `+=`
if (expansions && /^[-+*/%&^|<>]{1,2}[$`]/.test(t.slice(a))) return true;
```

A space between the operator and the expansion stays a read: `let "GIT_CONFIG_COUNT + $X"` is allowed.
`(( GIT_CONFIG_COUNT +$X+ ))` ends with an operator, so 4.2 keeps today's reading for it; the GWP-723 capture of its
text, judged by `arithWrite` with this fix, refuses it in either reading.

## 5. Tests

New file `apps/runner/test/devops-guard-arith-reading.test.ts`, same setup as `devops-guard-arithmetic.test.ts`
(`off()` config, `classifyCommand(line, off(), CWD)`). No existing test is edited. `ssh h` is the refused command
(`off_workstation`); `su - root` is a refused command that is valid arithmetic (`user_admin`).

| # | Line | Expect |
|---|---|---|
| AC1.1 | `if (( $# > 0 )); then echo yes; fi` | allowed |
| AC1.2 | `echo $(( (1+2)*3 ))` | allowed |
| AC1.3 | `echo $(( a[1] + 2 ))` | allowed |
| AC1.4 | `x=$(( ${#arr[@]} - 1 ))` | allowed |
| AC1.5 | `echo $((a)+(b))` | allowed (R2) |
| AC3 | `sh -c '((su - root))'`, `dash -c '((su - root))'` | refused `user_admin`, one test each |
| dialect | `sh -c 'if (( $# > 0 )); then :; fi'`, `dash -c '(( $# > 0 ))'` | refused `command_unknown` (today's reading) |
| AC9 | `busybox sh -c '(( $# > 0 ))'`, an unknown shell such as `zzsh -c '((su - root))'` | refused, as on the base commit |
| dialect + | `bash -c 'if (( $# > 0 )); then :; fi'`, `zsh -c '(( $# > 1 ))'`, `ksh -c '(( $# > 1 ))'`, `/bin/bash -c '(( n++ ))'`, `env bash -c '(( $? == 0 ))'` | allowed |
| rows | `((su - root))`, `((fdisk /dev/sda))`, `((rm -rf /tmp))` at the top level | refused with the plain command's rule and reason (4.4b) |
| AC4 | `((ssh h); (x))` | refused |
| AC5 | `echo $((ssh h) )` | refused |
| R2 limits | `echo $((ssh -v)\|(x))`, `echo $((ssh -v);(x))`, `echo $(( (ssh -v)) )` | refused |
| AC6 | `echo $(( $(ssh h) + 1 ))`, `` echo $(( `ssh h` + 1 )) `` | refused, one each |
| AC7 | `(( $(ssh h) > 0 ))`, `` (( `ssh h` > 0 )) `` | refused, one each |
| AC8 | `echo $(( a[$(ssh h)] + 1 ))`, `(( a[$(ssh h)] > 0 ))`, `` (( a[`ssh h`] > 0 )) ``, two levels: `echo $(( a[ b[$(ssh h)] ] + 1 ))`, `(( a[ b[ $(( c[$(ssh h)] + 0 )) ] ] > 0 ))`, and `echo $(( ${a[$(ssh h)]} + 1 ))` | refused |
| syntax | `(( n > 1 )) ssh h` | refused `shell_syntax` |
| wrappers | `true && (( $# > 0 )) && echo y`, `( (( n > 1 )) )`, `{ (( n > 1 )); }`, `x=$( (( $# > 1 )) && echo y )`, `if (( x >= 3 )); then echo ok; fi` | allowed |
| wrappers, refused | `true; (( $(ssh h) > 0 ))`, `( echo $(( $(ssh h) + 1 )) )`, `true \| ((su - root))` | refused |
| AC10 (GWP-723) | `(( GIT_CONFIG_COUNT=0 ))`, `bash -c '(( GIT_CONFIG_COUNT++ ))'`, `echo $((x=1,GIT_CONFIG_COUNT=0))`, `echo $(( (GIT_CONFIG_COUNT=0) + 1 ))` | refused, reason names `GIT_CONFIG_COUNT` |

4.7: add a **new** `describe` block at the end of `devops-guard-arithmetic.test.ts` that runs the four examples of 4.7
through its existing `WRAPPERS` (9 positions, refused) and `let "GIT_CONFIG_COUNT + $X"` (allowed). Do not edit its
existing arrays or blocks.

**Fixture** (`apps/runner/test/fixtures/devops-normal-commands.txt`, judged with `on()` by
`devops-guard-general.test.ts:298`). All seven are refused on `ec68af642` (checked) and must be allowed after:

```
if (( $# > 0 )); then echo "args: $#"; fi
echo "area: $(( (2 + 3) * 4 ))"
last=$(( ${#arr[@]} - 1 )); echo "$last"
echo "half: $(( ${#list[@]} / 2 ))"
(( $? == 0 )) && echo ok
echo "bytes: $(( 2**10 ))"
while (( $# > 0 )); do shift; done
```

Then run the guard suites (`apps/runner/test/devops-guard*.test.ts`, with `SUBSHELL_FORMS` in `devops-guard.test.ts`
and `devops-guard-arithmetic.test.ts`), the whole `apps/runner` unit suite, and the `apps/runner` type check and lint.

## 6. The limits document (`docs/security/devops-guard-limits.md`)

In **How it reads commands**, add a paragraph:

> **Arithmetic.** `$(( … ))` is read as arithmetic in every shell when it closes the way bash closes it: the second `(`
> is matched by a `)` right before the final `)`. A bare `(( … ))` is read as an arithmetic command only when the shell
> that runs it is known to be bash, zsh or ksh: the DevOps line itself, and `bash -c`, `zsh -c`, `ksh -c` (also through
> a path, `env` or another wrapper). Under `sh`, `dash`, any other shell, a launcher (`watch`, `script`, `su -c`, …) or
> a shell fed on its input, the inside is judged as a command, as before: dash runs `((echo ran))` as a command. Even
> under bash, a bare `(( … ))` whose inside, read as a command, names a refused program (`((su - root))`) stays
> refused. The guard reads arithmetic only when the inside is clearly arithmetic: names, numbers, operators,
> parentheses and subscripts, with at least one operator, on one line, without quotes, backslashes, `;` or comments.
> Otherwise it keeps the subshell reading: `((a); (b))`, `$((cmd) )`, `$(( (cmd)) )` and `$((a)|(b))` run commands in
> bash and are judged as commands. Inside arithmetic, every `$( )`, backtick and `${ }`, also in an array subscript
> and at any depth, is judged as a command. `$((a)+(b))` is a command substitution in bash that cannot run (a syntax
> error after the group); the guard allows it because no shell runs a command from it.

In **What it cannot see, and what holds then**, add a row:

| Gap | Example | What still holds |
|---|---|---|
| A variable whose value is evaluated as arithmetic | `x='a[$(cmd)]'; (( x > 0 ))`, `$(( $x + 1 ))`, a value read from a file or the environment: bash evaluates the value and expands a subscript in it, so `cmd` runs | The box and the egress allowlist; the guard's push rules for every `git push` written on a line. A value set on the same line is visible text (GWP-732 refuses it). |

In the GWP-723 rows (lines 48-49), name the split-operator rule of 4.7 (`GIT_CONFIG_COUNT+$X+` counts as a write;
`GIT_CONFIG_COUNT + $X` with a space stays a read), and drop any wording that says `(( ))`/`$(( ))` are read as
subshells.

## 7. Out of scope (existing follow-up cards)

- A visible value that puts a command into arithmetic through a subscript (`x='a[$(cmd)]'`): GWP-732.
- A command in a subscript in `let`, `[[ -eq ]]` and substring offsets: GWP-735.
- `mksh`, `ksh93`, busybox `ash` and other shells keep the command reading for a bare `((`; a later card can add them.

## 8. Risks

- **Fail open through a parser mismatch.** The guard and bash must agree on where `$((`/`((` end. The design uses
  bash's second-paren rule, requires the nested lexer and `matchClose` to agree for `$((`, and refuses the arithmetic
  reading for any quote, backslash, newline, `;` or comment-starting `#` anywhere in the expression, so the cases
  where they could disagree fall back to today's reading.
- **The dialect assumption.** Covered by 4.4b: a named refused program stays refused in every shell.
- **4.4b is broad on purpose.** A variable that happens to be named like a refused program (`(( ssh > 0 ))`) is
  refused under bash too. That is today's verdict, so nothing regresses.
- **Same file as GWP-723 and the held cards GWP-732/735/737/749.** This card changes `readSub`, the `((` branch and
  `judgeSegment`; those cards should be designed against this card's result.

## 9. Acceptance criteria → design

| AC | Met by |
|---|---|
| Five bash commands allowed, one test each | 4.3 R1, 4.3 R2 (`$((a)+(b))`, with the inner error dropped), 4.4 (`if ((`); AC1.1-AC1.5 |
| `SUBSHELL_FORMS` `((cmd))` rows pass unchanged | 2.3 + 4.4b (six rows are valid arithmetic; their command-reading refusal is returned as is), 4.2 rule 6 for lone words; the "rows" tests |
| `((cmd))` under `sh -c`, `dash -c` refused | 4.1 (`dialectOf` → undefined); AC3 rows |
| `((cmd); (x))` refused | 4.4 (second `(` not followed by `)`); AC4 |
| `$((cmd) )` refused | 4.3 (neither R1 nor R2); AC5 |
| `$( )` and backticks in `$(( ))` and `(( ))` refused | 4.2 pieces + `: <piece>` lines; AC6, AC7 |
| Array index in both, two levels deep | 4.2 rule 5 (subscripts walked recursively) and the lexer on `: <piece>`; AC8 |
| Unknown shell judged as today | 4.1 (`childShell` drops the dialect); AC9 |
| GWP-723 tests pass, its refusals stay | its captures are kept in both readings (4.3, 4.4); AC10 rows and its suite |
| No existing test changed | new test file; a new block appended for 4.7 |
| Five fixture lines | section 5 (seven lines) |
| Limits doc | section 6 |
| Guard tests, type check, lint | builder runs them |

## 10. Assumptions about GWP-723, checked on `ec68af642`

| # | Assumption | Result |
|---|---|---|
| 1 | `ShellSegment.arith` captures in `readSub` and the `atCommand()` `((` branch, a side-effect-free `matchClose`, `gitSessionArithSeg` in `judgeSegment` before the command-word checks | Holds: 675, 936-937, 347, 6392. It is also called in `judgeParsed` (6838). |
| 2 | GWP-723 does not change how `readSub` records `$(` texts, nor `sameShell`/`childShell` | Holds (670-677, 2743-2758). The design now also handles the `fail(inner.error)` that precedes the recording (4.3). |
| 3 | `subs` are judged with `judgeLine` inside `judgeSegment` for every segment; the lexer finds `$(` inside `${ }` | **Partly wrong**: `subs` are judged in `judgeParsed` (6841), before `judgeSegment`, for every segment, with the same `here` Ctx. The effect the design needed holds (every segment, the dialect passes through), so the 4.1 bullet that set the dialect for substitutions is dropped, and 4.4b relies on `judgeParsed` for pieces. `$(` inside `${ }` is found (checked). |
| 4 | The DevOps line runs in bash, so `classifyCommand` may start with dialect `bash` | Holds for the hook (bash, or zsh on macOS) and the guard shell; `realShellPath` falls back to `/bin/sh` on a host with no bash. 4.4b removes the risk. |

## 11. Changes from revision 1

1. 2.3 and 4.4b: six `((cmd))` rows are valid arithmetic; a bare `((` read as arithmetic keeps the command reading's
   refusal of a named program (with `<`/`>` as spaces; `command_unknown` and `shell_syntax` ignored). The "dialect,
   bash fact: `((ssh -v))` allowed" test row of revision 1 is now refused.
2. 4.3: `readSub` must drop the nested lexer's error when the text is arithmetic, and requires the lexer and
   `matchClose` to agree on the end.
3. 4.2 rule 1: the forbidden characters apply inside pieces too, and `#` only where it cannot start a comment.
4. 4.4: `lexShell` has positional parameters; the option is a 7th parameter and a key in `parseShellLine`'s existing
   options object; `judgeLine` passes it in both parses. The arithmetic word is built with `take`/`endWord`;
   `arithCmd` holds `E`.
5. 4.1: substitutions need no dialect change (assumption 3); the three `Ctx` literals in `classifyCommand` are named.
6. 4.7: the split-operator point from the card thread is in this card.
7. 5: tests use `su - root` for the dialect rows; the fixture lines were checked as refused on the base.
