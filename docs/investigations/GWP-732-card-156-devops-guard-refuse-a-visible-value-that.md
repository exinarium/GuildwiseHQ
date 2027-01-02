# GWP-732: DevOps guard: refuse a visible value that puts a command into arithmetic through an array subscript

Design report. Repository GuildwiseHQ, `apps/runner` (guard and a new test file) and
`docs/security/devops-guard-limits.md`. Built on top of GWP-726 (and through it GWP-723). Both change the same file
and neither has landed. Section 9 lists what this design assumes about them.

Sources: `apps/runner/src/devops/guard.ts` on the development checkout (commit 19e56b8b1, 7711 lines), the GWP-726
spec and design, and experiments with GNU bash 5.3.9 on this workstation.

## 1. The question

bash evaluates a variable's value as an arithmetic expression wherever the variable is used as a number. An array
subscript inside that value is expanded, and a command substitution in the subscript runs. So
`x='a[$(cmd)]'; (( x ))` runs `cmd`. The guard sees `x='a[$(cmd)]'` as an ordinary assignment and `(( x ))` as
harmless, so the line is allowed today.

How can the guard refuse the **visible** values that carry such a subscript, without refusing normal values, and how
should the limits page describe what stays invisible?

## 2. Findings

### 2.1 What bash really does (bash 5.3.9; `x=$1; (( x ))` with the value below)

| Value of `x` | Runs the command? |
|---|---|
| `a[$(cmd)]`, `` a[`cmd`] `` | **yes** |
| `1+a[$(cmd)]`, `a[1]+b[$(cmd)]` | **yes** (any operand, not only the first) |
| `a[b[$(cmd)]]`, `a[ ${b[$(cmd)]} ]`, `a[$[$(cmd)]]`, `a[ "$(cmd)" ]`, `a['$(cmd)']` | **yes** (any depth inside the subscript, quotes in it do not stop it) |
| `1 ? 2 : a[$(cmd)]` | yes |
| `0 && a[$(cmd)]` | no (short circuit), but only by luck of the value: refuse anyway |
| `a [$(cmd)]` (blank before `[`), `[$(cmd)]` (no name) | no: syntax error first |
| `$(cmd)`, `` `cmd` `` (not in a subscript), `a[0]=$(cmd)` | no: `$` and a backtick outside a subscript are a syntax error |
| `${a[$(cmd)]}`, `0+${a[$(cmd)]}`, `$((a[$(cmd)]))`, `$y+a[$(cmd)]` | no: the `$` is a syntax error before any subscript is read |
| `a[$(cmd)` (unterminated) | no: "bad array subscript" first |
| `a[<(cmd)]` | no |
| `a[${y:=v}]` | no command, but the `:=` assignment happens (see 2.4) |

The sinks are every arithmetic context: `(( x ))`, `$(( x ))`, `$(( $x ))`, `[[ x -eq 1 ]]`, an indexed-array
subscript `arr[x]`, `${s:x}`, `let x`, `declare -i y=x`. They are all far from the value and many of them are
invisible (a script, a later line). So the value is the place to refuse, as the card says.

The value reaches a variable through these writers (each checked: the command runs):

| Writer | Example | Runs |
|---|---|---|
| plain and prefix assignment | `x='a[$(cmd)]'`, `x='a[$(cmd)]' make` | yes, at the later use |
| `env` | `env x='a[$(cmd)]' bash -c '(( x ))'` | yes |
| `declare`/`typeset`/`local`/`export`/`readonly` | `export x='a[$(cmd)]'` | yes, at the later use |
| `declare -i` | `declare -i x='a[$(cmd)]'` | **at once** |
| `read` with a here-string | `read x <<< 'a[$(cmd)]'` | yes |
| `mapfile`/`readarray` | `mapfile -t arr <<< 'a[$(cmd)]'; (( arr[0] ))` | yes |
| `for`/`select` | `for v in 'a[$(cmd)]'; do (( v )); done` | yes |
| `printf -v` | `printf -v x '%s' 'a[$(cmd)]'` | yes |

### 2.2 How the guard sees the value today

