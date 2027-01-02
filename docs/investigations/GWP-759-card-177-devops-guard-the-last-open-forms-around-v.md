# GWP-759 (card 177): DevOps guard, the last open forms around variables and xargs

Design for the builder. File: `apps/runner/src/devops/guard.ts` (GuildwiseHQ, base `development`, which now includes
GWP-752).

The design was first read on `development` at 4edcd086e and on the GWP-752 build b40191446. It was then checked against
the merged GWP-752 (`development` at 5051f7945; see §7). The merge differs from b40191446 only in the integer scan: GWP-752's
review added `integerScanTokens` and `commandPositions`. Both guards were run on probe lines (`classifyCommand`, with
the test configs). Every bash claim below was checked with GNU bash 5.3.9, using a harmless marker (`touch $M`) in a
temporary folder.

## 1. The question

The guard gets five forms wrong:

- R1: a two-step export is refused where the same one-step export is allowed.
- R2 to R5: four hidden commands or protected writes are allowed.
- R6: the limits doc needs fixing.

For each part, the card names a helper to reuse rather than copy.

## 2. Findings (what the code does today)

### Probe results

Switches on, like the normal-commands fixture. Columns: `dev` = 4edcd086e, `752` = b40191446, `merged` = 5051f7945.

| Line | dev | 752 | merged | real bash |
|---|---|---|---|---|
| `K=~/.ssh/id; GIT_SSH_COMMAND="ssh -i $K"; export GIT_SSH_COMMAND; git fetch` | refused | refused | refused | (harmless) |
| `K=~/.ssh/id; export GIT_SSH_COMMAND="ssh -i $K"; git fetch` | allowed | allowed | allowed | |
| `DOCKER_HOST=unix://$XDG_RUNTIME_DIR/docker.sock; export DOCKER_HOST; docker ps` | refused | refused | refused | |
| `export DOCKER_HOST=unix://$XDG_RUNTIME_DIR/docker.sock; docker ps` | allowed | allowed | allowed | |
| `K='x; ssh h'; export GIT_SSH_COMMAND="ssh -i $K"; git fetch` | **allowed** | **allowed** | **allowed** | RAN (git runs the value through `sh`) |
| `K='x; ssh h'; GIT_SSH_COMMAND="ssh -i $K"; export GIT_SSH_COMMAND; git fetch` | refused | refused | refused | RAN |
| `K='x; ssh h'; GIT_SSH_COMMAND="ssh -i $K" git fetch` | **allowed** | **allowed** | | RAN |
| `export KUBECONFIG=/x; ls` | allowed | allowed | | (two-step and plain `KUBECONFIG=/x` are refused) |
| `typeset -x DOCKER_HOST=tcp://evil; docker ps`, `local DOCKER_HOST=tcp://evil` | **allowed** | **allowed** | | sets it |
| `F=n; X=ls; declare -$F r=X; r=rm; $X` (also typeset, local, `-${F}`, `"-$F"`, `O=-n; declare $O`) | allowed | allowed | allowed | RAN |
| `X=ls; builtin declare -n r=X; r=rm; $X` (also `command declare -n`) | **allowed** | **allowed** | | RAN |
| `N=PAGER; export $N='ssh h'; git log` and the other R3 forms, six names | allowed | allowed | allowed | RAN (all 48 cases, also typeset -x, local -x, readonly + export) |
| `declare -a a; declare {-i,n}; read n < f` and the other four R4 forms | allowed | allowed | allowed | RAN (also typeset, local) |
| `echo 'ssh h' \| xargs -I{} sh -c {}` | allowed | refused | refused | RAN |
| `… \| xargs -I{} sh -o errexit -c {}`, `… \| xargs -I{} bash -c -- {}` | allowed | allowed | allowed | RAN (also `bash -c -e {}`, `-O extglob -c`, `--norc -c`, `-ec`) |
| `while read a b; do mv "$a" "$b"; done < list` | allowed | refused | **allowed** | harmless (card: must stay allowed) |
| `cp "$a" "$b"; for f in *; do echo "$f"; done` | allowed | refused | **allowed** | harmless |
| `x=declare; $x -i n; read n < f`, `eval 'declare -i n'; read n < f`, `eval '$x -i n'; read n < f` | | refused | refused | |

