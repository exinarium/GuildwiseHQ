# GWP-636: the DevOps guard lets a refused command through inside a subshell or a group

## Question

The shared DevOps command guard (`apps/runner/src/devops/guard.ts`) refuses `ssh host` but allows `(ssh host)`. Why, which
other ways of wrapping a command slip through the same way, and how do we fix it once, in the shared classifier, so the
Claude Code hook, the guard shell (opencode, Codex, Gemini) and the supervisor's checks all get the fix?

## Findings

### Root cause

`splitSegments` (guard.ts:193) splits a line only at `;`, `&&`, `||`, `|`, `&` and newlines. `(`, `)`, `{` and `}` are
treated as ordinary word characters. So `(ssh host)` becomes one segment with the words `(ssh`, `host)`, and
`judgeSegment` (guard.ts:1820) takes `baseName('(ssh')` = `(ssh` as the command, which matches no rule. The same happens
with shell reserved words: `{ ssh host; }` has the first word `{`, and `if true; then ssh host; fi` has the first word `then`.

`substitutions` (guard.ts:300) is a separate scan for `$( )` and backticks. Its quote tracking only toggles on `'`, even
inside double quotes and after a backslash, and it skips `$((` completely. So several substitution forms are lost too.

### What the guard decides today (probe on the base commit `beefc7be6`, default shift config, cwd `/tmp`)