- `Segment.words` are the words **with quotes removed** (guard.ts:191). Single-quoted text, double-quoted text,
  backslash escapes and `$'..'` (decoded with `decodeEscapes`, ~787) all end up as the literal characters. A live
  `$( )` or backtick is kept as its own text in the word (`take`, ~697) and its inside is also put in `seg.subs`,
  which `judgeParsed` judges as a command line before the segment itself (~6355). So `x='a[$(id)]'`,
  `x="a[\$(id)]"`, `x=$'a[\x24(id)]'` and `x=a[$(id)]` all give the word `x=a[$(id)]`.
- `x=(…)` array literals keep their raw text (quotes and backslashes included) in the word (`readGroupWord` + `take`,
  ~883).
- Here-strings are stored quote-removed in `seg.herestrings[].text` (~574). Heredoc bodies are stored raw in
  `seg.heredocs[].body`.
- Assignments in front of a command, alone on a segment, after `env` and in `strace -E` go through
  `assignRefusal(w, c, seg, dyn, beforeGit)` (~2903; callers ~3801, ~3808, ~5917).
- The writers `export`/`declare`/`typeset`/`local`/`readonly`, `read`/`mapfile`/`readarray`, `for`/`select` and
  `printf -v` are all already handled in `stringCommandVerdict(words, seg, offset)` (~2823) for the GWP-671 prompt
  variables. It is called from both places in `judgeSegment` (~5938 for `export`/`declare`/`set`, ~6013 for every other
  command word after wrappers such as `command` and `builtin` are unwrapped).
- Subshells, `;`, `&&`, `||` and pipes produce separate segments that each go through `judgeSegment`
  (`judgeParsed`, ~6345), and `bash -c '…'` re-enters `judgeLine`. One check at the value level covers them all.