Bold marks a result this design changes, or, in the last two rows, an over-refusal that GWP-752's review already fixed.
An empty `merged` cell means the line was not probed again: the merge did not touch the code that decides it.

### R1: `recordLineWrites` and `bareExportRefusal`

- `recordLineWrites` (guard.ts:7866 on 5051f7945) stores `null` when the value word is dyn (`assign(w, dyn)`).
- `bareExportRefusal` (:7833) then calls `varWriteRefusal(a, null, …)`, which judges `NAME=10` as a run-time value. As a result:
  - `commandVarRefusal` refuses GIT_SSH_COMMAND, because `10` is not plain ssh.
  - The DOCKER_HOST rule refuses, because `10` is not `unix://…`.
- The one-step path never goes through `varWriteRefusal`. `export NAME=value` is judged in three places:
  - the DOCKER_HOST/DOCKER_CONTEXT regex in `judgeSegment` (only for `export`/`declare`/`set`);
  - `stringCommandVerdict`, through `codeAssign` and `subscriptAssign`;
  - `exportedCommandVars`, through `commandVarRefusal` and `gitLoadVarRefusal`.
- The two paths do not ask the same questions:
  - KUBECONFIG is checked only by `assignRefusal`, which the one-step export never calls.
  - `typeset`, `local` and `readonly` never reach the DOCKER_HOST regex.
