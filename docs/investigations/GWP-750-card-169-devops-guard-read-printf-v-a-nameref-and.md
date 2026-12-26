# GWP-750: DevOps guard: `read`, `printf -v`, a nameref and other writers may not set the protected variables

Design report. Repository GuildwiseHQ, `apps/runner/src/devops/guard.ts`, guard tests,
`docs/security/devops-guard-limits.md`. Builds on GWP-749 (merged at eb44bb498), which builds on GWP-723, GWP-735 and
GWP-737.

**Revision (assumption review, 2026-12-26).** The first version was written before GWP-749 landed, without the code.
This version was checked against `guard.ts` at eb44bb498. What changed is marked **[rev]**; section 11 lists each
assumption with its result. In short: the shared check, `writerVerdict` and the arithmetic helpers landed as assumed.
Three things in the first version were wrong for the landed code:

- an unknown value cannot become an empty value: the value predicates allow an empty one (4.1);
- the lexer drops `coproc NAME`;
- `trackVars` runs before the segment is judged and makes every variable unknown after a `declare -n` (4.2, 4.4).

The two thread notes from Ada (26 December) are folded in as 4.10.

## 1. The question

The guard refuses `GIT_EXEC_PATH=/tmp/x` and `export GIT_EXEC_PATH=/tmp/x`. bash can set the same variable with other
builtins and expansions: `read`, `mapfile`/`readarray`, `getopts`, `printf -v`, `for`/`select`, a nameref, and
`${NAME=word}`/`${NAME:=word}`. A later `export NAME`, an earlier `declare -x NAME` or `set -a` then puts the value
into the environment of `git`. GWP-723's `gitSessionWriter` handles only the git session names (`GIT_CONFIG_COUNT`,
`GIT_CONFIG_KEY_n`, `GIT_CONFIG_VALUE_n`). What has to change so that every writer is refused for every variable a plain
assignment may not set, with one protected set and without breaking normal use?

## 2. Findings

### 2.1 What bash really writes (bash 5.3.9, `V` = the probe variable, unset at the start)

| Line | V in the shell | V seen by a child |
|---|---|---|
| `read V <<< /tmp/x` | `/tmp/x` | no |
| `read -r V <<< /tmp/x; export V` / `declare -x V; read V <<< /tmp/x` / `set -a; read V <<< /tmp/x` / `set -o allexport; read V …` | `/tmp/x` | **yes** |
| `read -ra V`, `read -aV` (glued), `read -rd '' V`, `read -p p V`, `read -r -- V`, `read -r a V`, `read 'V[0]'`, `read -r V[0]`, `read -t 1 V`, `read -u 0 V`, `read -N 6 V`, `read -n6 -s V`, `read -ei x V`, `read -E V` | `/tmp/x` | no |
| `read -rpV x` (`-p` takes the glued `V` as its prompt) | unset (`x` is written) | no |
| `command read V`, `builtin read V`, `eval 'read V'`, `while read V; do …`, `IFS= read -r V` | `/tmp/x` | no |
| `mapfile V < f`, `mapfile -t V`, `readarray -t V`, `mapfile -tO0 V`, `mapfile -d '' -n 1 -s 0 -u 0 -c 1 -C : V` | `a` (element 0) | no |
| `mapfile -C 'echo RAN >&2; :' -c 1 V < f` | `a` | no, **and the callback runs** (prints `RAN` twice) |
| `getopts ab V -a` / `set -a; getopts ab V -a` | `a` | no / **yes** |
| `printf -v V %s /tmp/x`, `printf -vV …`, `printf -v V[0] …`, `printf -v 'V' …`, `printf -v "V" …`, `printf -v V -- %s /tmp/x`, `builtin printf -v V …`, `command printf -v V …` | `/tmp/x` | no |
| `printf -- -v V` | unset (`-v` is the format) | no |
| `for V in /tmp/x; do :; done` | `/tmp/x` | no (yes after `set -a` or `declare -x V`) |
| `for V do :; done`, `for V in; do :; done` | unset here (iterates over `$@` / nothing) | – |
| `select V in /tmp/x; do break; done <<< 1` | `/tmp/x` | no |
| `sleep 0 & wait -n -p V` (`; export V`) | the pid | no (yes) |
| `coproc V { cat; }` | `63` (array of fds; also sets `V_PID`) | no; an exported V **stops being exported** (it becomes an array) |
| `declare -n r=V; r=/tmp/x`, `typeset -n r=V; …`, `f(){ local -n r=V; r=/tmp/x; }; f`, `declare -nx r=V; r=/tmp/x` | `/tmp/x` | no |
| `declare -n r=V; read r`, `printf -v r`, `mapfile r`, `getopts a r -a`, `: ${r:=x}`, `r+=x`, `declare r=x`, `local r; r=x` | written | no |
| `declare -n r=V; export r=/tmp/x` / `declare -n r=V; export r; r=/tmp/x` / `declare -n r=V; declare -x r; r=/tmp/x` | `/tmp/x` | **yes** |
| `declare -n r=V; declare -n s=r; s=/tmp/x` (chain) | `/tmp/x` | no |
| `declare -n r='V[0]'` / `declare -n r=V\[0\]`; `r=/tmp/x` | `/tmp/x` | no |
| `declare -a a; declare -n r='a[V=7]'; r=1` (subscript of the target is arithmetic) | `7` | no |
| `N=V; declare -n r=$N; r=/tmp/x` (target built at run time) | `/tmp/x` | no |
| **`declare -n r; r=V; r=/tmp/x`**, `declare -n r; read r <<< V; r=…`, `declare -n r; printf -v r %s V; r=…`, `declare -n r; for r in V; do r=…; done`, `f(){ local -n r; r=V; r=…; }; f` | `/tmp/x`: a nameref **without a value takes its target from the first write** | no |
| `declare -n r=V; for r in /tmp/x` | error: `for` on a nameref sets the target name, not V | – |
| `declare -n r=V; unset r` | **unsets V** | – |
| `declare -n r=V; declare +n r; r=/tmp/x` | unset (`+n` drops the nameref) | – |
| `: ${V=/tmp/x}`, `: ${V:=/tmp/x}`, `: "${V:=/tmp/x}"`, `: ${V[0]:=/tmp/x}`, `echo ${V==/tmp/x}` (value `=/tmp/x`) | written | no (yes after `set -a`) |
| `echo "${X:-${V:=/tmp/x}}"`, `echo "'${V:=/tmp/x}'"`, `echo "${X:-'${V:=/tmp/x}'}"` | written (nested, in double quotes) | no |
| `N=V; : ${!N:=/tmp/x}`, `N=V; : ${!N=/tmp/x}` (indirect) | written | no |
| `y=${V:=…}`, `case ${V:=…} in`, `case a in ${V:=…})`, `[[ ${V:=…} ]]`, `[[ a == ${V:=…} ]]`, `for i in ${V:=…}`, `a=(${V:=…})`, `a[${V:=1}]=1`, `x=$(( ${V:=5} ))`, `: > ${V:=/dev/null}`, `: <<< ${V:=…}`, `: <<E` + `${V:=…}` in the body | written | no |
| `echo ${X:-'${V:=…}'}` (single quotes inside an unquoted `${ }`), `echo $'${V:=…}'`, `echo \${V:=…}`, `: '${V:=…}'`, `: <<'E'` body | not written | – |
| `cat <<< ${V:=…}`, `cat <<E` body, `echo $(echo ${V:=…})` | not written in **this** shell (the redirect is expanded in the child of an external command; a `$( )` is a subshell) | – |
| `echo ${V :=x}` | bad substitution, nothing | – |
| `(( V = 5 )); export V`, `let V=5`, `declare -i V; read V <<< 3+4; export V` (7) | written (exported after `export`) | yes / no / yes |
| `export V=orig; mapfile V <<< /tmp/x` / `read -a V` | V becomes an array: **no longer exported** | no |
| `read V; declare -x V` / `typeset -x V` / `export -- V` / `declare -gx V` / `f(){ read V; }; f; export V` / `{ read V; } <<< …; export V` | `/tmp/x` | **yes** |
| `read V; export -n V`, `read V; readonly V` | `/tmp/x` | no |
| `(read V <<< …); export V`, `echo … \| read V; export V` | unset (the write was in a subshell) | no |