- No existing guard test, and no line of `apps/runner/test/fixtures/devops-normal-commands.txt`, holds a
  `NAME[…$(` or ``NAME[…` `` value (grep). The one existing row with that text, `test -v 'a[$(ssh h)]'`
  (devops-guard-general.test.ts:346), is refused today for another reason and stays refused.

### 2.3 Refusal helpers

`loadsCode(what, why, advice)` (~2720, rule `loads_code`) is the guard's refusal for "a value or builtin that makes the
shell run code the guard cannot judge as a command". GWP-723 and GWP-726 use the same rule for their arithmetic
refusals. The message holds no value text, only a fixed description and (optionally) a variable name, so nothing
secret is echoed and no redaction is needed. The audit already stores the line through `redactCommand`.

### 2.4 Related things that are already covered or out of scope

- `${PS4:=…}`, `${BASH_ENV:=…}`, `${GIT_CONFIG_COUNT:=…}` inside a subscript are refused anywhere on the line already
  (`CODE_VAR_DEFAULT`, `SHELL_ENV_DEFAULT`, `GIT_SESSION_DEFAULT` on `seg.raw`/`rawWords`, ~5903).
- A **literal** arithmetic context with the same text, not through a variable: `let 'a[$(cmd)]'`,
  `[[ 'a[$(cmd)]' -eq 1 ]]`, `echo ${s:'a[$(cmd)]'}`. These run at once, are not in the card and are not changed
  here. They are a backlog suggestion (section 7).

## 3. Options

| | A. Refuse at the sink (`(( x ))`, `$(( x ))`, `[[ -eq ]]`, …) when a variable is used | B. Refuse the writer: a visible value with `NAME[` … `$(`/backtick … `]` (recommended) | C. Refuse that text in **any** word of the line |
|---|---|---|---|
| Covers a value used in a script or a later line | no (the sink is invisible) | yes | yes |
| False refusals | every `(( n > 0 ))` with a variable: unacceptable | only a value that holds a command in a subscript | also data: `grep 'a[$(x)]' f`, `echo 'arr[$(i)]'` |
| Matches the card's list | no | yes | wider than the card ("do not widen refusals") |
| Size | large | about 60 lines | about 20 lines |

B. It is what the card asks for, it reuses the two functions every writer already passes through, and its false
refusals are limited to values that are dangerous by construction.

## 4. Design

All product code is in `apps/runner/src/devops/guard.ts`. No exported signature changes.

### 4.1 The scanner (new, pure, next to `codeAssign`)

```ts
/**
 * GWP-732: `text` holds an array subscript with a command substitution (`a[$(cmd)]`, `` a[`cmd`] ``, also deeper:
 * `a[b[$(cmd)]]`). bash evaluates a variable's value as arithmetic wherever it is used as a number and expands such a
 * subscript, which runs the command. `${a[...]}` is skipped: as a value bash stops at its `$`; as an expansion it is
 * the element, not the text.
 */
function subscriptRunsCode(text: string): boolean {
  for (const m of text.matchAll(/[A-Za-z_]\w*\[/g)) {
    if (/\$\{[!#]?$/.test(text.slice(0, m.index))) continue;
    let depth = 1;
    for (let j = m.index + m[0].length; j < text.length && depth > 0; j++) {
      const ch = text[j];
      if (ch === '`' || (ch === '$' && text[j + 1] === '(')) return true;
      if (ch === '[') depth++;
      else if (ch === ']') depth--;
    }
  }
  return false;
}
```

Notes for the builder:

- The name must touch the `[` (`a [x]` is a syntax error in bash and is not matched).
- `$(`, `$((` and backticks are all matched (`$((` starts with `$(`). Fail closed: an unterminated subscript that holds
  `$(` is matched too (bash errors there, so this costs nothing real).
- The skip is only for a name right after `${`, `${!` or `${#` (`x=${map[$(hostname)]}`,
  `last=$(( ${#arr[@]} - 1 ))` from GWP-726's fixture lines). A later `NAME[` in the same text is still checked
  (`${a[0]:-b[$(cmd)]}` is refused through `b[`).
- Live substitutions (`x=a[$(id)]`, `x="a[`id`]"`) are refused too, as the card asks. They run at assignment time
  and their output lands in the subscript, which the guard cannot see. A side effect is that
  `n=$(( a[$(cmd)] + 1 ))` is refused as an assignment. It is rare, the inner command is still judged, and writing
  the command on its own line is the advice in the message. The report accepts it (fail closed) and the test file
  pins it as a refused row, so the behaviour is deliberate.

### 4.2 The value of an assignment word

```ts
/** GWP-732: the value of `NAME=V`, `NAME+=V`, `NAME[i]=V`, or null. For `NAME=(…)` quotes and backslashes are dropped. */
function assignValue(w: string): string | null {
  const m = /^[A-Za-z_][A-Za-z0-9_]*(\[[^\]]*\])?\+?=([\s\S]*)$/.exec(w);
  if (!m) return null;
  const v = m[2] as string;
  // an array literal keeps its raw text: `(a\[\$\(id\)\])` and `('a'"[\$(id)]")` hold the same value as `a[$(id)]`
  return v.startsWith('(') ? `${v} ${v.replace(/['"\\]/g, '')}` : v;
}
```

The left-hand side is excluded on purpose: `arr[$(date +%s)]=1` runs the command at assignment, the guard already
judges it as a substitution, and it is not a value. Dropping quotes and backslashes only creates matches and never
removes one, because none of `[`, `]`, `$`, `(`, backtick or a word character is dropped.

### 4.3 The refusal

```ts
/** GWP-732: a value with a command in an array subscript, written by `how` (`Setting \`x\``, `\`read\` with a here-string`). */
const subscriptCode = (how: string): GuardVerdict =>
  loadsCode(
    `${how} to a value with a command in an array subscript (\`a[$(…)]\`)`,
    'runs that command when the shell reads the value as a number (`(( ))`, `$(( ))`, `[[ -eq ]]`, an index, `declare -i`)',
    'Run the command on its own and use a plain number or name as the index.',
  );
```

The rule is `loads_code`, as in GWP-723 and GWP-726. The text names the variable at most, never the value. The builder
adjusts the wording to read well with `loadsCode`'s fixed tail (`…, code the DevOps guard cannot judge as a command, so
it was not run. … No approval opens this.`).

### 4.4 Where it is called

1. **`assignRefusal`** (~2903), right after `codeAssign`:

   ```ts
   // GWP-732: `x='a[$(cmd)]'`: the command runs when x is later read as a number
   const v = assignValue(w);
   if (v !== null && subscriptRunsCode(v)) return subscriptCode(`Setting \`${w.slice(0, w.search(/[[+=]/))}\``);
   ```

   This covers plain assignments (alone on a segment), prefix assignments, `env NAME=V` and `strace -E NAME=V`, and
   array literals.

2. **`stringCommandVerdict`** (~2823), in the branches that already exist:
   - `export|declare|typeset|local|readonly`: in the loop over `args`, for every `isAssign(a)`, the same check as in 1
     (after `codeAssign`). Options such as `-i`, `-a`, `-x`, `-g`, `-r` are not assignments and are skipped as today.
   - `read|mapfile|readarray`: refuse when any `seg.herestrings[].text` passes `subscriptRunsCode`.
     (`MaybeShellSegment` may lack it: use `?? []` as elsewhere.) Heredoc bodies need no new code: `judgeParsed`
     (~6359) judges every heredoc body as command lines, and a body line `a[$(id)]` is already refused there
     (`shell_syntax`, a `(` in the command word).
   - `for|select`: refuse when a word after `in` passes the scanner (`args.slice(args.indexOf('in') + 1)`).
   - `printf`: when `-v NAME`/`-vNAME` is found, refuse when the format or any argument after it passes the scanner.

3. **A here-string that feeds a compound** (`while read x; do (( x )); done <<< 'a[$(id)]'`, `{ read x; } <<< …`,
   `( read x ) <<< …`). The lexer closes the segment at `done`/`}`/`)`, so the here-string lands on a segment with no
   command word, and `read` never sees it. In `judgeSegment`, in the `k >= seg.words.length` branch (~5920), before
   `return ok()`: refuse with the same helper when any `seg.herestrings[].text` passes the scanner
   (`` subscriptCode('A here-string fed to a compound command') ``). The builder first confirms with the test row that
   the here-string really lands there. If it lands on the `read` segment instead, item 2 already covers it and this
   item is not needed.

   `stringCommandVerdict` returns the first refusal. Put the new checks after the existing GWP-671 checks of each
   branch, so the old refusals and their rule names stay as they are for the old inputs.

The checks in 2 beyond `declare`-family and `read <<<` (`mapfile`/`readarray`, `for`/`select`, `printf -v`,
`readonly`) are not in
the card's list. They are the same writers that GWP-671 already guards for the prompt variables in this function, the
same dangerous text, and a few lines each. If the reviewer wants the change kept to the card's list, they can be
dropped without touching the rest.

### 4.5 What does not change

- `trackVars`, `resolveCommandWord`, the lexer, `judgeLine`/`judgeParsed`, GWP-723's arithmetic captures and
  GWP-726's arithmetic reading.
- Every value without `NAME[` … `$(`/backtick … `]`: `x='a[0]'`, `x='a[i]'`, `x='see [notes]'`, `x=$(date)`,
  `` x=`hostname` ``, `export PATH="$PATH:/opt/bin"`, `x=${arr[$(cmd)]}`, `msg="[$(date +%T)] start"` (no name before
  `[`), `arr[$(date +%s)]=1` (left-hand side).

### 4.6 Size

About 50-60 lines of product code and 120-160 lines of tests. Small. No large-risk flag.

## 5. Tests

New file `apps/runner/test/devops-guard-subscript-value.test.ts`, with the setup of `devops-guard-general.test.ts`
(`off()` config, `classifyCommand(line, cfg, CWD)`). No existing test is edited. Every refused row asserts
`decision === 'refused'` **and** `rule === 'loads_code'`, so a row cannot pass for another reason. For each `$( )` row
there is a backtick row. `id` is the inner command (an unknown program without arguments, allowed by itself today).
The builder checks once that each refused row is allowed on the base commit (so each test shows the fix). If one is
already refused for another reason, it should use another harmless command such as `date`.

| AC | Lines | Expect |
|---|---|---|
| AC1 plain | `x='a[$(id)]'`, `` x='a[`id`]' ``, `x=a[$(id)]`, `` x="a[`id`]" ``, `x="a[\$(id)]"`, `x=$'a[\x24(id)]'`, `x+='1+a[$(id)]'`, `a[0]='b[$(id)]'`, `x='a[b[$(id)]]'` | refused, `loads_code` |
| AC1 prefix/env | `x='a[$(id)]' make`, `` env x='a[`id`]' bash -c '(( x ))' `` | refused |
| AC1 array | `arr=('a[$(id)]')`, `` arr=(a\[\`id\`\]) `` | refused |
| AC2 | for each of `declare`, `typeset`, `local`, `export`: `<w> x='a[$(id)]'` and `` <w> x='a[`id`]' `` (`local` also inside `f() { local x='a[$(id)]'; }`), plus `declare -i x='a[$(id)]'`, `declare -a x='a[$(id)]'`, `export -n x='a[$(id)]'`, `declare -x x='a[$(id)]'`, `readonly x='a[$(id)]'` | refused |
| AC3 | `read x <<< 'a[$(id)]'`, `` read x <<< 'a[`id`]' ``, `read -r x <<< "a[\$(id)]"`, `read -a arr <<< 'b a[$(id)]'` | refused, `loads_code` |
| extra writers | `mapfile -t a <<< 'a[$(id)]'`, `for v in 'a[$(id)]'; do (( v )); done`, `printf -v x '%s' 'a[$(id)]'` | refused, `loads_code` |
| compound input (4.4-3) | `while read x; do (( x )); done <<< 'a[$(id)]'`, `` { read x; } <<< 'a[`id`]' `` | refused, `loads_code` |
| heredoc (no new code) | `read x <<'EOF'` + newline + `a[$(id)]` + newline + `EOF` | refused (any rule; today `shell_syntax`) |
| AC4 subshell | `( x='a[$(id)]' )`, `` ( declare x='a[`id`]' ) ``, `( read x <<< 'a[$(id)]' )`, `bash -c "x='a[\$(id)]'"` | refused |
| AC4 after a command | `true; x='a[$(id)]'`, `` true && export x='a[`id`]' ``, `false \|\| typeset x='a[$(id)]'`, `echo hi \| read x <<< 'a[$(id)]'`, `` echo hi; read x <<< 'a[`id`]' `` | refused |
| full line | `x='a[$(id)]'; (( x ))` | refused |
| AC5 allowed | `x='a[0]'`, `x='a[i]'`, `declare -a a; a[0]=1`, `x='see [notes]'`, `x=$(date)`, `` x=`hostname` ``, `export PATH="$PATH:/opt/bin"`, `read x <<< 'see [notes]'`, `x='a[i]'; (( x ))`, `x=${map[$(hostname)]}`, `msg="[$(date +%T)] start"`, `arr[$(date +%s)]=1` | allowed |
| pinned edge | `n=$(( a[$(date +%s)] + 1 ))` | refused (`loads_code`), see 4.1 |
| AC6 | the existing fixture replay in `devops-guard-general.test.ts` (`GWP-692 AC5`) | passes unchanged |

Then run, in this order: the guard suites (`apps/runner/test/devops-guard*.test.ts`, `codex-devops-guard-real.test.ts`,
including GWP-723's `devops-guard-arithmetic.test.ts` and GWP-726's `devops-guard-arith-reading.test.ts` once they
exist), the `apps/runner` unit suite, the `apps/runner` type check and lint. Name the AC each test covers in the
`describe`/`it` titles (`GWP-732 AC1: …`).

## 6. The limits document (`docs/security/devops-guard-limits.md`)

GWP-726 adds this row to **What it cannot see, and what holds then** (its design, section 6):

> | A variable whose value is evaluated as arithmetic | `x='a[$(cmd)]'; (( x > 0 ))`, `$(( $x + 1 ))`, a value read
> from a file or the environment: bash evaluates the value and expands a subscript in it, so `cmd` runs | The box and
> the egress allowlist; … the value set on the same line is visible text that a later card can refuse (see the
> follow-up). |

Replace it with a row that keeps only the invisible forms:

| Gap | Example | What still holds |
|---|---|---|
| A value the guard cannot see that is later read as a number | bash evaluates a variable's value as arithmetic and runs a command in an array subscript in it (`a[$(cmd)]`). The guard refuses such a value when it is written on the line (assignment, `env`, `declare`/`typeset`/`local`/`export`/`readonly`, `read`/`mapfile` from a here-string or heredoc, `for`, `printf -v`). It cannot see a value that is built at run time (`x=$(cat f)`, `printf -v x '%s[%s]' a "$c"`, a pipe into `while read x`), read from a file, inherited from the environment, or passed as a script argument (`bash -c '(( $1 ))' _ "$v"`). | The box and the egress allowlist; the guard's push rules for every `git push` written on the line; every command written on the line, including those inside `$(( ))` and `(( ))`, is still judged. |

If GWP-726 lands with different wording, keep its sense: drop the visible forms ("the value set on the same line …
a later card can refuse") and keep the invisible ones with what holds. Also add one sentence to **How it reads
commands**, after GWP-726's arithmetic paragraph:

> A value written on the line that holds a command in an array subscript (`x='a[$(cmd)]'`) is refused (`loads_code`):
> bash runs that command whenever the value is read as a number.

## 7. Out of scope, for the backlog

- Literal arithmetic contexts with a single-quoted subscript command: `let 'a[$(cmd)]'`, `[[ 'a[$(cmd)]' -eq 1 ]]`,
  `${s:'a[$(cmd)]'}`. These run at once and are not covered by GWP-723/726 (`let` is not captured). I file this as a
  backlog suggestion.

## 8. Risks

- **False refusals.** Only values with `NAME[` followed by `$(` or a backtick before the matching `]` are refused. No
  fixture line or existing test holds one (grep). The one deliberate over-refusal (`n=$(( a[$(cmd)] ))`) is pinned
  by a test.
- **Fail open through a reading mismatch.** The scanner works on the quote-removed word, which is what bash assigns,
  for every quoting style the lexer decodes. Array literals are scanned both raw and with quotes and backslashes
  dropped. A value built from several pieces at run time stays a documented gap (section 6).
- **Same function as GWP-723.** GWP-723 adds `gitSessionWriter`/arith checks around the same lines of
  `judgeSegment` and may extend `stringCommandVerdict`. The new checks are additive and independent of order.
  Re-read the landed functions before inserting.

## 9. Assumptions about unlanded dependencies

| # | Assumption | Dependency | If wrong |
|---|---|---|---|
| A1 | GWP-726 adds the row "A variable whose value is evaluated as arithmetic" to the gap table of `docs/security/devops-guard-limits.md` (its design section 6), and an arithmetic paragraph to "How it reads commands". | GWP-726 | If the row is missing or worded differently, add or rewrite the row of section 6 here so that the visible forms are not listed as a gap and the invisible ones are, with what holds. If the paragraph is missing, put the sentence at the end of "How it reads commands". |
| A2 | GWP-726 (and GWP-723) keep `Segment.words` quote-removed, keep live `$( )`/backtick text in the word, keep `seg.herestrings[].text`/`seg.heredocs[].body`, and do not change the signatures or call sites of `assignRefusal` and `stringCommandVerdict`. | GWP-726, GWP-723 | Hook the scanner where assignment words and writer arguments are judged after the change. The tests of section 5 show whether every form is reached. |
| A3 | GWP-726's arithmetic reading changes only how `$(( ))`/`(( ))` are lexed and judged (pieces as `: piece` subs). No assignment value that the scanner matches becomes allowed or newly refused by it, and its fixture lines (`last=$(( ${#arr[@]} - 1 ))` …) have no `NAME[…$(` outside `${`. | GWP-726 | If GWP-726 adds a fixture line or test with an assignment like `n=$(( a[$(cmd)] ))` that must stay allowed, skip matches inside a `$((…))` span too (bash stops at that `$` when the text is a value, as 2.1 shows), and drop the pinned-edge row. |
| A4 | GWP-726 and GWP-723 refuse their own arithmetic cases with rule `loads_code`, so the rule name fits the family. | GWP-726, GWP-723 | Keep `loads_code` (the GWP-683 rule for code the shell runs from a value). Only the test assertions name it. |

## 10. Acceptance criteria → design

| AC | Met by |
|---|---|
| Plain assignment refused, `$( )` and backticks | 4.1, 4.2, 4.4-1; AC1 rows |
| `declare`, `typeset`, `local`, `export` refused, both forms each | 4.4-2 (declare-family branch); AC2 rows |
| `read` with a here-string refused, both forms | 4.4-2 (read branch); AC3 rows |
| Inside `( … )` and after `;`, `&&`, `\|\|`, pipe | the segment walk (2.2) reaches the same checks; AC4 rows |
| Normal values allowed | 4.1 (name touching `[`, `$(`/backtick inside, `${` skip), 4.2 (value only); AC5 rows |
| Fixture still passes | 2.2 grep; the existing replay test |
| No existing test changed | new test file only |
| Limits doc | section 6 |
| Guard tests, type check, lint | section 5, last paragraph |