- **Pre-existing gap.** `plainSsh` judges the value text as written (`ssh -i $K`). It does not resolve the variables in
  it, even when the line set them, so `K='x; ssh h'` slips through the one-step and prefix forms. A naive R1 ("judge the
  two-step like the one-step") would allow the two-step too. That breaks the AC "no line refused before becomes allowed".
  R1 must therefore resolve known values.
- `add()` in `recordLineWrites` silently drops a name's 17th distinct value (`values.length < MAX_CANDIDATES`). With R1,
  more values stay distinct (they used to collapse into `null`), so the cap must fail closed.

### R2: `trackVars`

- `trackVars` (:3790) sets `varsUnknown` only for a literal `/^-[a-zA-Z]*n/`.
- `seg.words` keeps a run-time word as written (`-$F`), so that test misses it.
- It also misses `command declare -n` and `builtin declare -n`, because `words[0]` is not a declarer there.
- `namerefRefusal` (:7749) already reads run-time option words. It splits each word into the values the line gave it
  (`resolveCommandWord`), keeps a `literal` flag and an `unknown` list, and then decides `nameref`.
- **Order trap.** `judgeParsed` calls `trackVars(seg)` before `judgeSegment(seg)`. Suppose `trackVars` set
  `varsUnknown` for `declare -$F r=foo`. Then `namerefRefusal` on the same segment would see F as unknown, and an unquoted
  unknown option word is refused. That would refuse the existing allowed rows `F=n; declare -$F r=foo; r=1` and
  `O=-n; [ -z x ] && O=+n; declare $O r=foo; r=1` (devops-guard-writers.test.ts:365 and :384). So the flag must take
  effect after the segment is judged.

### R3: a name taken from a variable

Nothing judges `export $N=v` as a write to the name N holds:

- The word is not `isAssign`, so `exportedCommandVars` skips it.
- `gluedNameRefusal` only covers git load names glued to letters.
- GWP-752's `gluedPlainRefusal` (:6151) needs protected letters written next to the expansion.
- `writerTargets` has no entry for export or declare.
- `bareExportRefusal` looks up the literal text `$N=v`.
- `trackVars` knows `N=PAGER` (`c.vars`), but nothing resolves N with it.
- `recordLineWrites` cannot record `PAGER` for a later bare `export PAGER`.

### R4: the merged GWP-752 scan `integerNames(text)` (:7494)

- **Shape.** `integerNames` makes the flattened text with `text.replace(/\\([\s\S])/g, '$1').replace(/['"]/g, '')`, then
  reads it twice:
  - `toks` (the operator-split tokens): used only to count the name occurrences.
  - `scan = integerScanTokens(flat)` (:7432): collapses a simple `${x}` into one `$x` word, opens `$(` like `(`, and
    splits with the same operator regex.

  `commandPositions(scan, sep)` (:7450) marks the tokens where bash looks for a command word. The declaration loop walks
  `scan`.
- **Joining continued lines.** The backslash is dropped first, so a backslash-newline becomes a newline, which is a
  separator token. `declare \<nl> -i n` is read as `declare` and then a new command.
- **Brace expansion.** The token regex makes `{` and `}` separators. `{-i,n}`, `-{i,g}`, `-g{i,}` and `{m,n}` are cut into
  pieces before the flag and operand loops see them.
- **Over-refusal: fixed in GWP-752 review.** A token holding `$` now starts a declaration reading only when
  `atCommand[i]` holds and the token is not an assignment. `while read a b; do mv "$a" "$b"; done < list` and
  `cp "$a" "$b"; for f in *; …` are allowed on 5051f7945. The run-time forms stay refused: `x=declare; $x -i n`,
  `eval '$x -i n'` (`eval` is in `INT_SCAN_WRAPPERS`) and `trap '$x -i n' EXIT` (the trap text is judged again as a
  line).

### R5: xargs (`xargsRunsInput`, :8578, unchanged by the merge)

- Its loop over the shell words stops at the first word that is not an option (`errexit` in `sh -o errexit -c {}`).
- It takes `words[j+1]` after `-c` as the script, which is `--` in `bash -c -- {}`.
- `shellVerdict` (:3931) already reads these words exactly as bash does:
  - `SHELL_FLAGS`, plus `o`/`O`, which take a value;
  - `SHELL_LONG`, and `SHELL_LONG_VALUES` (`--rcfile`, `--init-file`);
  - `--`/`-` end the options;
  - clusters such as `-ec`.

  The reading is inline, so it cannot be reused yet.

## 3. Options compared

| Part | Option A | Option B | Choice |
|---|---|---|---|
| R1 | Keep `null`; special-case GIT_SSH_COMMAND and DOCKER_HOST in `bareExportRefusal` | Store `{text, dyn, raw}`; one function judges a declared or exported assignment on both paths; resolve known values in addition to the text | **B**: one rule, and it closes the `K='x; ssh h'` gap instead of copying it |
| R2 | A second regex for `-$F` in `trackVars` | Extract the option reading of `namerefRefusal` into a helper; `trackVars` reports "unknown after this segment" | **B** (the card requires one helper) |
| R3 | Extend `gluedNameRefusal` | Resolve the name part with `resolveCommandWord`, rebuild the word with the known name, judge it as a line in the same shell, and record the name in `lineWrites` | **B**: the rebuilt word goes through every existing rule, so no new list |
| R4 | A second brace reader in the scan | Join `\<nl>`, then run each flat word through `braceWords` before `integerScanTokens` | **B** (the card requires the existing reader) |
| R5 | Patch the xargs loop for `-o` and `--` | Extract `shellOptions()` from `shellVerdict`; xargs uses it | **B** (the card requires the existing reader) |

## 4. Design

The names below are suggestions. Keep the file's conventions: comments that open with the card key, `loadsCode`/`refuse`
messages, and no new protected-name lists.

### R1: the two-step export judged like the one-step

1. **Data model.** In `Ctx.lineWrites` (:1872) and `recordLineWrites`, replace `string | null` with:
   ```ts
   /** GWP-759: a value the line writes into a name; null when it is not known (`+=`, a subscript, input). */
   type LineValue = { text: string; dyn: boolean; raw: string | null } | null;
   lineWrites?: Map<string, LineValue[]>;
   ```
   - `assign(w, dyn, raw)` stores `{ text: w.slice(eq + 1), dyn, raw: rawWordAt(seg, i) }`. It still stores `null` for
     a `[` or `+` in the left-hand side.
   - `assignDefaults` and `writerTargets` values become `{ text, dyn: false, raw: null }` when known, and `null`
     otherwise.
   - Remove duplicates by comparing `text + dyn`.
   - **Fail closed at the cap.** When a name already has `MAX_CANDIDATES` values, replace the last one with `null`
     instead of dropping the new value.
   - Also update the `writes` copy in `judgeParsed`.
2. **One function judges a declared or exported assignment.**
   ```ts
   /** GWP-759: `export NAME=value` and the declarers' assignments, also a bare export of a value the line wrote. */
   function declaredAssignRefusal(w: string, c: Ctx, seg: Segment, dyn: boolean, raw: string | null): GuardVerdict | null {
     return assignRefusal(w, c, seg, dyn, false, raw) ?? gitLoadVarRefusal(w);
   }
   ```
   - Call it from `exportedCommandVars` for every `isAssign` word of `export`, `declare`, `typeset`, `local` and
     `readonly`. It replaces `commandVarRefusal(a, c, dyn) ?? gitLoadVarRefusal(a)`.
   - Call it from `bareExportRefusal` for each recorded `LineValue`; a `null` value keeps today's
     `varWriteRefusal(a, null, …)`.
   - A recorded value goes through `varWriteRefusal(target, text, c, seg, how, exported, { dyn, raw })`. The new
     optional last parameter defaults to today's meaning: `value === null` means dyn.
   - Leave the DOCKER_HOST/DOCKER_CONTEXT regex in `judgeSegment` as it is. `assignRefusal` now also covers `typeset`,
     `local` and `readonly`.
   - Effect, tightening only: `export KUBECONFIG=/x`, and `typeset -x` or `local` of `DOCKER_HOST=tcp://…`, are refused
     like the plain assignment. The normal-commands fixture has no such line; its only export is
     `export NODE_ENV=production`.
3. **Known values in a value with expansions** (in `commandVarRefusal`, which `assignRefusal` uses).
   - Add a `raw: string | null` parameter, passed from:
     - `judgeSegment`'s prefix loop (`rawWordAt(seg, i)`);
     - `exportedCommandVars` (`rawWordAt(seg, offset + i)`);
     - `varWriteRefusal` (the recorded `raw`).
   - When `dyn` and `raw !== null`:
     ```ts
     const r = resolveCommandWord(raw, false, values); // `values`: see below
     for (const fields of r.cands) {
       const lit = fields.join(' ');                    // `NAME=…` with the known values in place
       const v = commandVarRefusal(lit, c, false, null); // judged as a value written out
       if (v) return v;
     }
     // then today's check on the text as written (plain ssh, or refused as a run-time value)
     ```
   - Known values are checked **in addition to** the text as written, never instead of it. This only adds refusals, and
     it is the only way R1 stays inside "no refused line becomes allowed".
   - `values` for the one-step and prefix forms is `c` (the values at that point of the line, in order).
   - For a bare export, the value was taken when the assignment ran, which may be earlier. So use every value the line
     gives each name, in any order: a `Pick<Ctx,'vars'|'varsUnknown'>` whose sets are `c.vars` merged with the literal
     texts of `c.lineWrites` (`null` for a dyn or unknown one).
   - `resolveCommandWord` already returns `unknown` for `$( )` and for names the line does not set. Then nothing is
     added and today's check decides, which is also what the one-step form does.
4. **The AC table afterwards** (the two-step form gets the same verdict as the one-step form):
   - Allowed in both forms: `K=~/.ssh/id; … export GIT_SSH_COMMAND …; git fetch`.
   - Allowed in both forms: `DOCKER_HOST=unix://$XDG_RUNTIME_DIR/…; export DOCKER_HOST; …`.
   - Refused in both forms, and as a prefix: `K='x; ssh h'; …`.
   - Refused in both forms: `PAGER="less $X"`, `EDITOR="vim $F"`, `BASH_ENV=$HOME/x`, `LD_PRELOAD=$L`,
     `GIT_EXEC_PATH=$G`, and the literal `GIT_EXEC_PATH=/usr/lib/git-core`.
   - Allowed in both forms: `PAGER=less`.

### R2: an option word that may be `-n`

1. Extract the option-word reading from `namerefRefusal`:
   ```ts
   /** GWP-759: the option words of declare/typeset/local read as bash makes them (also from run-time words). */
   interface DeclOptions {
     args: Array<{ word: string; dyn: boolean; run?: boolean }>;
     unknown: string[];        // run-time words the guard cannot resolve
     literalDyn?: string;      // a run-time word after a written-out -n (refused by namerefRefusal as today)
     nameref: boolean;         // some reading makes it a nameref
   }
   function declOptions(words: readonly string[], seg: MaybeShellSegment, k: number, c: Pick<Ctx,'vars'|'varsUnknown'>): DeclOptions
   ```
   `namerefRefusal` keeps the rest of its body. Where it returns early today (`if (literal) return loadsCode(…)`), it now
   returns that refusal when `literalDyn` is set.
2. `trackVars`:
   - Before reading `words[0]`, skip leading assignment words and `command`/`builtin`, as `recordLineWrites` does.
   - For a declarer, compute `declOptions(words, seg, start, here).nameref || literal -n` **before** `trackVars` changes
     anything.
   - Return the result as `unknownAfter: boolean` (today `trackVars` returns `void`).
   - Keep the existing literal regex for `export` and `readonly`, so their behaviour does not change.
3. `judgeParsed`:
   ```ts
   const after = trackVars(seg, here, parsed.compound);
   // …
   judgeSegment(seg, here);
   if (after) here.varsUnknown = true;
   ```
   - The literal `-n` case stays immediate, as today.
   - Only a run-time option word waits until its own segment has been judged, so `namerefRefusal` reads F with its known
     value. The rows at writers.test.ts:365 and :384 stay allowed.
4. Result:
   - `F=n; X=ls; declare -$F r=X; r=rm; $X` gives `command_unknown` for `$X`, as the literal `declare -n` does. The same
     holds for typeset, local, `-${F}`, `"-$F"`, `O=-n; declare $O`, `builtin declare -n` and `command declare -n`.
   - `F=a; …` stays allowed.

### R3: a name taken from a variable (a new function in the `writerVerdict` chain, and `recordLineWrites`)

1. `runtimeNameRefusal(words, seg, k, c)`. Call it in `writerVerdict.run` after `exportedCommandVars`, for `words[0]` in
   export, declare, typeset, local and readonly.
   - **Candidates.** An operand is a candidate when `seg.dyn[k+i]` is set, `raw = rawWordAt(seg, k+i)` is not null, and
     `!RAW_ASSIGN.test(raw)` (the name part holds an expansion).
   - **Split.** Find the first `=` in `raw` that is outside `${…}`, `$(…)`, `$[…]`, backticks and single quotes. An `=`
     inside double quotes counts, because bash's export finds it after expansion (`"$N=v"` sets N's value). Call the two
     parts `rawName` and `rawValue`. If `rawName` has an odd number of unescaped `"`, append `"` to it and prepend `"` to
     `rawValue`.
   - **Resolve the name.** With a cut, take `r = resolveCommandWord(rawName, seg.glob?.[k+i] === true, c)`.
     - If `r.unknown`, skip the word, which keeps today's verdict (the AC requires this).
     - Otherwise, for each candidate `fields`, the last field is the name. Any earlier fields are extra bare names,
       because bash splits an unquoted expansion.
   - **Without a cut** (`export $N`), resolve the whole raw word the same way. Each field is a name, or an assignment
     when the value holds `=` (`N='PAGER=x'`).
   - **Judge.** Rebuild the segment's text with the word replaced by
     `[...extra.map(shellQuote), shellQuote(name) + '=' + rawValue]`, and call `judgeLine(text, sameShell(c))`. This is
     the existing "derived text in the same shell" pattern. Return a refusal as it is.
   - Every existing rule then judges `export PAGER='ssh h'` exactly as if it were written out: `commandVarRefusal`,
     `gitLoadVarRefusal`, `codeAssign`, the DOCKER regex, R1's `declaredAssignRefusal` and `gluedPlainRefusal`. No new
     name list is needed.
   - Count each derived judgement with `spendArg`/`MAX_ARG_JUDGEMENTS`, as `commandValueRefusal` does, so a long line
     cannot multiply the work.