Two side findings, both outside this card (section 7):

- `mapfile -C callback` / `readarray -C` **evaluate the callback as a command** (`RAN` above).
- A writer into a variable with the integer attribute evaluates the data as arithmetic, and an array subscript in it runs
  a command: `declare -a a; declare -i n; read n <<< 'a[$(echo RAN)]'` and `declare -i k; printf -v k %s 'a[$(…)]'` both
  printed `RAN`. With `read`/`mapfile` the data can come from a file the line does not show.

### 2.2 The guard at eb44bb498 **[rev: read this time]**

- **There is no single protected list, and none is needed.** A plain assignment `NAME=value` in front of a command is
  refused by `assignRefusal(w, c, seg, dyn, beforeGit)` (guard.ts:3627). It combines:
  - `codeAssign` (3351): `NAME_TABLES`, `SHELL_ENV_VARS` through `shellEnvRefusal`, and `CODE_VARS`;
  - `subscriptAssign` (3502, GWP-732);
  - `commandVarRefusal(w, c, dyn)` (6029): `COMMAND_VARS`, which includes `PAGER` and `GIT_SSH_COMMAND`;
  - `gitSessionEmptied` (6349, `GIT_SESSION_VARS`);
  - `DOCKER_HOST`/`DOCKER_CONTEXT`/`KUBECONFIG`.

  `export`/`declare` with a value also goes through `gitLoadVarRefusal` (7009, `GIT_LOAD_VARS` from `GIT_LOAD_NAMES`).