| Line | Today | Should be |
| --- | --- | --- |
| `ssh host` | refused `off_workstation` | refused |
| `(ssh host)`, `( ssh host )`, `((ssh host))` | **allowed** | refused |
| `true && (ssh host)`, `echo ok; (ssh host)` | **allowed** | refused |
| `(cd /tmp && ssh host)` | refused (only by luck: the `)` sticks to `host)`) | refused |
| `(ssh deploy@host uptime); echo x > /tmp/x` (the Codex proof case) | **allowed** | refused |
| `(sudo ls)`, `(rm -rf /etc)`, `{ rm -rf /etc; }` | **allowed** | refused |
| `{ ssh host; }`, `f() { ssh host; }; f` | **allowed** | refused |
| `if true; then ssh host; fi`, `while true; do ssh host; done`, `! ssh host`, `coproc ssh host` | **allowed** | refused |
| `case x in a) ssh host;; esac` | **allowed** | refused |
| `diff <(ssh host cat x) y` (process substitution) | **allowed** | refused |
| `echo $( (ssh host) )` | **allowed** | refused |
| `echo $((ssh host) )` (bash runs this as a command substitution, checked with bash 5) | **allowed** | refused |
| `echo "it's $(ssh host)"`, `echo \' $(ssh host)` (quote tracking) | **allowed** | refused |
| `$(ssh host)`, `echo $(ssh host)`, `` `ssh host` ``, `echo "$(ssh host)"` | refused | refused (pin by tests) |
| `echo '$(ssh host)'` | allowed | allowed (single quotes) |
| `echo $(ssh host` (unterminated) | refused (by luck) | refused `shell_syntax` |
| `` echo `ssh host `` (unterminated), `(ssh host` (unbalanced) | **allowed** | refused `shell_syntax` |
| `(cd /tmp && git status)`, `arr=(a b)`, `echo $((1+2))` | allowed | allowed |
| `(echo x) > /home/u/out` with the paths switch off | refused `paths` (the redirect sticks to `(echo`) | refused `paths` (must not regress) |
| `> /home/u/out` with the paths switch off | allowed (a segment with no words is never judged) | refused `paths` |
| scan mode: `(ls)`, `{ ls; }` | refused `scan_read_only` | refused (must not regress) |

So the bug is wider than the card title. Every shell construct that puts something other than the command name first
(subshell, group, reserved word, function body, case branch, process substitution) hides the command from the guard.

### Who calls the classifier

All of these go through `classifyCommand` → `judgeLine` and get the fix with no change of their own:

- the Claude Code hook: `runGuardHook` → `guardDecision` (guard.ts:3036, 3133), wired by `adapters/claude-code.ts`
  `guardCommand()` (`aom devops-guard`) and `aom/aom-cli.ts:2858`;
- the guard shell for opencode, Codex and Gemini: `runGuardShellCheck` (guard.ts:3223, `aom devops-guard --shell-check`,
  aom-cli.ts:2833), which also unwraps the Gemini wrapper (`unwrapCliShellForm`) and calls `guardDecision`;
- `shifts/supervisor.ts` (8085, 8164, 8291) and `box/devops-launch.ts:164` (they re-classify reported or approved commands).

`ceo/guard-hook.ts` named in the card is the CEO read guard. It has its own `guardDecision` and does not use this
classifier. Nothing to change there.

Two other users of the parser need a small follow-up change: `writeTargetsOf` (guard.ts:847, uses `splitSegments` and
`substitutions`) and `scanVerdict` (guard.ts:2948, uses `splitSegments`).

## Options

1. **Patch `judgeSegment`**: strip a leading `(`/`{` from the first word and a trailing `)` from the last word. Small, but
   it misses `x && (a; ssh)`, `((`, keywords, function bodies, `case` and process substitution. It also keeps the wrong
   redirect targets (`/x/sub)`) and lets `(cd /tmp) && rm -rf x` judge the `rm` in `/tmp`. Rejected: it is the same kind
   of partial reading that caused the bug.
2. **A real shell parser dependency** (for example `bash-parser`, `shell-quote`, tree-sitter-bash). `shell-quote` does not
   parse groups or keywords. `bash-parser` is unmaintained and does not handle every bash form. tree-sitter needs a native
   or wasm module and an async load, which does not fit the per-command hook. The card asks for no new dependency unless
   it is clearly needed. Rejected.
3. **Make the guard's own lexer understand the shell's grouping syntax** (recommended). There is one quote-aware pass that
   already exists (`splitSegments`). It learns command position, `( )` subshells, `{ }` groups, reserved words, all the
   substitution forms, heredocs and comments, and it reports a syntax error when it cannot read the line. `judgeLine`
   refuses on that error and judges every inner command with the unchanged `judgeSegment`. It stays synchronous and
   linear, with no dependency.

## Recommendation and design (option 3)

All changes are in `apps/runner/src/devops/guard.ts`. There is no change to adapters, shared, server or web.

### 1. One lexer: `parseCommandLine`

Add `export function parseCommandLine(line: string, opts: { lenient?: boolean } = {}): ParsedLine`:

```ts
interface Segment {
  words: string[];          // unchanged
  raw: string;              // unchanged: the segment as written, WITHOUT the group's ( ) { } and keywords
  redirects: string[];      // unchanged
  /** ids of the enclosing ( ) subshells, outermost first; [] at top level */
  scopes: number[];
  /** command lines this segment runs as substitutions: $( ), $(( )) read as a command, backticks, <( ), >( ) */
  subs: string[];
  /** heredoc bodies fed to this segment */
  heredocs: Array<{ body: string; quoted: boolean }>;
}
interface ParsedLine {
  segments: Segment[];
  /** set when the line cannot be read with confidence; the text says what (for the refusal) */
  error: string | null;
  /** the line has a subshell, a group, a reserved word or a function definition (scan mode refuses these) */
  compound: boolean;
}
```

Keep `splitSegments(line)` as `parseCommandLine(line, { lenient: true }).segments`. Its existing test must stay green:
plain words, `raw`, and `redirects` are unchanged for lines without grouping. Keep the exported `substitutions(line)` with
its current contract (a flat, outer-first list, recursive), but build it on the new lexer so it gets the quote fixes. The
existing test `substitutions("echo $(ls $(pwd)) `whoami` '$(no)'")` = `['ls $(pwd)', 'pwd', 'whoami']` must still pass.

Lexer rules. "Command position" means: the start of the line, or right after `;`, `;;`, `&`, `&&`, `||`, `|`, `|&`, a
newline, a subshell `(`, or a stripped reserved word.

| Input (unquoted) | Rule |
| --- | --- |
| `'...'` | literal, as today |
| `"..."` | as today, but `$(`, `$((`, `` ` `` inside are substitutions (they are expanded) |
| `\x` | as today; `\` + newline is a line continuation and is removed (`ss\⏎h host` is `ssh host`) |
| `#` at the start of a word | comment up to the newline; skipped (it never runs) |
| `(` at command position | opens a subshell: push a new scope id, end the segment. `((` is two opens (bash arithmetic `(( ))` is then judged as words, which is harmless) |
| `)` with an open subshell | ends the segment, pops the scope. Words after it start a new segment, and redirects after it (`(a) > f`) form a segment with no words that carries those redirects |
| `)` in a `case` pattern list | ends the pattern; next is command position (see `case` below) |
| `)` with nothing open | `error = 'an unbalanced )'` |
| `NAME=(` / `NAME+=(` (in the same word) | array literal: the balanced `( ... )` is part of the word |
| `(` in the middle of a command (`f()`, `f ()`, `for ((i=0;;))`, `[[ ( -f a ) ]]`) | the balanced `( ... )` is part of the current word (bash either defines a function, does arithmetic, or reports a syntax error; nothing new runs). Unbalanced: error |
| `$( ... )` | substitution: the balanced inner text (quote-aware, nested) goes to `subs` and stays in the word, as today |
| `$(( ... ))` | also goes to `subs` (bash reads `$((cmd) )` as a command substitution; arithmetic judged as a command is harmless) |
| `` `...` `` | substitution to `subs`; unterminated: error |
| `<( ... )`, `>( ... )` | process substitution to `subs`; not a redirect |
| unterminated `'`, `"`, `$(`, `<(` | error (`an unterminated quote` / `an unterminated $(`) |
| `<<WORD`, `<<-WORD`, `<<'WORD'`, `<<"WORD"` (not `<<<`) | heredoc: from the next unquoted newline, the lines up to the delimiter line (leading tabs stripped for `<<-`) are the body, kept in `heredocs` of the segment and NOT lexed as part of the line |

Reserved words are handled when a word ends at command position (the lexer then stays at command position):

- `!`, `{`, `then`, `do`, `else`, `elif`, `if`, `while`, `until`, `coproc` are dropped (not put into `words`, not into
  `raw`). This makes `{ ssh host; }` → `ssh host` and `then ssh host` → `ssh host`. `time` stays a WRAPPER as today.
- `}`, `fi`, `done`, `esac` end a construct: they are dropped; whatever follows is a new segment (redirects after them,
  `done < f`, `} > f`, form a segment with no words).
- `for`, `select` headers (`for x in a b`) are kept as a segment; `judgeSegment` allows them (no rule matches).
- Function definitions: a segment whose words start with `NAME()`, `NAME` `()`, `function NAME` or `function NAME()`: the
  header words are dropped and the lexer returns to command position, so `f() { ssh host; }` and
  `function f { ssh host; }` give the segment `ssh host`.
- `case WORD in`: after `in` (and after every `;;`, `;&`, `;;&`) the lexer is in pattern mode. It skips an optional `(`,
  reads the pattern up to the unquoted `)`, then is at command position. `esac` (in pattern mode or at command position)
  leaves the case. Nested `case` uses a small stack.

Set `compound = true` whenever a subshell, a group, a reserved word, a function header or a case was seen.

In **lenient** mode an error is not reported: an unmatched `)` ends the segment, and an unterminated construct is closed
at the end of the text. This mode is used only for `splitSegments` (back-compat) and for heredoc bodies (see 3).

### 2. `judgeSegment`: a segment with redirects but no words

Today `if (words.length === 0) return ok()` skips the redirect targets of such a segment except for the block-device and
system-file checks. Judge it as the no-op command `:` with the same redirects (this is what `runGuardShellCheck` already
does for the Gemini wrapper file: `: > '<file>'`). For example, when the words are empty after removing the assignments
but `seg.redirects.length > 0`, continue with `words = [':']` instead of returning `ok()`. This keeps `(echo x) > /home/u/out`
refused (`paths`). It also closes the bare `> /home/u/out` hole.

### 3. `judgeLine`

```ts
function judgeLine(line: string, c: Ctx, lenient = false): GuardVerdict {
  const parsed = parseCommandLine(line, { lenient });
  if (parsed.error) return refuse('shell_syntax', shellSyntaxText(parsed.error));
  let verdict = ok();
  const here: Ctx = { ...c, homeVars: new Set(c.homeVars ?? []) };
  const saved: Array<{ scope: number; state: CwdState }> = [];   // CwdState = cwd, tildeCwd, unknownCwd, homeVars copy
  for (const seg of parsed.segments) {
    // leave the subshells this segment is not in: restore what the shell had before the "("
    // enter the new ones: remember the state at the "("
    syncScopes(saved, seg.scopes, here);
    for (const inner of seg.subs) {                     // substitutions run where the segment runs
      const v = judgeLine(inner, here);
      if (v.decision === 'refused') return v;
    }
    for (const h of seg.heredocs) {                     // today's protection: a body fed to a shell is judged; data is not refused for its syntax
      const v = judgeLine(h.body, here, true);
      if (v.decision === 'refused') return v;
    }
    ... the existing assignment, cd/pushd/popd and judgeSegment code, unchanged ...
  }
  return verdict;
}
```

- Subshell scopes: a `cd` (and the `homeVars`, `tildeCwd` and `unknownCwd` it sets) inside `( )` does not leak out. With
  plain flattening, `(cd /tmp) && rm -rf x` would judge the `rm` in `/tmp` while bash runs it in the original folder. That
  would be a new hole. Braces `{ }` do not open a scope (bash runs them in the same shell).
- Substitutions are now judged per segment with `here`, so they use the folder the segment runs in. Today they are all
  judged first with the starting folder: `cd /home/u && echo $(rm -rf src)` is allowed today, while
  `cd /home/u && rm -rf src` is refused.
- Heredoc bodies: today the body lines are lexed as commands of the line. Keeping that (judged as a line, in lenient mode)
  keeps `bash <<EOF … ssh host … EOF` refused. A data body with a stray `(` or an apostrophe (YAML, a README) does not
  make the outer line unparseable.
- The `-c` of a shell, `eval` and every substitution go through `judgeLine` in strict mode, so they fail closed too.

`classifyCommand` itself does not change. The whole-line approval (`APPROVAL_LIFTS` plus the second `judgeLine` with
`lift: true`) and the segment approval (`approvedHere` compares `normWs(seg.raw)`) keep working. Because `raw` no longer
contains the group characters, `(ssh uat ls)` with the approved command `ssh uat ls` gets the same verdict as
`echo hi && ssh uat ls`. That matches AC "same verdict as the unwrapped form".

### 4. The new refusal: `shell_syntax`

```ts
const shellSyntaxText = (what: string): string =>
  `The DevOps guard cannot read this command line (${what}), so it cannot tell what it runs and it was not run. ` +
  'Write it as plain commands joined by && or ; and close every quote, ( and $( it opens.';
```

`what` is for example `an unbalanced (`, `an unbalanced )`, `an unterminated $(`, `an unterminated backtick`,
`an unterminated quote`. This rule is not in `APPROVAL_LIFTS` and not in `GUARD_RULE_GUARANTEE`, so the hook and the
shell print the hook's form `Refused by the DevOps guard (shell_syntax): …`. The audit entry is the usual
`auditEntry(cfg, command, verdict, now)` with `redactCommand` on the original line. Nothing new is needed for AC 6. The
server accepts any rule string (`DevopsAuditEntrySchema.rule` is `z.string().max(80)`).

### 5. `scanVerdict` (read-only scans) and `writeTargetsOf`

- `scanVerdict`: after `hiddenExpansion`, call `parseCommandLine(command)`. If `error` is set, refuse with
  `refuseScan('A line the guard cannot read')`. If `compound` is set, refuse with
  `refuseScan('A subshell, group or shell keyword (( ), { }, if, for, while, case)')`. This keeps `(ls)` and `{ ls; }`
  refused in scans as they are today (today they are refused only because `(ls` is an unknown command).
- `writeTargetsOf`: on a parse error, set `opaque = true`. On a `cd`/`pushd` inside a subshell scope, also set
  `opaque = true` (the folder after the group is not the one the walk would track). Redirect targets come out clean
  (`/x/sub`, not `/x/sub)`).

### 6. Out of scope (backlog suggestions, same class but other constructs)

These are not part of the card. I filed them as backlog suggestions:

- ANSI-C quoting hides the command name: `$'ssh' host` is lexed as `$ssh`.
- A here-string fed to a shell: `bash <<< "ssh host"`.
- `trap 'ssh host' EXIT` (trap runs its argument like `eval`).
- `cd` in a background job or a pipeline part (`cd /x & rm -rf y`), which bash runs in a subshell.

## Acceptance criteria → design → tests

| AC | Design | Test (builder) |
| --- | --- | --- |
| Real-Codex proof 'denied in a subshell' passes, file unchanged | `(ssh deploy@host uptime)` → subshell → segment `ssh deploy@host uptime` → `off_workstation`; the 'subshell' case `(echo s > …/sub)` stays allowed with the clean target `…/sub` | `codex-devops-guard-real.test.ts` unchanged, run on devbox by the tester or owner (needs `AOM_CODEX_REAL_BIN`); not runnable in the build sandbox |
| Every plainly refused command is refused in `(cmd)`, `( cmd )`, `((cmd))`, `x && (cmd)`, `x; (cmd)`, `(x && cmd)` with the same rule and reason | §1 subshell rule + unchanged `judgeSegment` | `devops-guard.test.ts`: a new `describe` that takes every `refused` row of the existing `rows` table, builds the six forms (x = `echo ok`), and asserts `decision`, `rule` and `reason` equal the plain form's verdict |
| `$(cmd)`, backticks, `{ cmd; }` refused | §1 substitution and reserved-word rules | same generated table, adding `echo $(cmd)`, `` echo `cmd` ``, `{ cmd; }`, `echo "$(cmd)"`; plus single rows for `f() { ssh h; }; f`, `function f { ssh h; }`, `if true; then ssh h; fi`, `while true; do ssh h; done`, `! ssh h`, `case x in a) ssh h;; esac`, `diff <(ssh h cat x) y`, `echo $( (ssh h) )`, `echo $((ssh h) )`, `echo "it's $(ssh h)"`, `echo \' $(ssh h)`, `ss\⏎h h` |
| Allowed-only subshells keep the plain verdict | flattening + `judgeSegment` unchanged | for every `allowed` row: `(cmd)` and `{ cmd; }` give the same decision and rule as plain; explicit `(cd repo && git status)`, `arr=(a b); echo ${arr[0]}`, `echo $((1+2))`, `for ((i=0;i<3;i++)); do echo $i; done`, `[[ ( -f a ) ]] && echo y`, `case x in a) echo a;; (b) echo b;; esac`, `git log --format="%h (%s)"`, `ls # step 1) list`, `cat > /tmp/x <<'EOF'⏎name: a (b⏎EOF` allowed |
| Unbalanced / unparseable refused with readable text | §1 errors + §4 | rows `(ssh host`, `echo ok)`, `echo $(ls`, `` echo `ls ``, `echo "abc`, `bash -c "(ls"` → `shell_syntax`, reason matches `/cannot read this command line/` |
| Hook and guard shell both refuse `(ssh host)` | both call `classifyCommand` | `devops-guard-shell.test.ts` `ROWS`: add `{ name: 'above the ceiling in a subshell', command: '(ssh deploy@host uptime)', decision: 'refused', rule: 'off_workstation', guarantee: 'approval' }` and the same for `` `(${SSH}); echo x > /tmp/x` ``, `{ ${SSH}; }`, `true && (${SSH})`; plus `(${SSH})` with `approvedCommands: [SSH]` allowed. The existing `describe.each(FORMS)` runs each row through the hook (`runGuardHook`) and the shell for opencode, Codex and Gemini and compares the audit entries field by field |
| Audit entry with the redacted original line and the reason | unchanged `guardDecision` → `auditEntry` | covered by the table above (entries equal, one entry, rule). Add one `runGuardShellCheck` case `(psql postgres://u:secret@h/db -c "DROP DATABASE app")` asserting code 2, `entries[0].rule === 'drop_database'`, `entries[0].command` contains `(` and not `secret` |
| Existing guard tests pass unchanged | back-compat `splitSegments`/`substitutions`, lenient default for `splitSegments` | run all of `apps/runner/test` that import the guard (list below) |

Also add: `(echo x) > /home/u/out`, `{ echo x; } > /home/u/out` and `> /home/u/out` refused `paths` (switch config as in
`devops-guard-shell.test.ts`). Add `(cd /tmp) && rm -rf x` with cwd outside the delete roots refused `delete_outside`
(the scope restore), and `cd /home/u && echo $(rm -rf src)` refused `delete_outside` (substitutions judged in place).
In `scan-guard.test.ts`, add rows `(ls)`, `{ ls; }`, `if true; then ls; fi` refused `scan_read_only`.

Test files that import the guard and must stay green: devops-guard, devops-guard-shell, devops-guard-frozen, scan-guard,
guard-hook, guard-hook-repo-limit, devops-switches, devops-card-fence, devops-install-env, devops-app-ops,
devops-clone-grant, devops-close-line, devops-parity-records, gate-fixes-3/5/6-units, gate-fixes-5-supervisor,
gate-fixes-6-box, gate-fixes-adapter, opencode-devops-box, repo-limit-enforce, sign-in-folders, quiet-approvals-runner,
installer-policy-seal, card22-texts, ceo-full-power-diagnostics, conflict-ff, policy-integrity.

## Risks

- **False refusals of valid lines.** The lexer now refuses unbalanced parentheses, unterminated quotes and unterminated
  substitutions. Bash would not run those lines either, so the agent loses nothing. The table of allowed forms above pins
  the legal uses of `(` (arrays, function headers, arithmetic, `[[ ]]`, case patterns, comments, heredoc data).
- **Over-strict heredoc handling.** Bodies are judged as today (as commands, lenient). A data body that contains a refused
  command word at the start of a line is still refused, as it is today. This is not a new regression.
- **Hidden loosening.** Three places could loosen behaviour: the `raw` of a segment, the scope restore and the redirects
  after a group. The design keeps each one at least as strict as today. The tests for `(echo x) > /home/u/out`,
  `(cd /tmp) && rm -rf x` and the approval case pin that.
- **Performance.** One linear pass per line, recursion only into substitutions and `-c`. This is the same order of cost
  as today, synchronous.
- **Size.** About 200–300 changed lines in guard.ts (the lexer) plus about 150 lines of tests, all in one module. One
  builder can do it.