2. `recordLineWrites`: after the main loop, add a pass over the operands of a declarer, `export` or `readonly` whose name
   is built at run time.
   - Resolve `rawName` with `resolveCommandWord`, against a values view built from `into` itself (literal texts, `null`
     for the rest).
   - Add each known name with the `LineValue` of `rawValue`: `dyn = /[$`]/.test(rawValue)`, and `text` is the
     quote-removed `seg.words[i]` text after the `=` (or `null` when the two cannot be lined up).
   - This makes `declare $N=v; export PAGER` reach `bareExportRefusal`, even for a name whose declare alone is allowed.
3. An unknown N (`export $X=…`, `export APP_$SUFFIX=1`) keeps today's verdict: allowed. A known harmless name
   (`N=APP_X; export $N=1`) is allowed.

### R4: the integer scan reads brace expansion and continued lines (`integerNames`, :7494)

The merged scan feeds `flat` to two readers: the operator regex for `toks` (name counts) and `integerScanTokens(flat)`
for `scan`. Change only how `flat` is built, so both readers, and `commandPositions`, see the expanded words.

```ts
// join continued lines first (bash removes backslash-newline before it splits words), then drop quotes and backslashes
const joined = text.replace(/\\\n/g, '').replace(/\\([\s\S])/g, '$1').replace(/['"]/g, '');
// GWP-759: each word as bash brace-expands it, read with the guard's own brace reader
const parts: string[] = [];
for (const w of joined.replace(/\n/g, ' \n ').split(/[ \t]+/)) {
  const words = braceWords(w);
  if (words === null) {
    any = true; // more than MAX_BRACE_WORDS words: every name counts (fail closed)
    parts.push(w);
  } else parts.push(...words);
}
const flat = parts.join(' ');
```

Notes for the builder:

- `braceWords` already skips the `{` of `${…}`, so `integerScanTokens` still collapses `${x}` into one `$x` word
  afterwards.
- A lone `{` or `}` of a group has no matching pair in its word, so it is kept and stays a separator for
  `commandPositions`.
- `braceWords` returns `[w]` for a word with no brace expansion. The word is quote-removed, so `"{-i,n}"` also expands
  here. That only refuses more (the scan's documented rule: "finding too much only refuses more"). Calling
  `braceExpands` on the raw text is not needed and cannot line up with `flat`.
- `any` must be declared before this block (today it is declared after `flat`).
- The expanded words then read as follows:

  | Written | Read as |
  |---|---|
  | `{-i,n}` | `-i n` |
  | `-{i,g}` | `-i -g` |
  | `-g{i,}` | `-gi -g` |
  | `-i {m,n}` | `-i m n` |
  | `declare \<nl> -i n` | `declare -i n` |

- The flag and operand loops, `integerScanTokens`, `commandPositions` and the `tokens` count stay as they are.

**R4b (changed by the merge).** The design for b40191446 restricted the "token holding `$`" trigger to command position.
GWP-752's review already did this (`commandPositions`, `INT_SCAN_KEYWORDS`, `INT_SCAN_WRAPPERS`), and
`while read a b; do mv "$a" "$b"; done < list` is allowed on 5051f7945. R4b is now a check only: add the allowed rows
listed in §5, and make sure the brace step above does not break them. Do not change `commandPositions`. Every row of
`devops-guard-integer-writers.test.ts` must stay green.

### R5: xargs uses the shell's own option reader (`shellVerdict` :3931; `xargsRunsInput` :8578)

1. Extract from `shellVerdict`:
   ```ts
   /** GWP-759: a shell's options read as bash reads them (`-o errexit`, `-O x`, `--rcfile f`, `-ec`, `--`). */
   function shellOptions(words: readonly string[]): { bad?: string; cFlag: boolean; sFlag: boolean; info: boolean; operand: number }
   ```
   - `words[0]` is the shell.
   - `operand` is the index of the first word after the options; with `-c`, that word is the script.
   - `bad` is the option that `shellVerdict` refuses today with `wrapperOption`.
   - `shellVerdict` then reads `const o = shellOptions(words); if (o.bad) return wrapperOption(o.bad, shell);` and uses
     `o.operand` where it used `i`. Its behaviour does not change.
2. In `xargsRunsInput`, replace the loop after `if (!SHELLS.has(baseName(head))) return false;` with:
   ```ts
   const o = shellOptions(words.slice(i));
   if (o.bad !== undefined) return true;          // an option the guard cannot read: the input may be the script
   if (!o.cFlag) return false;
   const script = words[i + o.operand];
   return script === undefined || (replace !== null && replace !== '' && script.includes(replace));
   ```
   - Refused afterwards: `sh -o errexit -c {}`, `bash -c -- {}`, `bash -c -e {}`, `bash -O extglob -c {}`,
     `bash --norc -c {}` and `bash -ec {}`. bash ran the input in all of them.
   - Still allowed: `xargs -I{} sh -c 'echo "$1"' _ {}`, and `xargs` with grep, wc and node.

### R6: docs/security/devops-guard-limits.md

- **The row "A variable name made only of expansions"** (:118):
  - Remove `read $V` from the examples. Say that a writer with a run-time name is refused unless the line set the name
    (GWP-750; this is already in the "Other ways" row).
  - Add that a name the line set to a known value is now judged as that name: `N=PAGER; export $N=…`, `export "$N=…"`,
    `declare -x $N=…`, `declare $N=…; export PAGER`, and the same with typeset, local and readonly.
  - Name what stays open: a name from a variable the line does not set or cannot know (`export $X=…`,
    `export "$(cmd)=v"`), and a name whose word cannot be lined up with its raw text.
  - `export PAG${X}ER='ssh h'` has been refused since GWP-752 (`gluedPlainRefusal`; confirmed on 5051f7945). Move it out
    of the open list.
- **The row "Writers into an integer variable"** (:120):
  - Add the brace-expanded and continued declarations to what is covered.
  - The command-position rule is already described there. Replace "a declaration whose command word is built in a way
    the scan does not see" with what actually stays open: a run-time command word outside the command positions the row
    lists that bash still resolves in the same shell. None is known.
- **Other rows:**
  - xargs (:111): add `-o VALUE`, `-O`, long options, and `--` before the script.
  - The GIT_SSH_COMMAND row (exported values): values with expansions are judged with the values the line gives them.
    Still open: a value from the environment or a substitution is judged on its text only (`ssh -i $K` with K from the
    environment is allowed, as before).

## 5. Acceptance criteria, design and tests

Add a new describe block `GWP-759` in `apps/runner/test/devops-guard.test.ts`.

- Reuse the `WRAPPERS` from `devops-guard-integer-writers.test.ts`, and add
  `['after a here-string', f => \`cat <<< x; ${f}\`]` and `['after a redirection', f => \`echo x > /tmp/o; ${f}\`]`.
- Use `cfg()` for refused rows.
- Use the "on" access (`allowInstall`, `allowDocker`, `allowedPaths: [CWD, '/tmp']`) for allowed rows, because
  `cp "$f" out/` needs a writable worktree.

| AC | Design | Test rows |
|---|---|---|
| R2–R5 refused, for all builtins and in all positions | §4 R2–R5 | `refusedEverywhere` for every row below. **R2:** 3 builtins × (`-$F`, `-${F}`, `"-$F"`, `$O`), plus `builtin declare -n` and `command declare -n`. **R3:** 6 names × (`export $N=v`, `export "$N=v"`, `export "$N"=v`, `declare -x $N=v`, `declare $N=v; export NAME`, `typeset -x`, `local -x` in `f(){…}`, `readonly $N=v; export NAME`). Use a value that the one-step form refuses for that name: `'ssh h'` for PAGER, EDITOR and GIT_SSH_COMMAND; `/tmp/x` for GIT_EXEC_PATH and BASH_ENV; `/tmp/x.so` for LD_PRELOAD. **R4:** 5 forms × declare/typeset/local, then `read n < f`. **R5:** `sh -o errexit -c {}`, `bash -c -- {}`, `-ec`, `-O extglob -c`, `--norc -c` |
| R1: the two-step form gets the one-step verdict | §4 R1 | A table over PAGER, GIT_EXEC_PATH, BASH_ENV, LD_PRELOAD, GIT_SSH_COMMAND, EDITOR and DOCKER_HOST × {literal value, `$V`, `${V}`, `$(cmd)`}, asserting `judge(two).decision === judge(one).decision`. Explicit allowed rows for the key-path and `$XDG_RUNTIME_DIR` examples. Explicit refused rows for `K='x; ssh h'` in the one-step, two-step and prefix forms |
| R2: one shared helper | §4 R2 | The existing writers.test.ts rows :322–391, unchanged, and the new R2 rows |
| R3: an unknown name keeps its verdict | §4 R3.3 | Allowed: `export $X=1`, `export APP_$SUFFIX=1`, `export APP_${ENV}=1`, `N=APP_X; export $N=1` |
| R4: reuses the brace reader | §4 R4 | The R4 rows; all of devops-guard-integer-writers.test.ts stays green |
| R5: reuses the script-word reader | §4 R5 | The R5 rows; the existing xargs rows stay as they are |
| Normal lines stay allowed | §4 R4b (a check only since the merge) | Allowed: `for f in *.txt; do cp "$f" out/; done`, the same with `mv`, `while read a b; do mv "$a" "$b"; done < list`, `export APP_$SUFFIX=1`, `ls \| xargs grep foo`, `ls \| xargs -0 wc -l`, `find . -name '*.js' \| xargs node --check`, `ls \| xargs -I{} grep foo {}`. Add these lines to `fixtures/devops-normal-commands.txt` too |
| No regression against real bash | The fail-closed rules in §4 | All existing guard suites unchanged and green; the probe lines of §2 |
| Suites, type check, lint | — | `devops-guard*.test.ts`, `devops-guard-for.test.ts`, `pnpm -C apps/runner typecheck`, lint |
| Docs | §4 R6 | Review |

**Real-bash check (test plan item 9).** Run every new refused row with a harmless marker (`touch "$M"` instead of
`ssh h`), and record RAN or not in the PR notes. §2 has the result for the card's forms: all RAN. The controls (`F=a`,
`declare n` without `-i`, `sh -c 'echo "$1"' _ {}`) did not.

## 6. Risks

- **Size:** about 250–350 changed lines in a file of over 9,000 lines: five functions, and one new helper per part. The
  card is already marked large.
- **R1 widening:** `varWriteRefusal`, `assignRefusal` and `commandVarRefusal` get optional parameters, and every caller
  keeps its default. Search for all callers: `fdVarRefusal`, `assignDefaultRefusal`, GWP-752's `integerWriterRefusal`,
  the coproc path and `varWriterRefusal`.
- **R1 tightening:** `export KUBECONFIG=…`, and `typeset`/`local`/`readonly` of DOCKER_HOST, DOCKER_CONTEXT or
  KUBECONFIG, are now refused like the plain assignment. This is intended, because they are protected names, but say so
  in the PR.
- **R2 order:** set the flag after `judgeSegment`, or the existing allowed rows break (see §2).
- **R3 cost:** derived lines are judged again. Bound the work with `spendArg`, and stop at the first refusal.
- **R4:** the brace step changes the input of GWP-752's `commandPositions`. Run the full integer-writers suite and the
  new allowed loop rows together.

## 7. Assumptions about GWP-752, checked against the merge (5051f7945)

1. **Holds.** The integer scan is still one function over the top-level text (`integerNames(text)`). It drops `\` before
   lines are joined, and its tokenizers split on `{`/`}`. The merge added `integerScanTokens` and `commandPositions` on
   top. §4 R4 now names where the brace step goes: in building `flat`, before both tokenizers.
2. **Holds.** `xargsRunsInput` is unchanged from b40191446 and still has its own loop over the shell words. R5 stands.
3. **Did not hold.** GWP-752's review replaced the "any token with `$`" trigger with `commandPositions`.
   `while read a b; do mv "$a" "$b"; done < list` is allowed on 5051f7945. R4b is now a check only (§4 R4b), and the R4
   code sketch was rewritten for the merged scan.
4. **Holds.** The merge did not change `recordLineWrites`, `lineWrites`, `bareExportRefusal`, `trackVars` or
   `namerefRefusal`; the only change to guard.ts after b40191446 is the integer scan. R1–R3 stand. The line numbers in
   §2 are from 5051f7945.
5. **Holds.** `export PAG${U}ER='ssh h'; git log` is refused on 5051f7945. R6 moves that example out of the open list.