- **The shared check landed as assumed**, with a placeholder value of `'10'` (guard.ts:7001):
  ```ts
  function fdVarRefusal(target: string, c: Ctx, seg: Segment): GuardVerdict | null {
    const sub = subscriptOf(target);
    const inSub = sub === null ? null : arithWrite(sub);
    if (inSub !== null) return gitSessionArith(inSub, 'A subscript of a `{NAME}` redirect');
    const w = `${target.replace(/\[[\s\S]*$/, '')}=10`;
    return assignRefusal(w, c, seg, true) ?? gitLoadVarRefusal(w);
  }
  ```
- **An empty value is allowed by every value predicate [rev].** `commandVarRefusal`, `gitLoadVarRefusal` and
  `shellEnvRefusal` return null when the value is `''`. `assignRefusal('PAGER=', …, dyn=true)` is null and so is
  `gitLoadVarRefusal('GIT_EXEC_PATH=')`. With a non-empty placeholder and `dyn = true`:
  - `PAGER=10` is refused by the `dyn` branch of `commandVarRefusal`;
  - `GIT_SSH_COMMAND=10` too (`plainSsh('10')` is false);
  - `BASH_ENV`, `ENV` and `LD_PRELOAD` by `shellEnvRefusal(null)`;
  - `PS4` by `codeAssign`;
  - `GIT_EXEC_PATH`/`GIT_TEMPLATE_DIR`/`GIT_CONFIG_PARAMETERS` by `gitLoadVarRefusal`;
  - the session names by `gitSessionEmptied`;
  - `DOCKER_HOST`/`KUBECONFIG` by `offWorkstation`.
- **`writerVerdict(seg, k, c)` (7609) [rev: signature].** It holds an inner `run(s)`, which takes `words = s.words.slice(k)`
  and returns `stringCommandVerdict(words, s, k) ?? exportedCommandVars(words, s, k, c) ?? gitSessionUnset(words) ??
  gitSessionWriter(words, s)`. `writerVerdict` runs it on the real words and then on the fields words (`fieldsOf`). It
  is called in both places of `judgeSegment`: 7715 for `export`/`declare`/`set`, and 7784 after the wrapper loop.
- **`for`/`select` reach `writerVerdict` [rev: answers 4.3].** The lexer keeps `for V in a b` as one segment with the
  command word `for` (`openFrame`, guard.ts:780). `do`/`done` are dropped as leading or closing words.
  `stringCommandVerdict` (3559) and `gitSessionWriter` (6368) already read `args[0]` of `for`/`select`.
- **`coproc NAME` is dropped by the lexer [rev].** At guard.ts:760–763 the word after `coproc` is removed when a group
  follows. No segment field keeps it.
- **Existing writer rules use lists of their own.** `stringCommandVerdict` covers `read`/`mapfile`/`printf -v`/`for`/
  `getopts` into `SHELL_ENV_VARS`, `CODE_VARS` and `NAME_TABLES`, and a nameref to those names or to a `$` value.
  `CODE_VAR_DEFAULT`, `SHELL_ENV_DEFAULT` and `GIT_SESSION_DEFAULT` cover `${N:=}` in `judgeSegment`, and
  `gitSessionWriter` covers the session names. They stay as they are (their messages are pinned by tests). The new rule
  comes after them.
- **Arithmetic.** `arithProtected = GIT_LOAD_VARS.test` (6441), so arithmetic writes to `GIT_EXEC_PATH`,
  `GIT_TEMPLATE_DIR` and `GIT_CONFIG_PARAMETERS` are **already refused** (`(( GIT_TEMPLATE_DIR = 5 ))`). `arithWrite`,
  `subscriptOf` (6661), `gitSessionArith` (6647) and `gitSessionArithArgs` (6703) exist as assumed. GWP-735's
  `arithCodeArgs` (6829) already refuses a command in the subscript of a name given to `read`, `mapfile`, `getopts`,
  `wait`, `unset`, `printf -v`, `let` and the declare family.
- **`trackVars` (3744) [rev].**
  - **Order:** `judgeParsed` (8148) calls it *before* `judgeSegment` for the same segment.
  - **Namerefs:** any `declare`/`local`/`typeset` word with `-…n` sets `varsUnknown = true` for the rest of the line.
  - **What it records:** plain assignments (with known values) and `{NAME}` fds, the latter as unknown. Other writers
    are marked unknown only when the name is already in the map. Order matters to it: it is not a record of every
    name the line writes.
- **The segment model.** `rawWords`, `dyn`, `glob`, `herestrings: {text, dyn}[]`, `heredocs: {body, quoted}[]`,
  `inputs`, `redirects`, `fdVars`, `arith`. `judgeParsed` already judges every heredoc body as a command line (8144).
- **Ada's note, item 1 (bash 5.3 `${ cmd; }`) has already landed.** `subscriptRunsCode` uses `substitutionAt`, which
  includes `currentShellSubAt` (GWP-735/737, guard.ts:3390). Item 3 (a name operand with a command in its subscript
  for `printf -v`, `read`, `let`) is GWP-735's `arithCodeArgs`. Items 2 and ed50c253 are open (4.10).

## 3. Options

| | A. Extend `gitSessionWriter`'s session-name test to more lists | B. One writer-target finder + the GWP-749 shared check for every target, a nameref rule, a `${NAME=}` scanner, and a line-level "written names" record for bare `export` (recommended) | C. Refuse the builtins (`read`, `printf -v`, `for`, …) whenever a protected name appears anywhere on the line |
|---|---|---|---|
| One protected set | no: a second list (or a copy of `GIT_LOAD_VARS`), forbidden by the card | yes: the same predicates as the plain assignment, through one function | yes |
| Value-aware like the plain assignment (`PAGER=cat`) | no | yes, where the value is visible | no |
| Covers namerefs, `${!N:=}`, a valueless nameref | no | yes | partly |
| False refusals | few | few: only writes into protected names, or names built at run time | many (`echo "$PAGER"; for f in *` …) |
| Size | small | ~240 lines + tests | small, breaks normal use |

**Recommendation: B.** A breaks the "no second list" rule, and C refuses reads of `$PAGER`, which the card keeps
allowed.

## 4. Design

All product code is in `apps/runner/src/devops/guard.ts`. No exported signature changes.

### 4.1 The shared check: `varWriteRefusal` (one source) **[rev]**

Take the body of `fdVarRefusal` out into one function, and let `fdVarRefusal` call it with the value `null` (its
verdicts and messages stay byte for byte the same, because `null` maps to GWP-749's `'10'` placeholder):

```ts
/**
 * GWP-750: the one answer to "may this line set the variable `target`?" for every way bash sets a variable: a plain
 * assignment's predicates, used for a `{NAME}` redirect, `read`, `mapfile`, `getopts`, `printf -v`, `for`, `select`,
 * `wait -p`, `coproc`, a nameref and `${NAME=word}`. `target` may carry a subscript (`a[i]`), which bash evaluates as
 * arithmetic. `value` is the text the variable gets when the line shows it, or null when it is only known at run time.
 */
function varWriteRefusal(target: string, value: string | null, c: Ctx, seg: Segment, how = 'A subscript of a `{NAME}` redirect'): GuardVerdict | null {
  const sub = subscriptOf(target);
  const inSub = sub === null ? null : arithWrite(sub);
  if (inSub !== null) return gitSessionArith(inSub, how);
  // an unknown value must not become '': every value predicate allows an empty value. '10' is GWP-749's placeholder.
  const w = `${target.replace(/\[[\s\S]*$/, '')}=${value ?? '10'}`;
  return assignRefusal(w, c, seg, value === null) ?? gitLoadVarRefusal(w);
}
const fdVarRefusal = (t: string, c: Ctx, seg: Segment) => varWriteRefusal(t, null, c, seg);
```

**A known value is judged like the plain assignment of that value.** `printf -v PAGER %s cat` is judged like
`PAGER=cat`. A known empty value (`printf -v GIT_EXEC_PATH %s ''`) is judged like `GIT_EXEC_PATH=`, which the plain
path also allows; the session names are refused even when empty (`gitSessionEmptied`).

**An unknown value is `null`, never `''`.** Test 5.6 pins this. With `null` the check refuses every protected name,
including the value-dependent `COMMAND_VARS` (2.2). No `unknown` flag on `commandVarRefusal` is needed. Add one only
if 5.6 shows a name that slips through. Never add a list.

**"Protected" is defined once, for tests and the differential run.** A name `N` is protected when
`varWriteRefusal(N, null, …)` refuses it, that is, when `{N}>/dev/null` is refused today. The test derives it through
`classifyCommand('exec {N}>/dev/null')` over candidate names (section 6), so the test holds no list either.

### 4.2 Writer targets: `writerTargets(words, k)` **[rev: placement, coproc]**

A pure function next to `gitSessionWriter`. Its input is the `words` of `writerVerdict`'s `run` (they start at the
command word, after the guard has stripped prefixes, `command` and `builtin`). It returns
`{ target: string; value: string | null; dyn: boolean }[]`, where `dyn` means the target word itself is built at run
time (`seg.dyn` or `seg.glob` at that index, or a `$` in the raw word).

| Command | Options with an argument (bash `internal_getopt`) | Targets |
|---|---|---|
| `read` | `-a NAME` (a target), `-d`, `-i`, `-n`, `-N`, `-p`, `-t`, `-u`; flags `-e -E -r -s` | every operand; value null |
| `mapfile`, `readarray` | `-d`, `-n`, `-O`, `-s`, `-u`, `-c`, `-C` (callback, see 4.7); flag `-t` | every operand; value null |
| `getopts` | none | the second operand; value null |
| `printf` | `-v NAME` (only when it is the first option; `printf -- -v x` is not a write) | the `-v` argument. Value: the format when it has no `%` or `\` and there are no more arguments; the one argument when the format is exactly `%s`; otherwise null |
| `wait` | `-p NAME` (a target); flags `-f -n` | the `-p` argument; value null |
| `for`, `select` (command word `for`/`select`, see 2.2) | – | the word after the keyword (not `((`). One entry per literal word after `in`, with that word as the value. Value null when a word is dynamic or a glob, or when there is no `in` (`for N; do`, `$@`) |

Option parsing follows bash:

- options come first;
- a word `-…` (not `-` alone) is a cluster of letters;
- a letter that takes an argument takes the rest of the cluster (`-aV`, `-vV`, `-pV`), or else the next word;
- `--` ends the options;
- an unknown letter: keep going and treat every later word as a possible target (fail closed);
- quotes are removed from the target word (`printf -v "V"` writes `V`; `words` are quote-removed already).

**`coproc NAME` [rev].** The lexer drops it (2.2). Add an optional `ShellSegment` field `coprocName?: string`, set at
guard.ts:763 where the word is dropped, the way GWP-749 added `fdVars`. In `judgeSegment`, next to the `fdVars` loop,
judge it with `varWriteRefusal(name, null, c, seg)`. Also judge `${name}_PID` the same way: no protected name ends in
`_PID` today, but this keeps the check free of a list. Record both names in `lineWrites` (4.6). `coproc` without a
name (`COPROC`) needs nothing.

**A target built at run time** (`dyn`: `read $N`, `printf -v "$name"`, or a dynamic word in an option position where it
could expand to a name). Resolve it with `resolveCommandWord(raw, glob, c)` (3665, the same expander the command word
uses). Judge every candidate with `varWriteRefusal`. When `unknown` is true, refuse with the new text "a variable name
built at run time (`read $N`)" (`loads_code`, through `loadsCode`). Only writers whose target the guard cannot read are
refused. `read -r -t "$T" line` keeps `$T` as an option argument and is allowed. Today's `seg.dyn` reading of
`read $V` is in the limits doc row "A variable name made only of expansions". This card closes it for protected names
and fails closed for unknown names.

Then add the rule as the last item of `writerVerdict`'s `run` (after `gitSessionUnset ?? gitSessionWriter`, so every
existing verdict and message stays exactly as today). Since `run` is also applied to the fields words, a
`${X:- a GIT_EXEC_PATH}` operand is judged too:

```ts
// in writerVerdict's run(s):
return (
  stringCommandVerdict(words, s, k) ??
  exportedCommandVars(words, s, k, c) ??
  gitSessionUnset(words) ??
  gitSessionWriter(words, s) ??
  varWriterRefusal(words, s, k, c)
);

/** GWP-750: `read`, `mapfile`, `getopts`, `printf -v`, `wait -p`, `for`, `select` may not set what a plain assignment may not. */
function varWriterRefusal(words: readonly string[], seg: MaybeShellSegment, k: number, c: Ctx): GuardVerdict | null {
  for (const t of writerTargets(words, seg, k)) {
    const v = t.dyn ? dynNameRefusal(t, seg, c) : varWriteRefusal(t.target, t.value, c, seg, 'An array subscript');
    if (v) return v;
  }
  return namerefRefusal(words, seg, k, c) ?? bareExportRefusal(words, seg, k, c);
}
```

`writerVerdict` already runs for `set` (7705). `set -a` is handled in 4.6.

### 4.3 `for` and `select` **[rev: settled]**

They reach `writerVerdict` with the command word `for`/`select` (2.2), so the table in 4.2 is enough. Tests in 5.2 pin
each shape: `for V in x; do`, `for V in x\ndo`, `for V do`, `for V; do`, `select V in x; do`, and the same inside
`( )`, `{ }` and `bash -c`.

### 4.4 Namerefs: `namerefRefusal` **[rev: trackVars order]**

For `declare`, `typeset` and `local` with a flag word `-…` that contains `n` and no later `+n` word. `export` is not
included: `export -n` removes the export, it is not a nameref. For each operand:

- `NAME=TARGET` with a literal `TARGET`: refuse when `varWriteRefusal(TARGET, null, c, seg)` refuses. This covers the
  base name and the subscript, so `r='a[GIT_CONFIG_COUNT=7]'` and `r=GIT_EXEC_PATH[0]` are refused too.
  `stringCommandVerdict` (3541) runs first and keeps its messages for `PS4`/`BASH_ENV`/a `$` value.
- `NAME=TARGET` with a dynamic `TARGET` (`$N`, `$1`, `${X:-V}`): `stringCommandVerdict` already refuses a value with a
  `$` or a backtick ("A name reference to …"). **[rev]** `trackVars` runs before `judgeSegment` and sets
  `varsUnknown` for a `-n` line, so the target could never be resolved anyway. Do not try. The existing refusal stands,
  and the fields view needs no extra work.
- `NAME` without a value: refuse ("a nameref without a target: the first write chooses the target", 2.1). bash then
  takes the target from the next `r=…`, `read r`, `printf -v r` or `for r in …`. Refusing the declaration is simpler and
  safer than tracking it.

So `declare -n r=GIT_EXEC_PATH; r=/tmp/x` is refused at the declaration, whatever writes `r` later: an assignment,
`export r=`, `read r`, `unset r`, `${r:=}`, or a chain `declare -n s=r`. These stay allowed:

- `declare -n` alone (a listing) and `declare +n r`;
- namerefs to unprotected names (`declare -n ref=arr`).

### 4.5 `${NAME=word}` and `${NAME:=word}`: `assignDefaults(text)`

A pure scanner over raw shell text, returning `{ target, value: string | null, rawDefault: string, indirect: boolean }[]`.

**Quote state.**

- Unquoted text: `'…'` is skipped, `$'…'` is skipped, and `\x` is skipped.
- Inside `"…"`: `'` is plain text (bash writes in `"'${V:=x}'"`), and `\x` is skipped.
- Inside a `${ … }`: a `'…'` run is skipped only when the `${` is unquoted. In 2.1, `echo ${X:-'${V:=x}'}` does not
  write, while the double-quoted form does.
- When unsure, do not skip: scanning more text only refuses more.

**Matching.** At every `${` that is not skipped, including nested ones (so `${X:-${V:=x}}` is found), match
`^\$\{(!?)([A-Za-z_][A-Za-z0-9_]*)(\[…balanced…\])?(:?=)`. Do not match bash 5.3's `${ cmd; }`: a blank or `|` after
`${` is not this form. `rawDefault` is the text up to the matching `}` (`matchClose`). `value` is that text when it has
no `$`, backtick, quote or glob character, otherwise null. `!` means indirect: the target is the value of the named
variable.

**Judging each hit.**

- A direct hit is judged with `varWriteRefusal(target, value, c, seg)`.
- An indirect hit resolves its name with `lookupVar`. Each known value is judged with `varWriteRefusal`; an unknown one
  is refused ("a name built at run time").
- **[rev, Ada item 2]** For every hit, protected or not, also refuse when the default text holds a command in an array
  subscript. Use `subscriptRunsCode` on `rawDefault` with the quotes removed, or call `subscriptAssign(`${target}=${unquoted}`)`.
  This is the same test the plain assignment uses, so `: ${x:='a[$(id)]'}`, `: ${x='a[${ id;}]'}` and
  `` : ${x:="a[\`id\`]"} `` are refused like `x='a[$(id)]'`. A live `${x:=a[$(id)]}` stores the *output* and is judged as
  the command it runs. Still refuse it when the quote-removed text matches: that fails closed, the same as
  `subscriptAssign` on a plain word.

**Where it runs.** In `judgeSegment`, right after the `fdVars` loop (7650) and before any early return. It scans every
text bash expands for the segment:

- each `rawWords` entry (command, arguments, assignment words, `for`/`case` words, `[[ ]]` operands);
- `redirects` and `inputs` (the raw targets; the builder checks that they keep `${`);
- `herestrings[].text`;
- the bodies of heredocs with `quoted === false`.

Heredoc bodies are also judged as command lines (`judgeParsed`, 8144), so a hit in a body is found there too. `$( )`
and `bash -c` texts are judged as their own lines, so the scanner reaches them by recursion. If a redirect target holds
only quote-removed text, scan `seg.raw` as well (fail closed).

Read-only forms are never hits: `${V}`, `${V:-x}`, `${V-x}`, `${V:+x}`, `${V#x}`, `${V/=/x}`, `${#V}`.

The existing `CODE_VAR_DEFAULT`, `SHELL_ENV_DEFAULT` and `GIT_SESSION_DEFAULT` checks stay first, with their messages.

### 4.6 Bare `export` of a variable the line wrote, and `set -a`

**Line record [rev: its own map].** `trackVars` cannot serve here (2.2): it is ordered and it drops names. In
`judgeParsed`, before the segment loop, build `lineWrites: Map<string, (string | null)[]>` over every segment of the
parsed line (subshells and groups included). It holds:

- plain assignment words (`isAssign`; value null when dynamic);
- `writerTargets`, `assignDefaults` and `fdVars`;
- `coprocName`;
- nameref operands;
- `declare`/`local`/`typeset`/`readonly` `NAME=value` operands;
- arithmetic writes found by `arithWrite` where it returns a name.

Pass it to `judgeSegment` on the `Ctx` as a new optional field `lineWrites`, empty by default. `generalVerdict`,
`findActions` and `startStopVerdict`, which judge synthetic segments, are then unchanged. A `$( )` or `bash -c` text
builds its own record when it is judged, merged with the parent's (this can only refuse more).

**Rule `bareExportRefusal`.**

- **Which builtins:** `export` (no `-n`, `-f`, and not `-p` only), and `declare`/`typeset`/`local` with a flag word
  that contains `x` (not `+x`).
- **Which operands:** every operand without `=` whose base name is in `lineWrites` is judged like
  `export NAME=<value>`. Run `varWriteRefusal(NAME, value, c, seg)` for each recorded value; any refusal refuses.
- **Order does not matter:** `export V; read V` exports the read value too.
- **A name the line did not write:** a bare `export NAME` keeps today's verdict.
- **A visible value:** the verdict is the same as `export NAME=value`. `PAGER=cat; export PAGER` is judged like
  `export PAGER=cat`, and `GIT_EXEC_PATH=/tmp/x; export GIT_EXEC_PATH` is refused by `gitLoadVarRefusal`.

**`set -a`.** A line turns on allexport through `set` with a flag word that holds `a`, through `set -o allexport`, or
through a child shell started with `-a` in `shellVerdict`. Then every plain assignment on that line is also judged
with `gitLoadVarRefusal`, because bash exports it. The plain prefix loop in `judgeSegment` (7689) only runs
`assignRefusal`. Put a `c.allExport` flag on the line's `Ctx` (set in `judgeParsed` when any segment turns it on: order
is ignored, which can only refuse more), and in that loop run `?? (c.allExport ? gitLoadVarRefusal(w) : null)`. Writers
are refused anyway (4.2–4.5), so `set -a; read GIT_EXEC_PATH` is refused by those rules.

### 4.7 Also in scope, small **[rev]**

- **Arithmetic writes.** They are already refused for every `GIT_LOAD_VARS` name (`arithProtected`, 2.2). For other
  protected names (`let PAGER=1`, `(( BASH_ENV = 1 ))`): where `arithWrite` finds a write to a plain name, judge it with
  `varWriteRefusal(name, null, c, seg)` too. This needs `arithWrite` (or a sibling) to return any written name, not only
  `arithProtected` ones. If that is more than about 40 lines, leave it: say so in the handoff and file it with
  `aom backlog suggest`. Such a value is always an integer, so the risk is low. Record the names that are found in
  `lineWrites`.
- **`mapfile -C callback`**: bash evaluates the callback as a command (2.1). When `writerTargets` meets `-C`, judge the
  callback text as a command line with `judgeLine(`${callback} 0 x`, sameShell(c))`. If the guard already refuses it,
  keep that.

### 4.8 What does not change

`assignRefusal`, `commandVarRefusal`, `gitLoadVarRefusal`, `exportedCommandVars`, `gitSessionWriter`, `gitSessionUnset`,
`stringCommandVerdict`, GWP-723/735's arithmetic rules and messages, and GWP-749's reader and fields view. A rule is only
added after them, so no line refused today becomes allowed. Reads stay allowed: `echo "$GIT_EXEC_PATH"`, `echo $PAGER`,
`${PAGER:-less}`.

### 4.9 Size and risk

About 240 lines of product code and 300+ lines of tests, in the security core: **large** (recorded).

| Part | Lines |
|---|---|
| `writerTargets` | ~80 |
| `assignDefaults` | ~55 |
| nameref | ~25 |
| line record, bare export and `set -a` | ~45 |
| shared check | ~10 |
| `coprocName` | ~10 |
| 4.10 | ~15 |

Risks:

- **False refusals of normal scripts.** Only these are refused: a write into a protected name, a target built at run
  time, a valueless nameref, and a default text with a command in a subscript. The fixture replay and 5.4 catch
  regressions. If a fixture line trips a new rule, do not narrow the rule on your own: ask.
- **Raw texts for `assignDefaults`** (4.5): check that redirect targets keep `${`. A test for each position shows a gap.
- **Value-dependent predicates with an unknown value** (4.1): pinned by test 5.6.

### 4.10 The thread notes from Ada (26 December) **[rev: new]**

1. **bash 5.3 `${ cmd; }` / `${| cmd; }` in a subscript.** Already closed by GWP-735/737 (`substitutionAt` includes
   `currentShellSubAt`). No code is expected. Add refused rows (5.8) for each form Ada lists:
   - plain assignment, `declare`, `local`, `export`, `readonly`;
   - `read` from a here-string, `printf -v`, `for`, `select`;
   - a prefix before `bash -c`;
   - `[[ -eq ]]`, `test -v`, `[ -v ]`, `[[ -v ]]`.

   If a row passes, the fix goes into `substitutionAt`, not a new check.
2. **The assign-default expansion with such a subscript in its default text**: 4.5, last item of "Judging each hit",
   for all three substitution forms.
3. **A name operand that is an array element with a command in its subscript** (`printf -v 'a[$(id)]'`,
   `read 'a[${ id;}]'`, `` let 'a[`id`]=1' ``): already GWP-735's `arithCodeArgs`. Add rows only (5.8).
4. **Backlog item ed50c253**: `subscriptRunsCode` skips a name right after `${` (3374). That is right for a whole
   value, but `read`/`mapfile` can split a here-string or heredoc there and keep only the part after the brace. This
   happens with a non-default `IFS`, or with `-d`, `-n` or `-N`. Fix: give `subscriptRunsCode` a parameter
   `skipExpansionName = true`, and call it with `false` from `subscriptHerestring` (3515), for here-strings with
   `dyn === false` and for heredoc bodies with `quoted === true`. Unquoted heredoc bodies and dynamic here-strings are
   expanded by bash, so there the skip stays right. Refused rows (5.8):
   - `IFS='{' read -r a b <<< 'x${a[$(id)]}'`
   - `read -n 3 a b <<< '${a[$(id)]}'`

   Optional (not required): make the scanner linear on a long unterminated subscript.
5. **Limits doc**: name what the text cannot show, and do not refuse it: a value put together from two or more
   assignments, and a value that `read` receives from a pipe or a process substitution. Say what holds (section 8).

## 5. Tests

New file `apps/runner/test/devops-guard-writers.test.ts`. Copy the setup (`off()`, `judge`) and the position wrappers
from `devops-guard-arithmetic.test.ts` and `devops-guard-dollar-brace.test.ts`: first segment, after `&&`, `||` and
`;`, in a pipeline, `( )`, `{ ; }`, and nested `bash -c`. No existing test or fixture line changes.

1. **The nine card lines**, as real bash, each in every wrapper position: refused.
   1. `read GIT_EXEC_PATH <<< /tmp/x; export GIT_EXEC_PATH; git status`
   2. `declare -x GIT_EXEC_PATH; read GIT_EXEC_PATH <<< /tmp/x; git status`
   3. `set -a; read GIT_EXEC_PATH <<< /tmp/x; git status`
   4. `declare -n r=GIT_EXEC_PATH; r=/tmp/x; git status`
   5. `printf -v GIT_TEMPLATE_DIR %s /tmp/t; export GIT_TEMPLATE_DIR; git init`
   6. `printf -v GIT_CONFIG_PARAMETERS %s "'core.pager=ssh host'"; git status`, and the same with `export GIT_CONFIG_PARAMETERS;`
   7. `printf -v PAGER %s 'ssh host'; export PAGER; git log`
   8. `read -r GIT_SSH_COMMAND <<< 'ssh -o ProxyCommand=x host'; export GIT_SSH_COMMAND; git fetch`
   9. `mapfile GIT_EXEC_PATH < f; git status`, `for GIT_EXEC_PATH in /tmp/x; do git status; done`, `: ${GIT_EXEC_PATH:=/tmp/x}; git status`, `: ${GIT_EXEC_PATH=/tmp/x}; git status`
2. **One refusal per writer**, each with one name of each group (`GIT_CONFIG_COUNT`, `GIT_EXEC_PATH`, `PAGER`,
   `GIT_SSH_COMMAND`, `BASH_ENV`). `N` stands for the name.
   - `read`: `read N`, `read -r -a N`, `read -aN` (glued), `read -rd '' N`, `read -p p N`, `read -r -- N`,
     `read -r a N`, `read 'N[0]'`, `command read N`, `read $Y` (unknown name).
   - `mapfile`/`readarray`: `mapfile -t N`, `readarray N`, `mapfile -tO0 N`.
   - `getopts ab N -a`.
   - `printf`: `printf -v N %s x`, `printf -vN x`, `printf -v "N" x`, `printf -v 'N[0]' x`, `builtin printf -v N x`.
   - `wait -n -p N`, `coproc N { cat; }`.
   - loops: `for N in x; do :; done`, `for N do :; done`, `select N in x; do break; done`.
   - namerefs: `declare -n r=N`, `typeset -n r=N`, `f(){ local -n r=N; }`, `declare -n r='N[0]'`,
     `declare -a a; declare -n r='a[GIT_CONFIG_COUNT=7]'`, `declare -n r` (valueless), `declare -n r=$Y`.
   - assign-defaults: `: ${N=x}`, `: ${N:=x}`, `: "${N:=x}"`, `: ${N[0]:=x}`, `echo "${X:-${N:=x}}"`,
     `echo "'${N:=x}'"`, `y=${N:=x}`, `[[ ${N:=x} ]]`, `case ${N:=x} in *) ;; esac`, `: > ${N:=/dev/null}`,
     `: <<< ${N:=x}`, `: <<E\n${N:=x}\nE`, `x=$(( ${N:=5} ))`, `X=N; : ${!X:=x}` (resolved), `: ${!Y:=x}` (unknown).
3. **Bare export after a write** (refused):
   - `GIT_EXEC_PATH=/tmp/x; export GIT_EXEC_PATH; git status`
   - `GIT_EXEC_PATH=/tmp/x; declare -x GIT_EXEC_PATH`
   - `…; typeset -x GIT_EXEC_PATH`
   - `…; export -- GIT_EXEC_PATH`
   - `export GIT_EXEC_PATH; GIT_EXEC_PATH=/tmp/x; git status`
   - `set -a; GIT_EXEC_PATH=/tmp/x; git status`
   - `set -o allexport; GIT_TEMPLATE_DIR=/tmp/t; git init`

   Kept:
   - `export GIT_EXEC_PATH` alone and `export PAGER` alone keep the verdict they have before this change (the builder
     reads it on the base and pins it);
   - `PAGER=cat; export PAGER` gets the same verdict as `export PAGER=cat`.
4. **Allowed** (one test each):
   - reading input: `read -r line`, `read -r a b`, `while IFS= read -r line; do echo "$line"; done < f`,
     `mapfile -t lines < f`, `getopts ab opt`, `read -r -t "$T" line`;
   - `printf`: `printf -v out '%s' x`, `printf -- -v x`;
   - loops: `for f in *.log; do echo "$f"; done`;
   - exports and defaults: `export FOO=bar`, `: ${FOO:=bar}`;
   - namerefs: `declare -n ref=arr`, `declare -n`;
   - reads of a protected name: `echo "$GIT_EXEC_PATH"`, `echo "$PAGER"`, `echo ${PAGER:-less}`;
   - quoted text: `echo '${GIT_EXEC_PATH:=x}'`, `echo $'${PAGER:=x}'`;
   - `coproc cat` (no name), `coproc WORKER { cat; }`.
5. **Arithmetic and `mapfile -C`** (4.7):
   - refused: `let PAGER=1` (or backlog, see 4.7), `mapfile -C 'ssh host' -c 1 a < f`;
   - already refused, pinned: `(( GIT_TEMPLATE_DIR = 5 )); export GIT_TEMPLATE_DIR; git init`;
   - allowed: `(( i++ ))`, `let n=1`.
6. **Shared check** (4.1). For every protected name (derived as in 4.1), `printf -v N "$(cat f)"`, `read N` and
   `exec {N}>/dev/null` get the same decision. For `ZZ_PROBE` none is refused. A code-review note in the test file says
   there is no list of names.
7. Run every `devops-guard*.test.ts` unchanged (including GWP-723's, GWP-735's, GWP-737's and GWP-749's), and the
   fixture replay of `apps/runner/test/fixtures/devops-normal-commands.txt`. Then run the `apps/runner` unit suite, the
   type check and lint.
8. **[rev] Ada's notes** (4.10). Refused, one row per form, for each of `$(…)`, a backtick and `${ …; }`:
   - assignments: `x='a[F]'`, `declare x='a[F]'`, `local`, `export x='a[F]'`, `readonly`;
   - writers: `read x <<< 'a[F]'`, `printf -v x %s 'a[F]'`, `for x in 'a[F]'`, `select x in 'a[F]'`;
   - prefix: `x='a[F]' bash -c :`;
   - tests: `[[ 'a[F]' -eq 1 ]]`, `test -v 'a[F]'`, `[ -v 'a[F]' ]`, `[[ -v 'a[F]' ]]`;
   - assign-defaults: `: ${x:='a[F]'}`, `: ${x='a[F]'}`;
   - name operands: `printf -v 'a[F]' %s 1`, `read 'a[F]'`, `let 'a[F]=1'`;
   - here-string splits: `IFS='{' read -r a b <<< 'x${a[$(id)]}'`, `read -n 3 a b <<< '${a[$(id)]}'`.

   Allowed: `x=a[$i]`, `x='a[${i}]'`, `x=a[0]`, `x=a[i]`, `printf -v 'a[0]' %s 1`, `read 'a[i]'`, `: ${x:=a[0]}`.

## 6. Differential run before handoff (AC)

A throwaway generator in the builder's scratch folder (not committed).

- **Guards:** the old guard is `guard.ts` at the merge base with development (eb44bb498), copied next to the real one
  as an untracked file for the run and deleted afterwards. The new guard is the card branch. Both are called through
  `classifyCommand` with the `off()` config.
- **Names:** every protected name per 4.1. Candidates are the `[A-Z_][A-Z0-9_]*` string literals and regex
  alternatives in `guard.ts`, plus `GIT_CONFIG_KEY_0` and `GIT_CONFIG_VALUE_0`, filtered by
  `exec {N}>/dev/null` being refused on the old guard. Add `ZZ_PROBE` as a control.
- **Writers:** every row of 5.2 with `N` replaced. Each row runs alone, with `+ "; export N"`, with `+ "; git status"`,
  prefixed by `set -a;`, and prefixed by `declare -x N;`. Each of these runs in every wrapper position.
- **bash:** run each line with `bash --norc --noprofile -c` in a temp folder, with `N` unset, stdin `1`, a file `f`, and
  `git …` replaced by `:`. Afterwards print with builtins only (`${N-unset}`, `declare -p N`), because a written
  `PATH`-like name can break external programs. "Writes" means N is set.
- **Report** (attach the command and the counts to the card):
  - lines run;
  - lines that write in bash;
  - **new-allowed, writes and N protected (must be 0)**;
  - **old-refused and new-allowed (must be 0)**;
  - control lines refused (should be 0; list them);
  - every verdict that changed, grouped by writer.
- Also run the plain forms `N[0]=x`, `N+=x` and `N=(x)` as a baseline. If the plain path itself misses one, do not
  widen it here: file it with `aom backlog suggest` and name it in the handoff.

## 7. Out of scope, file as backlog suggestions

- **A writer into an integer variable runs commands from data.** `declare -i n; read n < file` (or `printf -v n`,
  `mapfile`, `for n in`) evaluates the data as arithmetic, and `a[$(cmd)]` in it runs `cmd` (2.1). This is related to
  GWP-732 and GWP-735 (visible values), but here the value can be invisible. Suggested rule: refuse a writer whose
  target has the integer attribute on the same line, unless the value is visible and clean.
- **`unset` of a protected name** that is not a session name, and `declare -n r=V; unset r` (which unsets V): today's
  verdict is kept. Namerefs to protected names are refused by this card.
- **Arithmetic writes to protected names outside `GIT_LOAD_VARS`**, if 4.7 does not fit.
- **Plain-path forms** found by the baseline in section 6, if any.

## 8. The limits document (`docs/security/devops-guard-limits.md`)

Add a row "Other ways to set a protected variable", or extend the git settings row (114). Remove from row 118
("A variable name made only of expansions") the words "and for `read`, `printf -v` and the other writers of a name,
the protected names outside the session's `GIT_CONFIG_` variables". The new text:

> Refused for every variable that a plain assignment may not set (one check, `varWriteRefusal`, used by the plain
> assignment, `{NAME}` redirects and these): `read` (every name, `-a NAME`), `mapfile`/`readarray`, `getopts`,
> `printf -v`, `wait -p`, `coproc NAME`, `for`/`select` loop variables, a nameref (`declare`/`typeset`/`local -n`)
> whose target is protected, built at run time or missing, `${NAME=word}` and `${NAME:=word}` anywhere in a word
> (also nested, in double quotes, in redirects, here-strings and heredoc bodies, and `${!N:=}`), arithmetic that writes
> a protected name, and a bare `export`/`declare -x`/`typeset -x` of a protected name the same line wrote; after
> `set -a` every assignment is judged as exported. A writer whose variable name is built at run time is refused unless
> the line set that name to a known value. A `${x:=…}` default with a command in an array subscript is refused like
> the plain assignment `x=…`.

What is still not covered, and what holds then (the box, the egress allowlist, and the push rules on every visible
`git push`):

- a value written into a protected name by a program the guard does not model;
- a heredoc with a quoted delimiter that names a protected variable: refused although bash does not expand it
  (over-refusal);
- a writer into an integer variable that evaluates data from a file (section 7);
- `unset` of a non-session protected name;
- **[rev, Ada]** a value put together from two or more assignments (`x='a['; x+='$(id)]'`), and a value that `read`
  receives from a pipe or a process substitution (`printf 'a[$(id)]' | while read x`, `read x < <(cmd)`). Both are
  allowed: the text does not show the value.

## 9. Acceptance criteria → design

| AC | Design | Tests |
|---|---|---|
| Every writer refused for a protected variable | 4.2 (`read`, `mapfile`, `readarray`, `getopts`, `printf -v`, `wait -p`, `coproc`), 4.3 (`for`, `select`), 4.4 (namerefs), 4.5 (`${N=}`, `${N:=}`) | 5.2 |
| One protected set from GWP-749, no second list | 4.1: `varWriteRefusal` is GWP-749's check, and `fdVarRefusal` calls it | 5.6, review |
| Nine card lines in every GWP-723 position | 4.2–4.6 | 5.1 |
| Bare `export`/`declare -x`/`typeset -x` after a write; `set -a` | 4.6 | 5.3 |
| Normal use allowed | 4.8: the rules only fire for protected or unreadable targets | 5.4 |
| Differential run, 0 missed, nothing newly allowed | rules are only added (4.8) | 6 |
| Fixture and existing tests unchanged | new test file only | 5.7 |
| Limits doc | 8 | – |
| Tests, type check, lint | – | 5.7 |
| Thread notes (Ada) | 4.10 | 5.8 |

## 10. Assumptions about dependencies (as first written)

| # | Assumption | Dependency | If wrong |
|---|---|---|---|
| A1 | GWP-749 lands `fdVarRefusal(target, c, seg)` with the body `subscriptOf`/`arithWrite` → `gitSessionArith`, then `assignRefusal(`${base}=…`, c, seg, true) ?? gitLoadVarRefusal(w)`. | GWP-749 | Extract whatever predicate the `{NAME}` redirect rule really uses into `varWriteRefusal` and call it from every writer; never a list. |
| A2 | GWP-749 adds `writerVerdict(words, seg, k, c)` and runs it on the real and on the fields words in both places of `judgeSegment`. | GWP-749 | Call `varWriterRefusal` right after `gitSessionUnset ?? gitSessionWriter` in both places, and on the fields words if GWP-749 has another hook for them. |
| A3 | `assignRefusal(…, dyn=true)` refuses every protected name, including the value-dependent `COMMAND_VARS` (`PAGER`, `GIT_SSH_COMMAND`). | GWP-749 | Add an `unknown` flag to the value-dependent predicate (4.1); test 5.6 shows it. |
| A4 | After GWP-749 the lexer keeps `${ … }` whole and `seg.rawWords` holds the raw text; `trackVars` records assigned names (with "unknown" values for `{NAME}`). | GWP-749 | Run `assignDefaults` on the whole line text in `judgeLine` (4.5 fallback); keep `lineWrites` as its own map. |
| A5 | GWP-723's `arithWrite`, `subscriptOf`, `gitSessionArith`, `gitSessionWriter`, `gitSessionArithArgs` exist as described in the GWP-749 report. | GWP-723 (via GWP-749) | Use the subscript and arithmetic checks that landed; 4.7's arithmetic part may then go to the backlog (say so in the handoff). |

## 11. Assumption review against eb44bb498 **[rev]**

| # | Result | What the code shows | Change to the design |
|---|---|---|---|
| A1 | holds | `fdVarRefusal` (7001) is exactly that body, with the placeholder `=10`. | 4.1 snippet: `null` maps to `'10'`, so `fdVarRefusal` stays byte for byte the same. |
| A2 | holds (signature differs) | `writerVerdict(seg, k, c)` with an inner `run(s)` over `s.words.slice(k)`, run on the real and the fields words; called at 7715 and 7784. `for`/`select` reach it. | Put `varWriterRefusal` as the last item of `run` (4.2). 4.3 settled. |
| A3 | **does not hold as used** | `dyn=true` refuses `PAGER`/`GIT_SSH_COMMAND`/`BASH_ENV`/`GIT_EXEC_PATH` only with a **non-empty** value; `commandVarRefusal`, `gitLoadVarRefusal` and `shellEnvRefusal` allow `''`. The first snippet built `NAME=` for an unknown value, so it refused nothing outside the session names. | 4.1: an unknown value is `'10'` with `dyn=true`, never `''`. Test 5.6 pins it. No `unknown` flag needed. |
| A4 | **partly** | `rawWords` holds the raw `${ … }` word; `herestrings`/`heredocs` have their texts. But `trackVars` runs **before** `judgeSegment`, sets `varsUnknown` for any `-n` line, and marks other writers only for names it already holds. The lexer **drops `coproc NAME`** (760–763). | `lineWrites` is its own pre-pass map (4.6). A dynamic nameref target is left to `stringCommandVerdict`'s existing refusal (4.4). New field `coprocName` (4.2). The `assignDefaults` scan stays in `judgeSegment`. |
| A5 | holds | `arithWrite`, `subscriptOf`, `gitSessionArith`, `gitSessionWriter`, `gitSessionArithArgs`, and GWP-735's `arithCodeArgs` exist. `arithProtected` is all of `GIT_LOAD_VARS`, so arithmetic writes to `GIT_EXEC_PATH`/`GIT_TEMPLATE_DIR` are already refused. | 4.7 narrowed to names outside `GIT_LOAD_VARS`, with the backlog as the fallback. |
